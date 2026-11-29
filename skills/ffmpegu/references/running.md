# Running, services, and testing

## Execution

```ts
FFmpeg.run(command: Command<E, R>, options?: { onProgress?: (p: Progress) => Effect<unknown, PE, PR> })
  : Effect<RunResult, FFmpegError | E | PE, FFmpeg | R | PR>
FFmpeg.stream(command: Command<E, R>, output: ReadableOutput, options?: { onProgress?: ... })
  : Stream<Uint8Array, FFmpegError | E | PE, FFmpeg | R | PR>
FFmpeg.start(command: Command<E, R>, options?: { progress?: boolean })  // progress defaults to true
  : Effect<Running<E>, CommandError | SpawnError, FFmpeg | R | Scope>

interface Running<E> {
  readonly read: (output: ReadableOutput) => Stream<Uint8Array, FFmpegError | E>
  readonly progress: Stream<Progress>
  readonly result: Effect<RunResult, ExitError | PipeError | OutputError | E>
}

interface RunResult {
  readonly args: ReadonlyArray<string>  // full argv, including -nostdin and progress flags
  readonly stderr: string               // last stderrTailBytes of stderr
}
```

All three are also methods of the `FFmpeg` service (`const ffmpeg = yield* FFmpeg; ffmpeg.run(command)`).

| Use | When |
| --- | --- |
| `FFmpeg.run` | Every output is a file, sink, or function: the consumers are effects |
| `FFmpeg.stream` | One output handed to something that pulls it (an HTTP body, stream operators) |
| `FFmpeg.start` | Several outputs as `Stream` values, or progress as a stream |

- `FFmpeg.run` succeeds once FFmpeg exits with code 0 and every sink and function has finished. Feeders, consumers, stderr, and progress are supervised together, so any failure stops the rest and terminates the process. A command with a caller-read `Output.toStream(...options)` output fails with `CommandError` (`StreamOutput`) before spawning.
- `FFmpeg.stream(command, output)` emits the bytes of `output`, which must be the command's only caller-read output (`CommandError` `StreamOutput` before spawning otherwise). It starts FFmpeg on the first pull and again on every consumption. The consumer sets the pace, and a stalled consumer blocks FFmpeg. Ending early (`Stream.take`, interruption) terminates FFmpeg without an error. Failures surface after the chunks already emitted.

```ts
// Decode any input to 16 kHz mono PCM.
const pcm = Output.toStream({ f: "s16le", ac: 1, ar: 16000 })
const samples = FFmpeg.stream(
  Command.make({ inputs: [Input.fromFile("speech.webm")], outputs: [pcm] }),
  pcm
) // Stream<Uint8Array, FFmpegError, FFmpeg>

// Stream in and stream out keep the source's error and requirement types.
const toOpus = <E, R>(upload: Stream.Stream<Uint8Array, E, R>) => {
  const opus = Output.toStream({ vn: true, "c:a": "libopus", f: "ogg" })
  return FFmpeg.stream(
    Command.make({ inputs: [Input.fromStream(upload)], outputs: [opus] }),
    opus
  ) // Stream<Uint8Array, FFmpegError | E, FFmpeg | R>
}
```

## Several outputs

With effects as consumers, use function outputs and `FFmpeg.run`:

```ts
declare const upload: (name: string, bytes: Stream.Stream<Uint8Array, FFmpegError>) => Effect.Effect<void>

const published = FFmpeg.run(
  Command.make({
    inputs: [Input.fromFile("talk.wav")],
    outputs: [
      Output.toStream((bytes) => upload("talk.ogg", bytes), { f: "ogg" }),
      Output.toStream((bytes) => upload("talk.mp3", bytes), { f: "mp3" })
    ]
  })
)
```

To hold the outputs as streams, start the command and read every output, concurrently, next to `result`:

```ts
const ogg = Output.toStream({ f: "ogg" })
const mp3 = Output.toStream({ f: "mp3" })
const command = Command.make({
  inputs: [Input.fromFile("talk.wav")],
  outputs: [ogg, mp3, Output.toFile("copy.mp4")]
})

const result = Effect.scoped(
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

- `start` returns once FFmpeg is spawned; the run is supervised in the background until it ends or the scope closes. Closing the scope while it runs terminates FFmpeg and releases the inputs. A handle or `read` stream used outside that scope sees the run interrupted.
- `read(output)` has one chunk in flight, so a reader that stops pulling pauses FFmpeg. It ends after FFmpeg exited with code 0 and the whole run succeeded; otherwise it fails with the same cause as `result`, after the chunks already emitted. Each output can be read once per run; a second read or an output of another command fails that stream with `CommandError` (`StreamOutput`).
- Read every caller-read output, all at the same time. An unread output stalls FFmpeg once its pipe is full, and so does reading them one after the other. This cannot be detected.
- A reader released before its end (`Stream.take`, a failing consumer, interruption) fails the run with `OutputError` (`ReaderStoppedEarly`) and terminates FFmpeg. That failure is never a defect.
- `result` succeeds once FFmpeg exited with code 0 and every sink, function, and reader finished. It can be awaited several times. A failure that neither `result` nor a `read` stream delivered becomes a defect when the scope closes. A run that only failed because a reader stopped early, a success nobody awaited, and a run interrupted by the scope report nothing.
- Consumers commit independently: one can finish before another fails the run. A function output may never be called if the run fails first.

## Progress

```ts
interface Progress {
  readonly progress: "continue" | "end"
  readonly frame?: number
  readonly fps?: number
  readonly bitrate?: string          // "1234.5kbits/s"
  readonly totalSize?: number        // bytes
  readonly outTime?: Duration        // from out_time_us
  readonly dupFrames?: number
  readonly dropFrames?: number
  readonly speed?: number            // 1.5 for "1.5x"
  readonly raw: Readonly<Record<string, string>>  // keys as strings; lines over 4 KiB dropped, max 256 keys besides progress
}
```

- `onProgress` (`run`, `stream`) returns an `Effect` and runs serially. Updates that arrive while it is busy are coalesced to the latest, so a slow callback never stalls encoding.
- On success the final update is delivered and awaited. A failing callback fails the run.
- `running.progress` (`start`) never fails and ends with the run, whatever its outcome. A reader sees the latest update only, one starting late starts with the latest, and reading never slows FFmpeg. `FFmpeg.start(command, { progress: false })` sets up no progress pipe and leaves it empty.
- Fields are `undefined` for `N/A`. A final `"end"` is never fabricated for a killed process.
- For a percentage, probe `format.duration` first and guard both values, since `p.outTime` can be `undefined` and the duration missing or zero. See the progress recipe in [recipes.md](recipes.md#progress-percentage).

## Cancellation, deadlines, and concurrency

- Cancel with Effect: `Effect.timeout("10 minutes")`, `Fiber.interrupt`, or scope closure (`Effect.forkScoped`). There is no `AbortSignal`.
- Interruption terminates FFmpeg or FFprobe with SIGTERM, then SIGKILL after `forceKillAfter`. Outputs keep being drained during termination.
- Cleanup waits for your stream, sink, function, and callback finalizers; `forceKillAfter` bounds only the process.
- `-t` limits media duration, not wall time. FFmpeg can wait on a stalled input forever without `Effect.timeout`.
- Limit concurrency with `Effect.forEach(items, task, { concurrency: n })`. The library has no queue.
- Never retry automatically. Outputs are not atomic, and failed runs can leave partial files.

## Layers

```ts
FFmpeg.layer({ binary?, forceKillAfter?, stderrTailBytes? }): Layer<FFmpeg, never, ChildProcessSpawner>
FFprobe.layer({ binary?, forceKillAfter?, stderrTailBytes?, maxOutputBytes? }): Layer<FFprobe, never, ChildProcessSpawner>
FFmpeg.layerConfig({ binary: Config.String("FFMPEG_PATH"), ... }): Layer<FFmpeg, ConfigError, ChildProcessSpawner>
FFprobe.layerConfig({ ... })
```

| Option | Default | Notes |
| --- | --- | --- |
| `binary` | `"ffmpeg"` / `"ffprobe"` | Name on `PATH`, or an absolute path |
| `forceKillAfter` | `"5 seconds"` | `Duration.Input`; `0` kills immediately, `"Infinity"` never escalates |
| `stderrTailBytes` | `"64 KiB"` | Byte count or size string; `0` keeps stderr out of error messages |
| `maxOutputBytes` | `"16 MiB"` | FFprobe only; exceeding it fails with `ProbeOutputError` |

`ChildProcessSpawner` comes from the platform layer: `NodeServices.layer` (`@effect/platform-node`) or `BunServices.layer` (`@effect/platform-bun`). Provide both services once at the edge:

```ts
const MediaLive = Layer.mergeAll(FFmpeg.layer(), FFprobe.layer()).pipe(
  Layer.provideMerge(NodeServices.layer) // provideMerge keeps FileSystem etc. available
)
program.pipe(Effect.provide(MediaLive), NodeRuntime.runMain)
```

`layerConfig` takes a `Config` per option or one `Config` of all options. Invalid values fail with `ConfigError`, while invalid options passed to `layer` are defects.

## Tracing

The spans are `ffmpegu/FFmpeg.run`, `ffmpegu/FFmpeg.stream`, `ffmpegu/FFmpeg.start` (around the run, not the call), and `ffmpegu/FFprobe.probe`, plus `ffmpegu/probeWith` around probes with a schema. Their attributes are `process.executable.name`, `process.exit.code`, `ffmpegu.inputs`, `ffmpegu.outputs`, `ffmpegu.input_streams`, `ffmpegu.output_streams`, and `ffmpegu.progress`. Attributes never carry argv, paths, URLs, or stderr. A failed span does record its error, though: `ExitError` messages include the stderr tail (which can quote paths), and platform causes can include argv. Set `stderrTailBytes: 0` to keep stderr out of messages, and don't add argv or paths to your own spans and logs.

## Testing

- **Command shape:** assert `Result.getOrThrow(command.toArgs())` with no FFmpeg needed.
- **Code using the services:** use `Layer.mock`, with the members your code calls (`run`, `stream`, `start`). Members left out die when called.

```ts
const FFmpegTest = Layer.mock(FFmpeg, { run: () => Effect.succeed({ args: [], stderr: "" }) })
const FFprobeTest = Layer.mock(FFprobe, {
  probe: () => Effect.succeed({ streams: [{ index: 0, codec_type: "audio" }] }),
  // FFprobe.probeWith(input, options, schema) calls probeJson and decodes its result with the schema
  probeJson: () => Effect.succeed({ format: { duration: "12.5" } })
})
```

- **Process behavior:** provide `FFmpeg.layer()` with a fake `ChildProcessSpawner` from `effect/process`, and use `it.effect`.
- **Real binaries:** use `it.live` so process shutdown and timers run normally, and use `lavfi` inputs (`testsrc2`, `sine`) to generate fixtures.
