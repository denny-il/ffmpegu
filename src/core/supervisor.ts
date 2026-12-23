import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as ChildProcess from "effect/process/ChildProcess"
import {
  type ChildProcessHandle,
  ChildProcessSpawner
} from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { ExitError, OutputError, PipeError, SpawnError } from "../errors.ts"
import type { Progress, RunResult } from "../types/index.ts"
import { type CompiledCommand, PROGRESS_FD } from "./command.ts"
import { ByteTail, ProgressParser } from "./diagnostics.ts"
import { feedInput } from "./feed-input.ts"
import {
  drainOutput,
  forwardToReader,
  forwardToSink,
  type ReadTarget
} from "./forward-output.ts"
import {
  annotateExitCode,
  awaitExit,
  drainToTail,
  failureReasons,
  mapEffectErrors,
  mapStreamErrors,
  settleAll,
  uniqueReasons
} from "./process.ts"

export interface Settings {
  readonly binary: string
  readonly forceKillAfter: Duration.Duration
  readonly stderrTailBytes: number
}

interface Channels {
  readonly onProgress:
    | ((progress: Progress) => Effect.Effect<unknown, unknown, unknown>)
    | undefined
  readonly targets: ReadonlyArray<ReadTarget>
  /**
   * Failures the supervisor must learn of directly: the exit of the failing
   * task waits for caller finalizers, which may themselves wait for another
   * task to be stopped.
   */
  readonly taskFailed?:
    | Deferred.Deferred<never, PipeError | OutputError>
    | undefined
  readonly spawned?: Deferred.Deferred<void> | undefined
}

export const execute = (
  spawner: ChildProcessSpawner["Service"],
  settings: Settings,
  compiled: CompiledCommand<unknown, unknown>,
  { onProgress, targets, taskFailed: externalFailure, spawned }: Channels
) =>
  // Explicit, because `Effect.scoped` would hide the caller's scope from their
  // streams, sinks and callbacks.
  Effect.scopedWith((owner) =>
    Effect.gen(function* () {
      const fork = Effect.forkIn(owner)
      const args = [
        "-nostdin",
        ...(onProgress ? ["-progress", `pipe:${PROGRESS_FD}`, "-nostats"] : []),
        ...compiled.args
      ]

      const additionalFds: Record<
        `fd${number}`,
        ChildProcess.AdditionalFdConfig
      > = {}
      if (onProgress) {
        additionalFds[`fd${PROGRESS_FD}`] = { type: "output" }
      }
      for (const { fd } of compiled.inputStreams) {
        additionalFds[`fd${fd}`] = { type: "input" }
      }
      for (const { fd } of compiled.outputStreams) {
        additionalFds[`fd${fd}`] = { type: "output" }
      }
      for (const { fd } of targets) {
        additionalFds[`fd${fd}`] = { type: "output" }
      }

      const handle = yield* spawner
        .spawn(
          ChildProcess.make(settings.binary, args, {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "pipe",
            forceKillAfter: settings.forceKillAfter,
            additionalFds
          })
        )
        .pipe(
          Scope.provide(owner),
          mapEffectErrors(
            (cause) => new SpawnError({ binary: settings.binary, cause })
          )
        )
      if (spawned) yield* Deferred.succeed(spawned, undefined)

      const stderr = new ByteTail(settings.stderrTailBytes)
      const taskFailed =
        externalFailure ??
        (yield* Deferred.make<never, PipeError | OutputError>())
      const closeInputs = yield* Deferred.make<void>()
      const draining = yield* Deferred.make<void>()
      // Completed on exit code 0. No consumer sees the end of its output
      // before.
      const succeeded = yield* Deferred.make<void>()

      const stderrFiber = yield* fork(drainToTail(handle.stderr, 2, stderr))
      // One fiber per task: a parallel traversal would wait for sibling
      // finalizers before failing, and those may need the supervisor to stop
      // another task.
      const inputFibers = yield* Effect.forEach(
        compiled.inputStreams,
        (input) => fork(feedInput(handle, input, closeInputs, taskFailed))
      )
      const sinks = yield* Effect.forEach(compiled.outputStreams, (output) =>
        Effect.gen(function* () {
          const queue = yield* Queue.bounded<
            Uint8Array,
            PipeError | Cause.Done
          >(1)
          const fiber = yield* fork(
            drainOutput(output, queue, succeeded, taskFailed)
          )
          return { fd: output.fd, queue, fiber }
        })
      )
      const pumpFibers: Array<Fiber.Fiber<void, unknown>> = sinks.map(
        ({ fiber }) => fiber
      )
      if (onProgress) {
        pumpFibers.push(
          yield* fork(deliverProgress(handle, onProgress, taskFailed))
        )
      }
      // Forked before the finalizer below is added, so that they still drain
      // while it runs.
      const forwardFibers = yield* Effect.forEach(
        [
          ...targets.map((target) =>
            forwardToReader(handle, target, draining, succeeded)
          ),
          ...sinks.map(({ fd, queue, fiber }) =>
            forwardToSink(handle, fd, queue, draining, fiber)
          )
        ],
        (forward) => fork(forward)
      )
      const fibers = [
        stderrFiber,
        ...inputFibers,
        ...pumpFibers,
        ...forwardFibers
      ] as const

      // Closed rather than interrupted, so that a process blocked on reading
      // sees EOF and defects of the source's finalizers are still reported.
      const stopInputs = Deferred.succeed(closeInputs, undefined).pipe(
        Effect.andThen(Fiber.awaitAll(inputFibers))
      )
      // Everything stops together: a caller's finalizer may wait for a resource
      // that only another task releases.
      const abandon = Effect.gen(function* () {
        const running = yield* Effect.orElseSucceed(
          handle.isRunning,
          () => false
        )
        yield* Deferred.succeed(draining, undefined)
        yield* Effect.all(
          [
            Fiber.interruptAll(pumpFibers),
            stopInputs,
            running
              ? Effect.ignore(
                  handle.kill({ forceKillAfter: settings.forceKillAfter })
                )
              : Effect.void
          ],
          { concurrency: "unbounded", discard: true }
        )
      })
      // Runs before the fibers are interrupted and the process is released.
      // Only a cancelled run still has failures and cleanup defects to report
      // here.
      yield* Scope.addFinalizerExit(owner, (runExit) =>
        Effect.gen(function* () {
          yield* abandon
          yield* annotateExitCode(handle)
          if (
            !(Exit.isFailure(runExit) && Cause.hasInterruptsOnly(runExit.cause))
          ) {
            return
          }
          const exits = yield* settleAll(fibers)
          const reasons = uniqueReasons(exits.flatMap(failureReasons))
          if (reasons.length > 0) {
            // Finalizers have no typed error channel; these reasons belong to
            // the run's error type.
            yield* Effect.failCause(
              Cause.fromReasons(reasons)
            ) as Effect.Effect<never>
          }
        })
      )

      const failWith = (
        first: ReadonlyArray<Cause.Reason<unknown>>,
        exits: ReadonlyArray<Exit.Exit<unknown, unknown>>
      ) =>
        Effect.failCause(
          Cause.fromReasons(
            uniqueReasons([...first, ...exits.flatMap(failureReasons)])
          )
        )

      const stopOnFailure = Effect.fnUntraced(function* (
        failure: Exit.Failure<unknown, unknown>
      ) {
        if (Cause.hasInterruptsOnly(failure.cause))
          return yield* Effect.failCause(failure.cause)
        yield* abandon
        return yield* failWith(
          failureReasons(failure),
          yield* settleAll(fibers)
        )
      })

      const failedTask = Deferred.await(taskFailed)
      // Unlike a parallel traversal, reports the first failure without
      // interrupting the others.
      const joined = Fiber.joinAll(fibers)
      const raced = yield* Effect.exit(
        Effect.raceFirst(
          awaitExit(handle),
          Effect.raceFirst(Effect.andThen(joined, Effect.never), failedTask)
        )
      )
      if (Exit.isFailure(raced)) return yield* stopOnFailure(raced)
      const exit = raced.value
      if (exit.exitCode !== null) {
        yield* Effect.annotateCurrentSpan("process.exit.code", exit.exitCode)
      }

      if (exit.exitCode !== 0) {
        // Stopped together: an input finalizer may wait for a consumer, which
        // does not end by itself after a failed exit.
        const [inputExits, pumpExits] = yield* Effect.all(
          [stopInputs, settleAll(pumpFibers)],
          { concurrency: "unbounded" }
        )
        // Only stderr is awaited, for the diagnostics.
        const outputExits = [...pumpExits, ...(yield* settleAll(forwardFibers))]
        const stderrExit = yield* Fiber.await(stderrFiber)
        const exitError = new ExitError({
          binary: settings.binary,
          exitCode: exit.exitCode,
          stderr: stderr.text(),
          cause: exit.cause
        })
        return yield* failWith(
          [Cause.makeFailReason(exitError), ...exit.reasons],
          [...inputExits, ...outputExits, stderrExit]
        )
      }

      yield* Deferred.succeed(succeeded, undefined)
      // Every task stays watched while inputs close: an input finalizer may
      // need a sink to stop, and a sink can still fail on its last write.
      yield* Deferred.succeed(closeInputs, undefined)
      const drained = yield* Effect.exit(Effect.raceFirst(joined, failedTask))
      if (Exit.isFailure(drained)) return yield* stopOnFailure(drained)
      return { args, stderr: stderr.text() } satisfies RunResult
    })
  )

/**
 * The sliding buffer keeps the descriptor drained however slow the callback is.
 */
const deliverProgress = (
  handle: ChildProcessHandle,
  onProgress: (progress: Progress) => Effect.Effect<unknown, unknown, unknown>,
  taskFailed: Deferred.Deferred<never, PipeError | OutputError>
) =>
  handle.getOutputFd(PROGRESS_FD).pipe(
    mapStreamErrors(
      (cause) => new PipeError({ fd: PROGRESS_FD, direction: "output", cause })
    ),
    // Reported before the buffer, which holds a failure back while a call runs.
    Stream.tapCause((cause) => Deferred.failCause(taskFailed, cause)),
    Stream.mapAccum(
      () => new ProgressParser(),
      (parser, chunk: Uint8Array) => [parser, parser.push(chunk)] as const,
      { onHalt: (parser) => parser.end() }
    ),
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.runForEach(onProgress)
  )
