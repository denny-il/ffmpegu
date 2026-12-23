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
   * Called serially. Updates arriving during a call are coalesced to the
   * latest, so a slow callback never stalls media. Its failure fails the run.
   */
  readonly onProgress?:
    | ((progress: Progress) => Effect.Effect<unknown, PE, PR>)
    | undefined
}

export interface StartOptions {
  /**
   * Defaults to `true`. With `false`, `running.progress` is empty and ffmpeg
   * prints its statistics to stderr.
   */
  readonly progress?: boolean | undefined
}

/**
 * A running ffmpeg process. Closing the scope `start` ran in terminates it.
 *
 * Read every caller-read output, all concurrently: ffmpeg stalls once the pipe
 * of an unread output is full.
 *
 * A failure delivered by neither `result` nor a `read` stream becomes a defect
 * when the scope closes, unless a reader stopping early caused it.
 */
export interface Running<E> {
  /**
   * The latest update only, also for a reader that starts late. Never fails,
   * and ends with the run.
   */
  readonly progress: Stream.Stream<Progress>
  /**
   * The bytes of one `Output.toStream(...options)` output, readable once. A
   * reader that stops pulling pauses ffmpeg; one that stops early fails the run
   * with `ReaderStoppedEarly`. Ends only if the whole run succeeded, and fails
   * like `result` otherwise.
   */
  readonly read: (
    output: ReadableOutput
  ) => Stream.Stream<Uint8Array, FFmpegError | E>
  /**
   * Succeeds once ffmpeg exited with code 0 and every output was consumed. Can
   * be awaited several times.
   */
  readonly result: Effect.Effect<
    RunResult,
    ExitError | PipeError | OutputError | E
  >
}

export interface FFmpegConfig {
  /** Name or path. Defaults to `"ffmpeg"`. */
  readonly binary?: string | undefined
  /**
   * Time between SIGTERM and SIGKILL, 5 seconds by default. `0` escalates at
   * once, `"Infinity"` never. Must not be negative; the parts of a tuple or
   * object may total about 104 days.
   */
  readonly forceKillAfter?: Duration.Input | undefined
  /** How much stderr to keep for results and errors. Defaults to 64 KiB. */
  readonly stderrTailBytes?: ByteSize.Input | undefined
}

export interface FFmpegService {
  /** Returns once ffmpeg has been spawned; see {@link Running}. */
  readonly start: <E, R>(
    command: Command<E, R>,
    options?: StartOptions
  ) => Effect.Effect<Running<E>, CommandError | SpawnError, R | Scope.Scope>
  /**
   * Fails with `CommandError` if the command has an output for the caller to
   * read.
   */
  readonly run: <E, R, PE = never, PR = never>(
    command: Command<E, R>,
    options?: RunOptions<PE, PR>
  ) => Effect.Effect<RunResult, FFmpegError | E | PE, R | PR>
  /**
   * Emits the bytes of `output`, the command's only caller-read output. ffmpeg
   * starts when the stream is pulled, again for every consumption; ending
   * consumption early terminates it.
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
  /** Invalid options are defects. */
  static layer = (
    options: FFmpegConfig = {}
  ): Layer.Layer<FFmpeg, never, ChildProcessSpawner> =>
    Layer.effect(
      FFmpeg,
      Effect.flatMap(orDieInvalid(toSettings(options)), make)
    )

  /**
   * Like {@link FFmpeg.layer}, from `Config`: one for all options or one per
   * option. Invalid values fail with `ConfigError`.
   */
  static layerConfig = (
    options: Config.Wrap<FFmpegConfig>
  ): Layer.Layer<FFmpeg, Config.ConfigError, ChildProcessSpawner> =>
    Layer.effect(
      FFmpeg,
      Effect.flatMap(validatedConfig(options, toSettings), make)
    )

  static start = <E, R>(
    command: Command<E, R>,
    options?: StartOptions
  ): Effect.Effect<
    Running<E>,
    CommandError | SpawnError,
    FFmpeg | R | Scope.Scope
  > => FFmpeg.use((ffmpeg) => ffmpeg.start(command, options))

  static run = <E, R, PE = never, PR = never>(
    command: Command<E, R>,
    options?: RunOptions<PE, PR>
  ): Effect.Effect<RunResult, FFmpegError | E | PE, FFmpeg | R | PR> =>
    FFmpeg.use((ffmpeg) => ffmpeg.run(command, options))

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
 * If `owner` closes before the outcome was observed, the run is interrupted and
 * `report` decides how its failure surfaces. Uninterruptible between fork and
 * finalizer, so that no run escapes it.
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
          // Finalizers have no typed error channel.
          if (reasons.length > 0) {
            yield* report(reasons) as Effect.Effect<void>
          }
        })
      )
      return fiber
    })
  )

/** Closing `owner` makes the caller's scope let go of a finished run. */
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

/** The run only succeeds once every reader has signalled `ended`. */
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
 * Both kinds carry `latest`: a slow reader's buffer may have slid past the last
 * update.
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

  // The run's own scope is closed if `start` returns no handle, as nobody could
  // stop the run otherwise.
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
      // The reader's owner stopped the run, so there is nothing to report.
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

    // The run ended without spawning, so `start` fails instead.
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
          // An interruption while waiting for the outcome is not the end of the
          // stream.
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
        const target = yield* makeTarget(read.fd)
        const observed = yield* Ref.make(false)
        // Failures and cleanup defects of a run its consumer stopped have no
        // other observer, so they fail the stream.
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

  // Checked against `unknown` errors and requirements; `execute` passes the
  // caller's own through.
  return FFmpeg.of({
    start: start as FFmpegService["start"],
    run: run as FFmpegService["run"],
    stream: stream as FFmpegService["stream"]
  })
})

/**
 * Paths, URLs, argv and stderr can carry credentials and are never recorded.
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
