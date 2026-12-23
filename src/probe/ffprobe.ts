import type * as ByteSize from "effect/ByteSize"
import * as Cause from "effect/Cause"
import type * as Config from "effect/Config"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Result from "effect/Result"
import * as ChildProcess from "effect/process/ChildProcess"
import {
  type ChildProcessHandle,
  ChildProcessSpawner
} from "effect/process/ChildProcessSpawner"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import {
  ExitError,
  PipeError,
  ProbeDecodeError,
  type ProbeError,
  ProbeOutputError,
  SpawnError
} from "../errors.ts"
import { ByteTail } from "../core/diagnostics.ts"
import { type Arg, fromArgs, type Options } from "../options/core.ts"
import {
  annotateExitCode,
  awaitExit,
  byteLimit,
  DEFAULT_FORCE_KILL_AFTER,
  DEFAULT_STDERR_TAIL_BYTES,
  drainToTail,
  durationOption,
  executableName,
  mapEffectErrors,
  mapStreamErrors,
  orDieInvalid,
  validatedConfig
} from "../core/process.ts"
import { probeArgs } from "./command.ts"
import { ProbeResult, ProjectedProbeResult } from "./schema.ts"

export interface FFprobeConfig {
  /** Name or path. Defaults to `"ffprobe"`. */
  readonly binary?: string | undefined
  /**
   * Time between SIGTERM and SIGKILL, 5 seconds by default. `0` escalates at
   * once, `"Infinity"` never. Must not be negative; the parts of a tuple or
   * object may total about 104 days.
   */
  readonly forceKillAfter?: Duration.Input | undefined
  /** Largest accepted JSON output. Defaults to 16 MiB. */
  readonly maxOutputBytes?: ByteSize.Input | undefined
  /** How much stderr to keep for errors. Defaults to 64 KiB. */
  readonly stderrTailBytes?: ByteSize.Input | undefined
}

export interface FFprobeService {
  readonly probe: (input: string) => Effect.Effect<ProbeResult, ProbeError>
  /** `options` replace the default format and stream selection. */
  readonly probeWith: (
    input: string,
    options: Options
  ) => Effect.Effect<ProjectedProbeResult, ProbeError>
  /**
   * The parsed JSON, undecoded. `FFprobe.probeWith` decodes it with the
   * caller's schema, so that a custom implementation cannot return a mistyped
   * value.
   */
  readonly probeJson: (
    input: string,
    options: Options
  ) => Effect.Effect<unknown, ProbeError>
}

export class FFprobe extends Context.Service<FFprobe, FFprobeService>()(
  "ffmpegu/FFprobe"
) {
  /** Invalid options are defects. */
  static layer = (
    options: FFprobeConfig = {}
  ): Layer.Layer<FFprobe, never, ChildProcessSpawner> =>
    Layer.effect(
      FFprobe,
      Effect.flatMap(orDieInvalid(toSettings(options)), make)
    )

  /**
   * Like {@link FFprobe.layer}, from `Config`: one for all options or one per
   * option. Invalid values fail with `ConfigError`.
   */
  static layerConfig = (
    options: Config.Wrap<FFprobeConfig>
  ): Layer.Layer<FFprobe, Config.ConfigError, ChildProcessSpawner> =>
    Layer.effect(
      FFprobe,
      Effect.flatMap(validatedConfig(options, toSettings), make)
    )

  /** Unary, so that it can be passed to `Effect.forEach`. */
  static probe = (
    input: string
  ): Effect.Effect<ProbeResult, ProbeError, FFprobe> =>
    FFprobe.use((ffprobe) => ffprobe.probe(input))

  /** `options` replace the default format and stream selection. */
  static probeWith: {
    <S extends Schema.Top>(
      input: string,
      options: Arg,
      schema: S
    ): Effect.Effect<S["Type"], ProbeError, FFprobe | S["DecodingServices"]>
    // Kept last: `Parameters` and `ReturnType` read the final overload.
    (
      input: string,
      options: Arg
    ): Effect.Effect<ProjectedProbeResult, ProbeError, FFprobe>
  } = (
    input: string,
    options: Arg,
    schema?: Schema.Top
  ): Effect.Effect<any, ProbeError, any> => {
    // Built now, so that later changes to `options` cannot alter the probe.
    const bundle = fromArgs([options])!
    return schema === undefined
      ? FFprobe.use((ffprobe) => ffprobe.probeWith(input, bundle))
      : FFprobe.use((ffprobe) => ffprobe.probeJson(input, bundle)).pipe(
          Effect.flatMap(decodeOutput(schema)),
          // Covers the decoding, which the service's span does not.
          Effect.withSpan("ffmpegu/probeWith")
        )
  }
}

const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024

const decodeOutput = <S extends Schema.Top>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(schema)
  return (output: unknown) =>
    decode(output).pipe(
      mapEffectErrors(
        (cause) =>
          new ProbeDecodeError({
            message: `Invalid ffprobe output: ${cause.message}`,
            cause
          })
      )
    )
}

const parseJson = decodeOutput(Schema.fromJsonString(Schema.Unknown))
const decode = decodeOutput(ProbeResult)
const decodeProjected = decodeOutput(ProjectedProbeResult)

interface Settings {
  readonly binary: string
  readonly forceKillAfter: Duration.Duration
  readonly maxOutputBytes: number
  readonly stderrTailBytes: number
}

const toSettings = Effect.fnUntraced(function* (options: FFprobeConfig) {
  return {
    binary: options.binary ?? "ffprobe",
    forceKillAfter: yield* durationOption(
      "forceKillAfter",
      options.forceKillAfter,
      DEFAULT_FORCE_KILL_AFTER
    ),
    maxOutputBytes: yield* byteLimit(
      "maxOutputBytes",
      options.maxOutputBytes,
      DEFAULT_MAX_OUTPUT_BYTES
    ),
    stderrTailBytes: yield* byteLimit(
      "stderrTailBytes",
      options.stderrTailBytes,
      DEFAULT_STDERR_TAIL_BYTES
    )
  } satisfies Settings
})

const make = Effect.fnUntraced(function* ({
  binary,
  forceKillAfter,
  maxOutputBytes,
  stderrTailBytes
}: Settings) {
  const spawner = yield* ChildProcessSpawner

  const execute = Effect.fn("ffmpegu/FFprobe.probe")(function* <A, R>(
    input: string,
    decodeOutput: (output: unknown) => Effect.Effect<A, ProbeDecodeError, R>,
    options?: Options
  ) {
    // The input can carry credentials, so it is not recorded.
    yield* Effect.annotateCurrentSpan(
      "process.executable.name",
      executableName(binary)
    )
    const compiled = probeArgs(input, options)
    if (Result.isFailure(compiled)) return yield* Effect.fail(compiled.failure)
    const args = compiled.success
    const { exit, stderr, stdout } = yield* Effect.scoped(
      Effect.gen(function* () {
        // Registered before spawning, so that it runs after the process was
        // terminated.
        let spawned: ChildProcessHandle | undefined
        yield* Effect.addFinalizer(() =>
          spawned === undefined ? Effect.void : annotateExitCode(spawned)
        )
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(binary, args, {
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
              forceKillAfter
            })
          )
          .pipe(mapEffectErrors((cause) => new SpawnError({ binary, cause })))
        spawned = handle

        const stdout = new ByteTail(maxOutputBytes)
        const stderr = new ByteTail(stderrTailBytes)
        // An oversized output or broken pipe closes the scope, which terminates
        // the process.
        const [exit] = yield* Effect.all(
          [
            // Recorded right away, as draining may still fail after the exit.
            Effect.tap(awaitExit(handle), ({ exitCode }) =>
              exitCode === null
                ? Effect.void
                : Effect.annotateCurrentSpan("process.exit.code", exitCode)
            ),
            handle.stdout.pipe(
              mapStreamErrors(
                (cause) => new PipeError({ fd: 1, direction: "output", cause })
              ),
              Stream.runForEach((chunk) =>
                stdout.size + chunk.length > maxOutputBytes
                  ? Effect.fail(new ProbeOutputError({ maxOutputBytes }))
                  : Effect.sync(() => stdout.push(chunk))
              )
            ),
            drainToTail(handle.stderr, 2, stderr)
          ],
          { concurrency: "unbounded" }
        )
        return { exit, stderr, stdout }
      })
    )

    if (exit.exitCode !== 0) {
      const exitError = new ExitError({
        binary,
        exitCode: exit.exitCode,
        stderr: stderr.text(),
        cause: exit.cause
      })
      return yield* Effect.failCause(
        Cause.fromReasons([Cause.makeFailReason(exitError), ...exit.reasons])
      )
    }

    const output = yield* parseJson(new TextDecoder().decode(stdout.bytes()))
    return yield* decodeOutput(output)
  })

  return FFprobe.of({
    probe: (input) => execute(input, decode),
    probeWith: (input, options) => execute(input, decodeProjected, options),
    probeJson: (input, options) => execute(input, Effect.succeed, options)
  })
})
