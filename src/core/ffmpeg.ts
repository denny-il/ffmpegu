import type * as Arr from "effect/Array"
import type * as ByteSize from "effect/ByteSize"
import * as Cause from "effect/Cause"
import * as Channel from "effect/Channel"
import type * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as PubSub from "effect/PubSub"
import * as Queue from "effect/Queue"
import * as ChildProcess from "effect/process/ChildProcess"
import {
  type ChildProcessHandle,
  ChildProcessSpawner
} from "effect/process/ChildProcessSpawner"
import * as Ref from "effect/Ref"
import * as Scope from "effect/Scope"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import {
  CommandError,
  ExitError,
  type FFmpegError,
  OutputError,
  PipeError,
  ReaderStoppedEarly,
  SinkEndedEarly,
  SpawnError,
  StreamOutput,
  StreamReadTwice
} from "../errors.ts"
import type { Progress, RunResult } from "../types/index.ts"
import {
  type CompiledCommand,
  type CompiledInputStream,
  type CompiledOutputStream,
  type Command,
  PROGRESS_FD
} from "./command.ts"
import { ByteTail, ProgressParser } from "./diagnostics.ts"
import type { ReadableOutput } from "./output.ts"
import {
  annotateExitCode,
  awaitExit,
  byteLimit,
  DEFAULT_FORCE_KILL_AFTER,
  DEFAULT_STDERR_TAIL_BYTES,
  drainToTail,
  durationOption,
  executableName,
  failureReasons,
  isClosedByReader,
  mapEffectErrors,
  mapStreamErrors,
  orDieInvalid,
  settle,
  settleAll,
  uniqueReasons,
  validatedConfig
} from "./process.ts"

export interface RunOptions<PE = never, PR = never> {
  /**
   * Called serially with the latest progress block. Updates that arrive while
   * a call is running are coalesced to the most recent one, so a slow
   * callback never stalls media. On success the last pending update is
   * delivered and awaited; failures of the callback fail the run.
   */
  readonly onProgress?:
    | ((progress: Progress) => Effect.Effect<unknown, PE, PR>)
    | undefined
}

export interface StartOptions {
  /**
   * Whether ffmpeg reports progress to `running.progress`. Defaults to
   * `true`. With `false` the progress pipe is not set up, ffmpeg keeps
   * printing its statistics to stderr, and `progress` is empty.
   */
  readonly progress?: boolean | undefined
}

/**
 * A running ffmpeg process, returned by `FFmpeg.start`. It belongs to the
 * scope `start` ran in: closing the scope while it runs terminates ffmpeg and
 * releases the inputs, and a handle or reader used after that sees the run
 * interrupted.
 *
 * Every caller-read output must be read, all of them concurrently: ffmpeg
 * stalls once the pipe of an output nobody reads is full, which includes
 * reading them one after the other.
 *
 * A failure that neither `result` nor a `read` stream delivered by the time
 * the scope closes is raised as a defect then, since the scope may belong to
 * code whose error type does not mention it. A run that only failed because
 * a reader stopped early is not: the reader's owner stopped it.
 */
export interface Running<E> {
  /**
   * Progress blocks reported by ffmpeg. Reading is optional and never slows
   * ffmpeg: a reader sees the latest update only (updates arriving while it
   * is busy are coalesced) and one that starts late starts with the latest.
   * Ends once the run ended, whatever its outcome; never fails. Empty with
   * `{ progress: false }`.
   */
  readonly progress: Stream.Stream<Progress>
  /**
   * The bytes of one of the command's `Output.toStream(...options)` outputs,
   * one chunk in flight: a reader that stops pulling pauses ffmpeg. Ends once
   * ffmpeg exited with code 0 and the whole run succeeded; otherwise fails
   * with the cause `result` fails with, after the chunks already emitted.
   *
   * Each output can be read once; a second read, or an output that is not
   * one of this command's, fails with `CommandError` (`StreamOutput`). A
   * reader stopping before the end of its stream (by `Stream.take`, a
   * failure or interruption) fails the run with `OutputError`
   * (`ReaderStoppedEarly`) and terminates ffmpeg.
   */
  readonly read: (
    output: ReadableOutput
  ) => Stream.Stream<Uint8Array, FFmpegError | E>
  /**
   * Waits for the run: succeeds once ffmpeg exited with code 0 and every
   * sink, function and caller-read output finished, otherwise fails with the
   * run's failure. Can be awaited several times.
   */
  readonly result: Effect.Effect<
    RunResult,
    ExitError | PipeError | OutputError | E
  >
}

export interface FFmpegConfig {
  /** Binary name or path. Defaults to `"ffmpeg"`. */
  readonly binary?: string | undefined
  /**
   * Grace period after SIGTERM before SIGKILL. Defaults to 5 seconds. Must
   * not be negative or NaN; `0` (or `-0`) escalates at once, `"Infinity"`
   * never does. Strings with a leading `-` are rejected. Every element of a tuple and field of a duration object must
   * be non-negative (mixed signs are rejected), with a total of at most
   * `Number.MAX_SAFE_INTEGER` nanoseconds (about 104 days).
   */
  readonly forceKillAfter?: Duration.Input | undefined
  /**
   * Bytes of stderr kept for results and errors, as a byte count or a size
   * such as `"64 KiB"`. Defaults to 64 KiB.
   */
  readonly stderrTailBytes?: ByteSize.Input | undefined
}

export interface FFmpegService {
  /**
   * Start a command and return once ffmpeg has been spawned. Inputs,
   * outputs and progress are supervised in the background until the run
   * ends or the scope closes; see {@link Running}.
   */
  readonly start: <E, R>(
    command: Command<E, R>,
    options?: StartOptions
  ) => Effect.Effect<Running<E>, CommandError | SpawnError, R | Scope.Scope>
  /**
   * Run a command to its end. Fails before spawning with `CommandError`
   * (`StreamOutput`) if the command has an `Output.toStream(...options)`
   * output, which nothing would read.
   */
  readonly run: <E, R, PE = never, PR = never>(
    command: Command<E, R>,
    options?: RunOptions<PE, PR>
  ) => Effect.Effect<RunResult, FFmpegError | E | PE, R | PR>
  /**
   * Run a command, emitting the bytes of `output`, its only
   * `Output.toStream(...options)` output, as the consumer pulls them. ffmpeg
   * starts when the stream is pulled, again for every consumption. The stream
   * ends once ffmpeg exited successfully; it fails like `run` after the
   * chunks already emitted. Ending consumption early terminates ffmpeg and
   * releases the inputs.
   */
  readonly stream: <E, R, PE = never, PR = never>(
    command: Command<E, R>,
    output: ReadableOutput,
    options?: RunOptions<PE, PR>
  ) => Stream.Stream<Uint8Array, FFmpegError | E | PE, R | PR>
}

export class FFmpeg extends Context.Service<FFmpeg, FFmpegService>()(
  "ffmpegu/FFmpeg"
) {
  /**
   * Layer running `ffmpeg` through the provided `ChildProcessSpawner`.
   * Invalid options are defects.
   */
  static layer = (
    options: FFmpegConfig = {}
  ): Layer.Layer<FFmpeg, never, ChildProcessSpawner> =>
    Layer.effect(
      FFmpeg,
      Effect.flatMap(orDieInvalid(toSettings(options)), make)
    )

  /**
   * Like {@link FFmpeg.layer}, reading options from `Config`: either a
   * `Config` of all options or a record of a `Config` per option. Invalid
   * values fail with `ConfigError`.
   */
  static layerConfig = (
    options: Config.Wrap<FFmpegConfig>
  ): Layer.Layer<FFmpeg, Config.ConfigError, ChildProcessSpawner> =>
    Layer.effect(
      FFmpeg,
      Effect.flatMap(validatedConfig(options, toSettings), make)
    )

  /** Start a command with the `FFmpeg` service from the context. */
  static start = <E, R>(
    command: Command<E, R>,
    options?: StartOptions
  ): Effect.Effect<
    Running<E>,
    CommandError | SpawnError,
    FFmpeg | R | Scope.Scope
  > => FFmpeg.use((ffmpeg) => ffmpeg.start(command, options))

  /** Run a command with the `FFmpeg` service from the context. */
  static run = <E, R, PE = never, PR = never>(
    command: Command<E, R>,
    options?: RunOptions<PE, PR>
  ): Effect.Effect<RunResult, FFmpegError | E | PE, FFmpeg | R | PR> =>
    FFmpeg.use((ffmpeg) => ffmpeg.run(command, options))

  /** Stream a command's output with the `FFmpeg` service from the context. */
  static stream = <E, R, PE = never, PR = never>(
    command: Command<E, R>,
    output: ReadableOutput,
    options?: RunOptions<PE, PR>
  ): Stream.Stream<Uint8Array, FFmpegError | E | PE, FFmpeg | R | PR> =>
    Stream.unwrap(
      FFmpeg.use((ffmpeg) =>
        Effect.succeed(ffmpeg.stream(command, output, options))
      )
    )
}

interface Settings {
  readonly binary: string
  readonly forceKillAfter: Duration.Duration
  readonly stderrTailBytes: number
}

const toSettings = Effect.fnUntraced(function* (options: FFmpegConfig) {
  return {
    binary: options.binary ?? "ffmpeg",
    forceKillAfter: yield* durationOption(
      "forceKillAfter",
      options.forceKillAfter,
      DEFAULT_FORCE_KILL_AFTER
    ),
    stderrTailBytes: yield* byteLimit(
      "stderrTailBytes",
      options.stderrTailBytes,
      DEFAULT_STDERR_TAIL_BYTES
    )
  } satisfies Settings
})

const misuse = (count: number, message: string) =>
  new CommandError({ reason: new StreamOutput({ count, message }) })

/**
 * Forks a run into its owning scope. Closing the scope before the outcome
 * was observed interrupts the run (if still running), which terminates ffmpeg
 * and releases the inputs, and then reports what the run failed with,
 * `report` deciding how. Forked and guarded without an interruption point in
 * between, so that no run escapes the finalizer; the run stays interruptible.
 */
const forkRun = <A>(
  owner: Scope.Scope,
  run: Effect.Effect<A, unknown, unknown>,
  observed: Ref.Ref<boolean>,
  report: (
    reasons: ReadonlyArray<Cause.Reason<unknown>>
  ) => Effect.Effect<void, unknown>
) =>
  Effect.uninterruptible(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkIn(Effect.interruptible(run), owner)
      yield* Scope.addFinalizer(
        owner,
        Effect.gen(function* () {
          if (yield* Ref.get(observed)) return
          const reasons = failureReasons(yield* settle(fiber))
          // Finalizers have no typed error channel; see `execute`.
          if (reasons.length > 0) {
            yield* report(reasons) as Effect.Effect<void>
          }
        })
      )
      return fiber
    })
  )

/**
 * Awaits a run forked by `forkRun`, marking its outcome observed. `owner`, a
 * scope of the run's own, is closed then: nothing is left to report, and the
 * caller's scope would otherwise keep every finished run until it closes.
 */
const awaitRun = <A>(
  fiber: Fiber.Fiber<A, unknown>,
  observed: Ref.Ref<boolean>,
  owner?: Scope.Closeable
) =>
  Effect.uninterruptibleMask((restore) =>
    restore(Fiber.await(fiber)).pipe(
      Effect.tap(Ref.set(observed, true)),
      Effect.tap((exit) => (owner ? Scope.close(owner, exit) : Effect.void)),
      Effect.flatMap((exit) =>
        Exit.isSuccess(exit)
          ? Effect.succeed(exit.value)
          : Effect.failCause(exit.cause)
      )
    )
  )

/**
 * The bytes of a caller-read output, then the run's outcome. Reaching the end
 * of the bytes is reported to the run, which only succeeds once every reader
 * got there.
 */
const readTarget = <E>(
  target: ReadTarget,
  outcome: Effect.Effect<unknown, E>
): Stream.Stream<Uint8Array, E> =>
  Stream.fromQueue(target.queue).pipe(
    Stream.concat(
      Stream.drain(Stream.fromEffect(Deferred.succeed(target.ended, undefined)))
    ),
    Stream.concat(Stream.drain(Stream.fromEffect(outcome)))
  )

/**
 * A progress update, or the end of the run. Both carry the latest update, so
 * that a reader whose buffer slid past the last one still sees it.
 */
interface ProgressEvent {
  readonly latest: Progress | undefined
  readonly end: boolean
}

const isReaderStopped = (reason: Cause.Reason<unknown>) =>
  reason._tag === "Fail" &&
  reason.error instanceof OutputError &&
  reason.error.reason._tag === "ReaderStoppedEarly"

const make = Effect.fnUntraced(function* (settings: Settings) {
  const spawner = yield* ChildProcessSpawner

  // A run gets a scope of its own inside the caller's. It is closed if `start`
  // does not get to return a handle, as nobody could stop the run otherwise.
  const start = (command: Command<unknown, unknown>, options?: StartOptions) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const owner = yield* Scope.fork(yield* Effect.scope)
        return yield* restore(startIn(owner, command, options)).pipe(
          Effect.onError((cause) => Scope.close(owner, Exit.failCause(cause)))
        )
      })
    )

  const startIn = Effect.fnUntraced(function* (
    owner: Scope.Closeable,
    command: Command<unknown, unknown>,
    options?: StartOptions
  ) {
    const compiled = yield* Effect.fromResult(command.compile())
    // Latest event only, per reader; replayed to readers that start late.
    const progress =
      options?.progress === false
        ? undefined
        : yield* PubSub.sliding<ProgressEvent>({ capacity: 1, replay: 1 })
    let latest: Progress | undefined
    const targets = new Map<ReadableOutput, ReadTarget>()
    for (const { fd, output } of compiled.readOutputs) {
      targets.set(output, yield* makeTarget(fd))
    }
    const taskFailed = yield* Deferred.make<never, PipeError | OutputError>()
    const spawned = yield* Deferred.make<void>()
    const observed = yield* Ref.make(false)

    const run = execute(spawner, settings, compiled, {
      onProgress:
        progress &&
        ((update) => {
          latest = update
          return PubSub.publish(progress, { latest, end: false })
        }),
      targets: [...targets.values()],
      taskFailed,
      spawned
    }).pipe(
      Effect.withSpan("ffmpegu/FFmpeg.start", {
        attributes: runAttributes(settings, command, compiled, !!progress)
      }),
      Effect.onExit(() =>
        Effect.all(
          [
            ...[...targets.values()].map((target) => Queue.end(target.queue)),
            progress
              ? Effect.suspend(() =>
                  PubSub.publish(progress, { latest, end: true })
                )
              : Effect.void
          ],
          { discard: true }
        )
      )
    )
    const fiber = yield* forkRun(owner, run, observed, (reasons) => {
      // A reader that stopped early stopped the run on its owner's behalf.
      const unobserved = reasons.filter((reason) => !isReaderStopped(reason))
      return unobserved.length === 0
        ? Effect.void
        : Effect.failCause(
            Cause.fromReasons(
              unobserved.map((reason) =>
                reason._tag === "Fail"
                  ? Cause.makeDieReason(reason.error)
                  : reason
              )
            )
          )
    })

    // A run that ends before spawning (it could not) fails `start` instead.
    yield* Effect.raceFirst(Deferred.await(spawned), Fiber.await(fiber))
    if (!(yield* Deferred.isDone(spawned))) {
      yield* Ref.set(observed, true)
      return yield* Fiber.join(fiber) as Effect.Effect<never, SpawnError>
    }

    const result = awaitRun(fiber, observed, owner)
    const claimed = new Set<ReadTarget>()
    const read = (output: ReadableOutput) =>
      Stream.unwrap(
        Effect.sync(() => {
          const target = targets.get(output)
          if (target === undefined || claimed.has(target)) {
            return Stream.fail(
              misuse(
                targets.size,
                target === undefined
                  ? "The output is not an Output.toStream output of the started command."
                  : "The output is already being read; each output of a run can be read once."
              )
            )
          }
          claimed.add(target)
          // Set once the run's outcome reached this reader. One interrupted
          // while still waiting for it did not reach the end of its stream.
          let settled = false
          const outcome = result.pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                settled = !(
                  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                )
              })
            )
          )
          return readTarget(target, outcome).pipe(
            Stream.ensuring(
              Effect.suspend(() =>
                settled
                  ? Effect.void
                  : Deferred.fail(
                      taskFailed,
                      new OutputError({
                        reason: new ReaderStoppedEarly({ fd: target.fd })
                      })
                    )
              )
            )
          )
        })
      )

    return {
      progress: progress
        ? Stream.fromPubSub(progress).pipe(
            Stream.takeUntil((event) => event.end),
            Stream.mapAccum(
              (): Progress | undefined => undefined,
              (seen, event) =>
                event.latest === undefined || event.latest === seen
                  ? [seen, []]
                  : [event.latest, [event.latest]]
            )
          )
        : Stream.empty,
      read,
      result
    } satisfies Running<unknown>
  })

  const run = Effect.fn("ffmpegu/FFmpeg.run")(function* (
    command: Command<unknown, unknown>,
    options?: RunOptions<unknown, unknown>
  ) {
    const compiled = yield* Effect.fromResult(command.compile())
    yield* Effect.annotateCurrentSpan(
      runAttributes(
        settings,
        command,
        compiled,
        options?.onProgress !== undefined
      )
    )
    const count = compiled.readOutputs.length
    if (count > 0) {
      return yield* misuse(
        count,
        "The command has an Output.toStream output for the caller to read, which FFmpeg.run would never read. Use FFmpeg.stream or FFmpeg.start, or pass a function to Output.toStream."
      )
    }
    return yield* execute(spawner, settings, compiled, {
      onProgress: options?.onProgress,
      targets: []
    })
  })

  const stream = (
    command: Command<unknown, unknown>,
    output: ReadableOutput,
    options?: RunOptions<unknown, unknown>
  ) =>
    // Read before `Stream.unwrap` provides a scope of its own.
    Stream.serviceOption(Scope.Scope).pipe(
      Stream.flatMap((caller) => streamIn(caller, command, output, options))
    )

  const streamIn = (
    caller: Option.Option<Scope.Scope>,
    command: Command<unknown, unknown>,
    output: ReadableOutput,
    options?: RunOptions<unknown, unknown>
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const compiled = yield* Effect.fromResult(command.compile())
        const outputs = compiled.readOutputs
        const read = outputs.find((entry) => entry.output === output)
        if (read === undefined || outputs.length > 1) {
          return yield* misuse(
            outputs.length,
            read === undefined
              ? "The output is not an Output.toStream output of the command, so FFmpeg.stream has nothing to read."
              : `The command has ${outputs.length} Output.toStream outputs for the caller to read; FFmpeg.stream reads one. Read several with FFmpeg.start, or pass a function to Output.toStream for the others.`
          )
        }
        // A single chunk in flight: the forwarder waits for the consumer to
        // take each chunk, so ffmpeg's writes are paced through the pipe.
        const target = yield* makeTarget(read.fd)
        // Set once the consumer has read the run's outcome.
        const observed = yield* Ref.make(false)
        // A consumer that stops before reading the outcome interrupts the
        // run. Failures and cleanup defects it reports have no other
        // observer, so they fail the stream, as they would fail a cancelled
        // `run`.
        const fiber = yield* forkRun(
          yield* Effect.scope,
          execute(spawner, settings, compiled, {
            onProgress: options?.onProgress,
            targets: [target]
          }).pipe(
            (run) =>
              Option.isSome(caller) ? Scope.provide(run, caller.value) : run,
            Effect.withSpan("ffmpegu/FFmpeg.stream", {
              attributes: runAttributes(
                settings,
                command,
                compiled,
                options?.onProgress !== undefined
              )
            }),
            Effect.onExit(() => Queue.end(target.queue))
          ),
          observed,
          (reasons) => Effect.failCause(Cause.fromReasons(reasons))
        )
        return readTarget(target, awaitRun(fiber, observed))
      })
    )

  // The implementation is checked against `unknown` error/requirement types;
  // callers get their own `E`/`R` back, which `execute` passes through.
  return FFmpeg.of({
    start: start as FFmpegService["start"],
    run: run as FFmpegService["run"],
    stream: stream as FFmpegService["stream"]
  })
})

/**
 * Span attributes of a run. Paths, URLs, argv and stderr can carry
 * credentials, so only the binary's file name and counts are recorded.
 */
const runAttributes = (
  settings: Settings,
  command: Command<unknown, unknown>,
  compiled: CompiledCommand<unknown, unknown>,
  progress: boolean
) => ({
  "process.executable.name": executableName(settings.binary),
  "ffmpegu.inputs": command.inputs.length,
  "ffmpegu.outputs": command.outputs.length,
  "ffmpegu.input_streams": compiled.inputStreams.length,
  "ffmpegu.output_streams":
    compiled.outputStreams.length + compiled.readOutputs.length,
  "ffmpegu.progress": progress
})

/** A caller-read output: the queue behind its reader. */
interface ReadTarget {
  readonly fd: number
  readonly queue: Queue.Queue<Uint8Array, Cause.Done>
  /** Completed by the reader once it has taken every chunk. */
  readonly ended: Deferred.Deferred<void>
}

const makeTarget = (fd: number) =>
  Effect.all({
    fd: Effect.succeed(fd),
    queue: Queue.bounded<Uint8Array, Cause.Done>(1),
    ended: Deferred.make<void>()
  })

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

const execute = (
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
        additionalFds[ChildProcess.fdName(PROGRESS_FD)] = { type: "output" }
      }
      for (const { fd } of compiled.inputStreams) {
        additionalFds[ChildProcess.fdName(fd)] = { type: "input" }
      }
      for (const { fd } of compiled.outputStreams) {
        additionalFds[ChildProcess.fdName(fd)] = { type: "output" }
      }
      for (const { fd } of targets) {
        additionalFds[ChildProcess.fdName(fd)] = { type: "output" }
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
 * Write a caller stream into an input descriptor.
 *
 * The source and the descriptor run in separate fibers joined by a queue
 * holding one of the source's batches:
 * - the producer runs the caller stream into the queue; it is only ever
 *   stopped by plain fiber interruption, which keeps defects raised by the
 *   source's finalizers in its exit (`Stream.interruptWhen` would drop them);
 * - the consumer writes the queue into the library-owned sink, so only sink
 *   failures are classified and caller errors never pass through it. Ending
 *   the queue ends the descriptor, so a process blocked on reading sees EOF.
 *
 * Batches (the arrays of chunks a stream emits per pull) are handed over
 * whole: nothing is copied, and the sink writes a batch at once rather than
 * paying per-chunk Effect work. Backpressure is bounded in batches
 * accordingly: the source runs at most three of its batches ahead of the
 * descriptor (one being written, one queued, one waiting for room). A batch
 * is written after it is emitted, so until the run settles the source must
 * not mutate or reuse it; producers with reusable buffers copy before emitting.
 *
 * Closing stops the producer and ends the queue; the consumer then flushes
 * what was queued and ends the descriptor, which completes once the end is
 * flushed, the pipe breaks or ffmpeg has exited. The reader closing its end is
 * not an error by itself: the exit code decides the outcome. All waiting is
 * interruptible; collecting and combining the fibers' exits is not, so every
 * failure and cleanup defect is reported.
 */
const feedInput = (
  handle: ChildProcessHandle,
  { fd, source }: CompiledInputStream<unknown, unknown>,
  close: Deferred.Deferred<void>,
  taskFailed: Deferred.Deferred<never, PipeError | OutputError>
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const queue = yield* Queue.bounded<
        Arr.NonEmptyReadonlyArray<Uint8Array>,
        Cause.Done
      >(1)
      // Started immediately so that a source is always running (and owns its
      // resources) by the time the feeder can be stopped.
      const producer = yield* Effect.forkChild(
        Effect.interruptible(
          Stream.runForEachArray(source, (batch) =>
            Queue.offer(queue, batch)
          ).pipe(Effect.andThen(Queue.end(queue)))
        ),
        { startImmediately: true }
      )
      const consumerReasons = (exit: Exit.Exit<unknown, unknown>) =>
        failureReasons(exit).filter(
          (reason) =>
            !(reason._tag === "Fail" && reason.error instanceof InputClosed)
        )
      const consumer = yield* Effect.forkChild(
        Effect.interruptible(
          Stream.run(
            // Each queued batch is emitted as one array.
            Stream.fromChannel(Channel.fromQueue(queue)),
            handle.getInputFd(fd).pipe(
              Sink.catchCause((cause) =>
                Effect.failCause(
                  Cause.map(cause, (error) =>
                    isClosedByReader(error)
                      ? new InputClosed()
                      : new PipeError({
                          fd,
                          direction: "input",
                          cause: error
                        })
                  )
                )
              )
            )
          ).pipe(
            // Told here, whatever the feeder waits for: it reports a failure
            // only once the source's finalizers are done, which may need the
            // supervisor to stop another task.
            Effect.onExit((exit) => {
              const reasons = consumerReasons(exit)
              return reasons.length === 0
                ? Effect.void
                : Deferred.failCause(
                    taskFailed,
                    // Caller errors never pass through the consumer.
                    Cause.fromReasons(reasons) as Cause.Cause<PipeError>
                  )
            })
          )
        )
      )
      const done = (
        first: ReadonlyArray<Cause.Reason<unknown>>,
        producerExit: Exit.Exit<unknown, unknown>,
        consumerExit: Exit.Exit<unknown, unknown>
      ) => {
        const reasons = uniqueReasons([
          ...first,
          ...failureReasons(producerExit),
          ...consumerReasons(consumerExit)
        ])
        return reasons.length === 0
          ? Effect.void
          : Effect.failCause(Cause.fromReasons(reasons))
      }

      const producerFailed = Fiber.await(producer).pipe(
        Effect.flatMap((exit) =>
          Exit.isSuccess(exit) ? Effect.never : Effect.succeed(exit)
        )
      )
      const waited = yield* Effect.exit(
        restore(
          Effect.raceFirst(
            Fiber.await(consumer).pipe(Effect.as("written" as const)),
            Effect.raceFirst(
              producerFailed.pipe(Effect.as("failed" as const)),
              Deferred.await(close).pipe(Effect.as("closed" as const))
            )
          )
        )
      )

      if (Exit.isFailure(waited)) {
        // The feeder itself was interrupted (run cancelled, sibling failed).
        return yield* done(
          waited.cause.reasons,
          yield* settle(producer),
          yield* settle(consumer)
        )
      }
      switch (waited.value) {
        case "written":
          // Source ended and everything was written, or the descriptor
          // failed or was closed by the reader.
          return yield* done(
            [],
            yield* settle(producer),
            yield* Fiber.await(consumer)
          )
        case "failed": {
          // All reasons: a source interrupting itself interrupts the run.
          const producerExit = yield* Fiber.await(producer)
          const selfInterrupted =
            Exit.isFailure(producerExit) &&
            Cause.hasInterruptsOnly(producerExit.cause)
          // Releasing the descriptor can give ffmpeg EOF (the platform
          // destroys it when the consumer is interrupted). The supervisor is
          // told first: ffmpeg may fail on the cut input, and that exit would
          // be reported instead of the interruption (see `failureReasons`).
          if (selfInterrupted) {
            // Interruptions only, so no typed error.
            yield* Deferred.failCause(
              taskFailed,
              producerExit.cause as Cause.Cause<never>
            )
          }
          const consumerExit = yield* settle(consumer)
          return yield* done(
            Exit.isFailure(producerExit) ? producerExit.cause.reasons : [],
            producerExit,
            consumerExit
          )
        }
        case "closed": {
          const producerExit = yield* settle(producer)
          yield* Queue.end(queue)
          const waitedConsumer = yield* Effect.exit(
            restore(Fiber.await(consumer))
          )
          return yield* done(
            Exit.isFailure(waitedConsumer) ? waitedConsumer.cause.reasons : [],
            producerExit,
            yield* settle(consumer)
          )
        }
      }
    })
  )

/** Private marker; caller errors can never be instances of it. */
class InputClosed {}

/**
 * Run an output descriptor's chunks, read by `forwardToSink`, into a caller
 * sink. A `Sink` may complete before its upstream ends (even within a chunk),
 * so completion is only accepted after the upstream reached its end marker.
 */
const drainOutput = (
  { fd, sink }: CompiledOutputStream<unknown, unknown>,
  queue: Queue.Dequeue<Uint8Array, PipeError | Cause.Done>,
  succeeded: Deferred.Deferred<void>,
  taskFailed: Deferred.Deferred<never, PipeError | OutputError>
) =>
  Effect.gen(function* () {
    const ended = yield* Ref.make(false)
    const upstream = Stream.fromQueue(queue).pipe(
      Stream.concat(
        Stream.drain(
          Stream.fromEffect(
            Effect.andThen(Deferred.await(succeeded), Ref.set(ended, true))
          )
        )
      )
    )
    if (typeof sink === "function") {
      // The function's stream has no error type, so a failed descriptor fails
      // the run instead, and the supervisor interrupts the function. Racing the
      // function here would drop its cleanup defects, and keep the failure from
      // the supervisor until its finalizers are done.
      const abort = (cause: Cause.Cause<PipeError | OutputError>) =>
        Stream.drain(
          Stream.fromEffect(
            Effect.andThen(Deferred.failCause(taskFailed, cause), Effect.never)
          )
        )
      // A second read, e.g. by a retry, would miss the bytes already taken and
      // could still end cleanly, so it fails the run as well.
      let claimed = false
      const bytes = Stream.suspend(() => {
        if (claimed) {
          return abort(
            Cause.fail(new OutputError({ reason: new StreamReadTwice({ fd }) }))
          )
        }
        claimed = true
        return Stream.catchCause(upstream, abort)
      })
      yield* sink(bytes)
    } else {
      // Told when the sink pulls the failure, before the sink's finalizers.
      yield* Stream.run(
        Stream.tapCause(upstream, (cause) =>
          Deferred.failCause(taskFailed, cause)
        ),
        sink
      )
    }
    if (!(yield* Ref.get(ended))) {
      return yield* new OutputError({ reason: new SinkEndedEarly({ fd }) })
    }
  })

/**
 * Read an output descriptor into a queue, one chunk at a time: the queue
 * behind a caller's reader, or the one a sink reads from.
 *
 * Once the run is abandoned (cancelled, a consumer stopped, or the run
 * failed) chunks are discarded instead of interrupting the reader: a pipe
 * nobody reads stays full, and ffmpeg blocked writing to it does not act on
 * SIGTERM, so termination would wait out `forceKillAfter`. Draining unblocks
 * it.
 */
const forwardOutput = (
  handle: ChildProcessHandle,
  fd: number,
  queue: Queue.Enqueue<Uint8Array, never>,
  draining: Deferred.Deferred<void>
) =>
  handle.getOutputFd(fd).pipe(
    mapStreamErrors(
      (cause) => new PipeError({ fd, direction: "output", cause })
    ),
    // Once draining, nothing is offered anymore: a later chunk reaching the
    // consumer after discarded ones would leave a gap in its output.
    Stream.runForEach((chunk) =>
      Effect.flatMap(Deferred.isDone(draining), (done) =>
        done
          ? Effect.void
          : Effect.raceFirst(
              Queue.offer(queue, chunk),
              Deferred.await(draining)
            )
      )
    )
  )

/**
 * `forwardOutput` for a caller-read output. The queue is ended only once
 * ffmpeg exited with code 0, and the output completes once the reader took
 * everything; a run that fails or is abandoned settles it instead.
 */
const forwardToReader = (
  handle: ChildProcessHandle,
  { fd, queue, ended }: ReadTarget,
  draining: Deferred.Deferred<void>,
  succeeded: Deferred.Deferred<void>
) =>
  forwardOutput(handle, fd, queue, draining).pipe(
    Effect.andThen(Deferred.await(succeeded)),
    Effect.andThen(Queue.end(queue)),
    Effect.andThen(Deferred.await(ended))
  )

/**
 * `forwardOutput` for a sink output, which sees the end of the descriptor or
 * the reader's failure through the queue. Once draining, chunks may have been
 * discarded, so the queue is not ended: the sink must not complete on a cut
 * output, it is interrupted instead.
 *
 * A failure is reported by the sink once it takes it from the queue; failing
 * right away would make the supervisor interrupt a sink still busy with a
 * chunk, which would then not observe it. The forwarder still fails with it
 * after its sink stopped (the same error, reported once), so that it is
 * kept should the sink have stopped before taking it.
 */
const forwardToSink = (
  handle: ChildProcessHandle,
  fd: number,
  queue: Queue.Enqueue<Uint8Array, PipeError | Cause.Done>,
  draining: Deferred.Deferred<void>,
  sink: Fiber.Fiber<unknown, unknown>
) =>
  forwardOutput(handle, fd, queue, draining).pipe(
    Effect.onExit((exit) =>
      Exit.isSuccess(exit)
        ? Effect.flatMap(Deferred.isDone(draining), (done) =>
            done ? Effect.void : Queue.end(queue)
          )
        : Queue.failCause(queue, exit.cause)
    ),
    // Failed from a finalizer, so also when the wait is interrupted: a sink
    // stopped while still busy never took the failure. Finalizers have no
    // typed error channel; the cause is merged into the forwarder's exit.
    Effect.catchCause((cause) =>
      Fiber.await(sink).pipe(
        Effect.ensuring(Effect.failCause(cause) as Effect.Effect<never>)
      )
    )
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
