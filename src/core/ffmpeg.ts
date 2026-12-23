import type * as ByteSize from "effect/ByteSize"
import * as Cause from "effect/Cause"
import type * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import * as PubSub from "effect/PubSub"
import * as Queue from "effect/Queue"
import * as Ref from "effect/Ref"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import {
  CommandError,
  ExitError,
  type FFmpegError,
  OutputError,
  PipeError,
  ReaderStoppedEarly,
  SpawnError,
  StreamOutput
} from "../errors.ts"
import type { Progress, RunResult } from "../types/index.ts"
import type { Command, CompiledCommand } from "./command.ts"
import { makeTarget, type ReadTarget } from "./forward-output.ts"
import type { ReadableOutput } from "./output.ts"
import {
  byteLimit,
  DEFAULT_FORCE_KILL_AFTER,
  DEFAULT_STDERR_TAIL_BYTES,
  durationOption,
  executableName,
  failureReasons,
  orDieInvalid,
  settle,
  validatedConfig
} from "./process.ts"
import { execute, type Settings } from "./supervisor.ts"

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
   * never does. Strings with a leading `-` are rejected. Every element of a
   * tuple and field of a duration object must be non-negative (mixed signs are
   * rejected), with a total of at most `Number.MAX_SAFE_INTEGER` nanoseconds
   * (about 104 days).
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
