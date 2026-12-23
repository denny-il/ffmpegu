# Errors and types

## Errors

Every failure is a tagged error in the Effect error channel, so it can be handled with `Effect.catchTag` and appears in the Effect's type.

| Error              | Raised by          | When                                                                       | Fields                                  |
| ------------------ | ------------------ | -------------------------------------------------------------------------- | --------------------------------------- |
| `CommandError`     | all, and `compile` | The description is invalid; see [reasons](#command-error-reasons). | `reason`                                |
| `SpawnError`       | all                | The binary could not be started (missing, not executable, …).             | `binary`, `cause`                       |
| `ExitError`        | all                | The process exited with a nonzero code or was killed.                     | `binary`, `exitCode`, `stderr`, `cause` |
| `PipeError`        | all                | I/O on a library-owned descriptor failed.                                 | `fd`, `direction`, `cause`              |
| `OutputError`      | FFmpeg runners     | A sink or function completed before EOF, a function read its stream twice, or a reader stopped early.       | `reason` (`SinkEndedEarly`, `ReaderStoppedEarly`, `StreamReadTwice`) |
| `ProbeOutputError` | probes             | FFprobe output exceeded `maxOutputBytes`.                                  | `maxOutputBytes`                        |
| `ProbeDecodeError` | probes             | FFprobe output is not valid probe data or does not match your schema.     | `message`, `cause`                      |

The unions are `FFmpegError = CommandError | SpawnError | ExitError | PipeError | OutputError` and `ProbeError = CommandError | SpawnError | ExitError | PipeError | ProbeOutputError | ProbeDecodeError`.

`ExitError.exitCode` is `null` when the process was terminated by a signal. `binary` tells FFmpeg and FFprobe failures apart in a workflow that runs both.

Errors from your own code keep their identity and type: a failing input stream, sink, function output, or progress callback fails the run with that error, never wrapped in `PipeError`. Interruption stays interruption, and defects stay defects. When one of them fails and another's cleanup dies, the run's cause carries both the typed failure and the defect. If its own cleanup dies, Effect turns the typed error into a defect as well. `Effect.catchTag` recovers neither, since a defect remains; inspect the cause, for example with `Effect.catchCause`.

```ts
import { Effect } from "effect"
import { Command, FFmpeg, Input, Output } from "ffmpegu"

const command = Command.make({
  inputs: [Input.fromFile("input.mp4")],
  outputs: [Output.toFile("output.mp4")]
})

const handled = FFmpeg.run(command).pipe(
  Effect.catchTag("ExitError", (error) =>
    Effect.logError("ffmpeg failed", { exitCode: error.exitCode, stderr: error.stderr })
  ),
  Effect.catchTag("SpawnError", () => Effect.logError("ffmpeg is not installed"))
)
```

Errors are schemas, so they can be sent between processes with `Schema.toCodecJson(ExitError)`. In memory, `cause` is the original value; encoded, it is reduced to JSON: an `Error` keeps its name and message but not its stack, and other values that JSON cannot represent lose detail.

## Command error reasons

`CommandError` and `OutputError` carry a tagged `reason`. Match on `error.reason._tag`, or handle a single reason with `Effect.catchReason` while the others stay in the error channel:

```ts
import { Effect } from "effect"
import { Command, FFmpeg, Input, Output } from "ffmpegu"

const command = Command.make({
  inputs: [Input.fromFile("/dev/stdin")],
  outputs: [Output.toFile("output.mp4")]
})

const handled = FFmpeg.run(command).pipe(
  Effect.catchReason("CommandError", "ReservedPath", (reason) =>
    Effect.logWarning(`Use Input.fromStream instead of ${reason.path}`)
  )
)
```

| Reason             | Fields                | Cause                                                                              |
| ------------------ | --------------------- | ---------------------------------------------------------------------------------- |
| `DuplicateInput`   | `index`, `firstIndex` | The same input object appears twice.                                               |
| `DuplicateOutput`  | `index`, `firstIndex` | The same output object appears twice.                                              |
| `ForeignReference` |                       | A stream reference names an input outside the command; probes have no inputs.     |
| `ReservedPath`     | `path`, `location`    | A path or option value addresses a descriptor owned by ffmpegu.                    |
| `ReservedOption`   | `option`, `location`  | An option managed by ffmpegu is set (`-i`, `-progress`, `-stdin`, probe output).   |
| `InvalidArgument`  |                       | Any other invalid value, including invalid durations and track indices.           |
| `StreamOutput`     | `count`               | An `Output.toStream(...options)` output does not fit how the command runs: `FFmpeg.run` got one, `FFmpeg.stream` got an output that is not the command's only one, or `running.read` got an output read already or not of its command. `count` is the number of such outputs in the command. |
| `SinkEndedEarly`   | `fd`                  | (`OutputError` only) a sink or function completed before EOF.                      |
| `StreamReadTwice`  | `fd`                  | (`OutputError` only) a function read its output's stream more than once, for example by retrying. |
| `ReaderStoppedEarly` | `fd`                | (`OutputError` only) a `running.read` stream was released before its end.          |

Every reason has a `message`, which is also the error's message. `location` is a `CommandLocation`: `{ _tag: "Global" }`, `{ _tag: "Input", index }`, `{ _tag: "Output", index }`, or `{ _tag: "Probe" }`. When a builder throws while rendering, the thrown value becomes the `CommandError`'s `cause`.

## Diagnostics and sensitive data

Paths, URLs, and arguments can contain credentials. ffmpegu never records argv, paths, URLs, or stderr as span attributes, and `ExitError` messages name only the executable's file name rather than its configured path.

Other values can still carry them, and should be treated as sensitive when you log or export them, including through a failed span, which records its error:

- `ExitError.stderr` and `ExitError.message` contain the stderr tail, where FFmpeg often quotes input and output paths and URLs; set `stderrTailBytes: 0` to keep stderr out of both;
- `SpawnError.message` and `binary` contain the configured binary path;
- platform causes on `ExitError` and `SpawnError` can include the full argv, which reaches `Cause.pretty` and exported stack traces;
- `RunResult.args` is the full argv.

## Type parameters

`Command<E, R>`, `Input<E, R>`, and `Output<E, R>` carry:

- `E`: the union of errors of all input streams, output sinks, and function outputs;
- `R`: the union of their requirements.

`FFmpeg.run` and `FFmpeg.stream` add `FFmpegError` and the `FFmpeg` service, plus the error and requirement types of `onProgress`. `FFmpeg.start` returns a `Running<E>` and requires `R`, `FFmpeg`, and a `Scope`. File-only commands have `E = never` and `R = never`.

`Output.toStream(...options)` returns a `ReadableOutput`, an `Output` whose destination is the caller-read pipe, so `running.read` and `FFmpeg.stream` accept only such outputs. Whether a command contains the output it is asked for is checked when it runs, with `CommandError` reason `StreamOutput`.

`Progress`, `RunResult`, and the probe result types are described in [running](running.md#progress) and [FFprobe](ffprobe.md).

## Builder types

The types of the builders live in their namespaces, next to the functions that use them:

| Namespace | Types                                                                                         |
| --------- | --------------------------------------------------------------------------------------------- |
| `Options` | `Options` (a bundle), `Arg`, `ArgValue`, `VideoCodec`, `AudioCodec`, `SubtitleCodec`, `Format`, `BitrateUnit`, `TimeValue`, `HlsOptions`, `DashOptions`, … |
| `Filter`  | `Filter`, `Chain`, `Graph`, `Label`, `Labels`, `Options`, `OptionValue`, and each helper's options such as `ScaleOptions` |
| `Time`    | `TimeObject`, `DurationValue`                                                                  |

```ts
import { Filter, Options } from "ffmpegu"

const encode = (codec: Options.VideoCodec, extra: Options.Options): Options.Options =>
  Options.make(Options.videoCodec(codec), extra)

const resize = (size: Filter.ScaleOptions): Filter.Filter => Filter.scale(size)
```

To build option or filter values of your own, extend the exported `Argument` class: its `getArgs(refs)` returns the rendered tokens, and `refs.get(input)` resolves an input to its index in the command.
