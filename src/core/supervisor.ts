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

// Runs a compiled command: spawns ffmpeg and supervises its inputs, outputs and
// progress until everything has settled.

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
   * Failed by a task that has to be stopped by the supervisor: a descriptor
   * failed, a source interrupted itself, a function read its stream twice, or a
   * `running.read` reader stopped before its end. Watched directly because the
   * task's own exit waits for caller finalizers, which may in turn wait for
   * another task to be stopped.
   */
  readonly taskFailed?:
    | Deferred.Deferred<never, PipeError | OutputError>
    | undefined
  /** Completed once ffmpeg has been spawned. */
  readonly spawned?: Deferred.Deferred<void> | undefined
}

export const execute = (
  spawner: ChildProcessSpawner["Service"],
  settings: Settings,
  compiled: CompiledCommand<unknown, unknown>,
  { onProgress, targets, taskFailed: externalFailure, spawned }: Channels
) =>
  // The run's own resources go into `owner` explicitly. `Effect.scoped` would
  // hide the caller's scope from their streams, sinks, functions and callbacks,
  // whose types ask for it.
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

      // Media only travels over dedicated descriptors; stdin/stdout are unused.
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
      // Completed once ffmpeg exited with code 0: no consumer sees the end of
      // an output before.
      const succeeded = yield* Deferred.make<void>()

      const stderrFiber = yield* fork(drainToTail(handle.stderr, 2, stderr))
      // Supervise each input, consumer and progress callback directly. A failing
      // parallel traversal waits for sibling finalizers, which may need the
      // supervisor to stop another task before they can finish.
      const inputFibers = yield* Effect.forEach(
        compiled.inputStreams,
        (input) => fork(feedInput(handle, input, closeInputs, taskFailed))
      )
      // Each output has a queue so its forwarder can keep draining the
      // descriptor when its consumer is interrupted.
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
      // One fiber per descriptor: interrupting a reader stops it from reading,
      // so a forwarder failing must not interrupt the others. Forked before the
      // finalizer below is added, so that they still drain while it runs.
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

      // Inputs are always stopped by closing them rather than by interrupting
      // the feeders: the source is interrupted and the descriptor ended, so a
      // process blocked on reading sees EOF, and defects raised by the
      // source's finalizers are still reported. Completes once the end is
      // flushed, the pipe breaks or ffmpeg has exited (by itself or through
      // the kill).
      const stopInputs = Deferred.succeed(closeInputs, undefined).pipe(
        Effect.andThen(Fiber.awaitAll(inputFibers))
      )
      // Abandons the run: output descriptors are drained (see
      // `forwardOutput`), sinks and the progress callback stop, inputs are
      // closed, and a still-running process is terminated with the configured
      // SIGKILL escalation. The last three start together and are all
      // awaited: a caller's finalizer may wait for another caller resource
      // (e.g. a sink for the source sharing its connection) that is only
      // released by one of the others.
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
      // Runs before the scoped fibers are interrupted and the platform
      // releases the handle. Failed and successful runs have already settled
      // and reported every task; a cancelled run (only interruptions) reports
      // the failures and cleanup defects of its tasks here, next to the
      // original interruption. An exit code not yet recorded (the run was
      // stopped before the process exited) is recorded here once known.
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
            // the run's own error type and are merged into its cause.
            yield* Effect.failCause(
              Cause.fromReasons(reasons)
            ) as Effect.Effect<never>
          }
        })
      )

      /**
       * Fails with every reason reported by the settled fibers plus `first`,
       * dropping the supervisor's own interruptions.
       */
      const failWith = (
        first: ReadonlyArray<Cause.Reason<unknown>>,
        exits: ReadonlyArray<Exit.Exit<unknown, unknown>>
      ) =>
        Effect.failCause(
          Cause.fromReasons(
            uniqueReasons([...first, ...exits.flatMap(failureReasons)])
          )
        )

      // Preserve the triggering failure before collecting cleanup defects.
      // For cancellation the scope finalizer performs the same shutdown.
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
      // Joining observes each failure immediately without interrupting peers.
      // Even when all tasks succeed we must wait for the process exit.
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

      // Once ffmpeg has exited nothing reads its inputs anymore, so pending
      // (possibly infinite) sources are stopped and their finalizers awaited.
      // Failures already observed and cleanup defects are kept.
      if (exit.exitCode !== 0) {
        // Inputs and sinks are stopped together: an input finalizer may wait
        // for an output consumer to be released, and consumers no longer end
        // by themselves when ffmpeg failed.
        const [inputExits, pumpExits] = yield* Effect.all(
          [stopInputs, settleAll(pumpFibers)],
          { concurrency: "unbounded" }
        )
        // Outputs are not awaited for a failed process; stderr is, for the
        // diagnostics. The exit is reported first, along with any genuine
        // failure of the other tasks.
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
      // Keep watching every task while inputs close. An input finalizer may
      // need a sink to stop, and another sink can still fail on its last write.
      yield* Deferred.succeed(closeInputs, undefined)
      const drained = yield* Effect.exit(Effect.raceFirst(joined, failedTask))
      if (Exit.isFailure(drained)) return yield* stopOnFailure(drained)
      return { args, stderr: stderr.text() } satisfies RunResult
    })
  )

/**
 * Parse the progress descriptor and hand updates to the callback through a
 * sliding buffer of one: the descriptor is always drained, the callback runs
 * serially and only ever sees the most recent pending update.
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
    // Told before the buffer, which holds a failure back while a call runs.
    Stream.tapCause((cause) => Deferred.failCause(taskFailed, cause)),
    Stream.mapAccum(
      () => new ProgressParser(),
      (parser, chunk: Uint8Array) => [parser, parser.push(chunk)] as const,
      { onHalt: (parser) => parser.end() }
    ),
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.runForEach(onProgress)
  )
