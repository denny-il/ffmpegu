# Running FFmpeg

| Function                                   | Returns                                                                     |
| ------------------------------------------ | --------------------------------------------------------------------------- |
| `FFmpeg.run(command, options?)`            | `Effect<RunResult, FFmpegError \| E, FFmpeg \| R>`                          |
| `FFmpeg.stream(command, output, options?)` | `Stream<Uint8Array, FFmpegError \| E, FFmpeg \| R>`                         |
| `FFmpeg.start(command, options?)`          | `Effect<Running<E>, CommandError \| SpawnError, FFmpeg \| R \| Scope>`       |

`command` is a `Command<E, R>`. All three are also available on the `FFmpeg` service itself (`yield* FFmpeg` then `ffmpeg.run(...)`). A progress callback adds its own error and requirement types.

Which one to use:

- **`FFmpeg.run`** when every output is a file, a sink, or a [function](inputs-outputs.md#function-outputs): the consumers are effects, which the library runs alongside FFmpeg.
- **`FFmpeg.stream`** for one output handed to something that pulls it, such as an HTTP response body or a chain of stream operators.
- **`FFmpeg.start`** to hold several outputs as `Stream` values, or to read progress as a stream.

## Run

`FFmpeg.run` starts a fresh process each time it is executed and succeeds once FFmpeg exits with code 0 and every sink and function has finished. Input feeders, output consumers, stderr, and progress readers are supervised together: if any fails, the others stop and the process is terminated.

`RunResult` contains:

- `args`: the full argv that was executed, including runner-owned flags;
- `stderr`: the last `stderrTailBytes` of FFmpeg's stderr (64 KiB by default).

A nonzero exit fails with `ExitError`, which carries the exit code and the same stderr tail. See [errors](errors.md). A command with an `Output.toStream(...options)` output, whose bytes nothing would read, fails before spawning with `CommandError` reason `StreamOutput`.

## Streaming one output

`FFmpeg.stream(command, output)` runs the command and emits the bytes of `output`, an `Output.toStream(...options)` output of the command. Its other outputs can be files, sinks, or functions.

```ts
import { Stream } from "effect"
import { Command, FFmpeg, Input, Output } from "ffmpegu"

// Decode any input to 16 kHz mono PCM for speech recognition.
const pcm = Output.toStream({ f: "s16le", ac: 1, ar: 16000 })
const samples = FFmpeg.stream(
  Command.make({ inputs: [Input.fromFile("speech.webm")], outputs: [pcm] }),
  pcm
)

const bytes = samples.pipe(Stream.runFold(() => 0, (total, chunk) => total + chunk.length))
```

- FFmpeg starts when the stream is first pulled, and again for every consumption.
- The consumer sets the pace. A consumer that stops pulling fills the pipe, which blocks FFmpeg and, through it, the input feeders.
- The stream ends after the output reached EOF and FFmpeg exited successfully. Failures surface after the chunks already emitted, as `FFmpeg.run` would report them.
- Ending consumption early (`Stream.take`, interruption, closing the scope) terminates FFmpeg and releases the inputs. Stopping is not an error in itself; a failure of the run or of its cleanup still surfaces.
- Before spawning, the stream fails with `CommandError` reason `StreamOutput` if `output` is not an `Output.toStream(...options)` output of the command, or if the command has other such outputs. Read several with `FFmpeg.start`.

## Several outputs

`FFmpeg.start` starts a command and returns a `Running` handle once FFmpeg has been spawned. Inputs, outputs, and progress are supervised in the background until the run ends or the scope closes.

```ts
import { Effect, type Stream } from "effect"
import { Command, FFmpeg, type FFmpegError, Input, Output } from "ffmpegu"

declare const upload: (
  name: string,
  bytes: Stream.Stream<Uint8Array, FFmpegError>
) => Effect.Effect<void>

const ogg = Output.toStream({ f: "ogg" })
const mp3 = Output.toStream({ f: "mp3" })
const command = Command.make({
  inputs: [Input.fromFile("talk.wav")],
  outputs: [ogg, mp3, Output.toFile("copy.mp4")]
})

const program = Effect.scoped(
  Effect.gen(function* () {
    const running = yield* FFmpeg.start(command)
    const [, , result] = yield* Effect.all(
      [upload("a.ogg", running.read(ogg)), upload("a.mp3", running.read(mp3)), running.result],
      { concurrency: "unbounded" }
    )
    return result
  })
)
```

| Member                 | Type                                                     |                                                        |
| ---------------------- | -------------------------------------------------------- | ------------------------------------------------------ |
| `running.read(output)` | `Stream<Uint8Array, FFmpegError \| E>`                   | The bytes of one `Output.toStream(...options)` output   |
| `running.progress`     | `Stream<Progress>`                                       | [Progress](#progress) updates                           |
| `running.result`       | `Effect<RunResult, ExitError \| PipeError \| OutputError \| E>` | The outcome of the run                    |

- **`read`** emits one chunk at a time: a reader that stops pulling pauses FFmpeg. It ends only after FFmpeg exited with code 0 and the whole run succeeded; otherwise it fails, after the chunks already emitted, with the same cause as `result`. Each output can be read once per run; a second read, or an output that is not one of the command's, fails that stream with `CommandError` reason `StreamOutput`.
- **`result`** succeeds once FFmpeg exited with code 0 and every sink, function, and reader finished, and fails with the run's failure otherwise. It can be awaited several times.
- **`progress`** never fails and ends when the run ends, whatever its outcome. Reading it is optional; see [progress](#progress).
- The output value is the key: `read(ogg)` reads the output created as `ogg`. Its bytes belong to a run, so the same command can be started again, and read again, in another scope.

### Rules of the handle

- **Read every output, all at once.** FFmpeg writes its outputs in step, so an output nobody reads stalls the whole process once its pipe is full, and so does reading the outputs one after the other. Read them concurrently, as above. This cannot be detected; Effect's own `ChildProcessHandle` has the same property for `stdout` and `stderr`.
- **A reader stopping early stops the run.** A reader released before its stream ended (by `Stream.take`, a failure of its consumer, or interruption) fails the run with `OutputError` reason `ReaderStoppedEarly` and terminates FFmpeg. Use `FFmpeg.stream` when stopping early is the normal way to finish.
- **Await the outcome.** `result`, or the end of a `read` stream, is where the run's failure is reported. A failure that neither delivered by the time the scope closes is raised as a defect then, since the scope may belong to code whose error type does not mention it. A run stopped by a reader stopping early, a success nobody awaited, and a run interrupted by the scope closing report nothing. In a scope that outlives many runs, await each one's outcome: the scope then lets go of a finished run at once instead of when it closes.
- **The handle lives in its scope.** Closing the scope while the run is going terminates FFmpeg and releases the inputs, and so does interrupting `FFmpeg.start` before it returned the handle. A handle or a `read` stream used after its scope closed (returned from `Effect.scoped`, for instance) sees the run interrupted. To return a stream that owns its run, use `FFmpeg.stream`.
- **Outcomes are not atomic across consumers.** One consumer can finish, and commit its upload, before another fails the run.

`FFmpeg.start(command, { progress: false })` skips the progress pipe (`-progress pipe:3 -nostats`): FFmpeg then prints its statistics to stderr as usual, and `running.progress` is empty.

## Progress

```ts
import { Duration, Effect } from "effect"
import { Command, FFmpeg, Input, Options, Output } from "ffmpegu"

const command = Command.make({
  global: Options.overwrite(),
  inputs: [Input.fromFile("input.mp4")],
  outputs: [Output.toFile("output.mp4", Options.videoCodec("libx264"))]
})

const execution = FFmpeg.run(command, {
  onProgress: (progress) =>
    Effect.logInfo("Encoding", {
      position: progress.outTime && Duration.format(progress.outTime),
      speed: progress.speed,
      done: progress.progress === "end"
    })
})
```

`onProgress`, accepted by `FFmpeg.run` and `FFmpeg.stream`, returns an `Effect`. It runs serially, decoupled from FFmpeg by a buffer that keeps only the latest update, so a slow callback never stalls encoding; updates that arrive while it is busy are coalesced. On success the final pending update is delivered and awaited. A failing callback fails the run; a callback that never completes keeps the run pending.

With `FFmpeg.start`, progress is the `running.progress` stream instead. A reader sees the latest update only (updates arriving while it is busy are coalesced), one that starts late starts with the latest update, and reading never slows FFmpeg. The stream ends when the run ends, also when it failed; after a failed exit, updates FFmpeg wrote but the library had not read yet are dropped.

Each `Progress` update contains:

| Field        | Type                    | From FFmpeg key           |
| ------------ | ----------------------- | ------------------------- |
| `progress`   | `"continue" \| "end"`   | `progress`                |
| `frame`      | `number`                | `frame`                   |
| `fps`        | `number`                | `fps`                     |
| `bitrate`    | `string`, e.g. `"1234.5kbits/s"` | `bitrate`        |
| `totalSize`  | `number` (bytes)        | `total_size`              |
| `outTime`    | `Duration`              | `out_time_us`             |
| `dupFrames`  | `number`                | `dup_frames`              |
| `dropFrames` | `number`                | `drop_frames`             |
| `speed`      | `number`, `1.5` for `1.5x` | `speed`                |
| `raw`        | `Record<string, string>` | every retained key, unparsed |

Typed fields are `undefined` when FFmpeg reports `N/A` or a non-finite value. `raw` keeps the block's keys as strings, including ones without a typed field such as per-stream quality. To bound memory, lines longer than 4 KiB are dropped and at most 256 distinct keys besides `progress` are kept per block, so a command with very many output streams can lose later keys, including `out_time_us`. The library reports only what FFmpeg printed: it never fabricates a final `"end"` update for a killed process.

To compute a percentage, [probe](ffprobe.md) the input's duration first and compare it with `outTime`; see the [recipe](recipes.md#report-progress-as-a-percentage).

## Cancellation and timeouts

Cancellation is ordinary Effect interruption:

```ts
import { Effect, Fiber } from "effect"
import { Command, FFmpeg, Input, Output } from "ffmpegu"

const command = Command.make({
  inputs: [Input.fromFile("input.mp4")],
  outputs: [Output.toFile("output.mkv")]
})

const withDeadline = FFmpeg.run(command).pipe(Effect.timeout("10 minutes"))

const cancellable = Effect.gen(function* () {
  const fiber = yield* Effect.forkChild(FFmpeg.run(command))
  // ... later
  yield* Fiber.interrupt(fiber)
})
```

Use `Effect.forkScoped` to tie a run to a surrounding scope; a run started with `FFmpeg.start` belongs to its scope already. Interruption closes the run's scope: sinks, functions, and the progress callback stop, inputs close, and FFmpeg receives SIGTERM, escalating to SIGKILL after [`forceKillAfter`](configuration.md#layer-options) (5 seconds by default). Piped outputs keep being drained during termination, so FFmpeg blocked on a full pipe can still act on SIGTERM.

Cleanup waits for your own stream, sink, function, and callback finalizers. `forceKillAfter` bounds process termination, not application finalizers, so a finalizer that never completes can keep cancellation from completing.

## Concurrency

The library has no queue or concurrency setting of its own; use Effect's:

```ts
import { Effect } from "effect"
import { Command, FFmpeg, Input, Options, Output } from "ffmpegu"

const thumbnails = (paths: ReadonlyArray<string>) =>
  Effect.forEach(
    paths,
    (path) =>
      FFmpeg.run(
        Command.make({
          global: Options.overwrite(),
          inputs: [Input.fromFile(path, Options.startTime(1))],
          outputs: [Output.toFile(`${path}.jpg`, { "frames:v": 1 })]
        })
      ),
    { concurrency: 4 }
  )
```

## Tracing

`FFmpeg.run`, `FFmpeg.stream`, and `FFmpeg.start` run inside the spans `ffmpegu/FFmpeg.run`, `ffmpegu/FFmpeg.stream`, and `ffmpegu/FFmpeg.start` (which covers the run, not the call to `start`); every FFprobe process runs inside `ffmpegu/FFprobe.probe`. `FFprobe.probeWith` with a schema adds an enclosing `ffmpegu/probeWith` span that also covers decoding. Span attributes are limited to values that cannot carry credentials; argv, paths, URLs, and stderr are never recorded.

| Attribute                 | Spans  | Value                                                    |
| ------------------------- | ------ | -------------------------------------------------------- |
| `process.executable.name` | all    | File name of the binary, without its directory           |
| `process.exit.code`       | all    | Exit code, once the process reported one                 |
| `ffmpegu.inputs`          | FFmpeg | Number of inputs                                         |
| `ffmpegu.outputs`         | FFmpeg | Number of outputs                                        |
| `ffmpegu.input_streams`   | FFmpeg | Inputs fed from an Effect `Stream`                       |
| `ffmpegu.output_streams`  | FFmpeg | Outputs written to a sink or function, or read by the caller |
| `ffmpegu.progress`        | FFmpeg | Whether progress is reported (a callback, or `start` with progress on) |

The exit code is also recorded when cleanup terminates the process, for example after interruption. It is absent when the process was killed by a signal or had not reported an exit code by the time cleanup finished.

Error values are a different matter: a failed span's message for an `ExitError` includes the stderr tail, and platform error causes can include the executable path and arguments. See [diagnostics and sensitive data](errors.md#diagnostics-and-sensitive-data).
