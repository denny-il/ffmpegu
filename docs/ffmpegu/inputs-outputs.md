# Inputs and outputs

| Constructor                                | Media travels through                                  | Types                 |
| ------------------------------------------ | ------------------------------------------------------ | --------------------- |
| `Input.fromFile(path, ...options)`         | FFmpeg opens the path itself                           | `Input<never, never>` |
| `Input.fromStream(stream, ...options)`     | A pipe fed from an Effect `Stream`                     | `Input<E, R>`         |
| `Output.toFile(path, ...options)`          | FFmpeg writes the path itself                          | `Output<never, never>` |
| `Output.toSink(sink, ...options)`          | A pipe drained into an Effect `Sink`                   | `Output<E, R>`        |
| `Output.toStream((stream) => effect, ...options)` | A pipe read by your function, alongside FFmpeg  | `Output<E, R>`        |
| `Output.toStream(...options)`              | A pipe you read, through [`FFmpeg.stream` or `FFmpeg.start`](running.md#streaming-one-output) | `ReadableOutput` |

`options` are the input or output options placed before that input's `-i` or before that output's path. Pass any number of [option forms](options.md#writing-raw-options): bundles such as `Options.crf(23)`, records, tuples, and strings, rendered in order. `undefined` is skipped, so an optional bundle can be passed as it is.

## Files, URLs, and devices

`fromFile` and `toFile` pass the string to FFmpeg unchanged, so everything FFmpeg can open works: local paths, URLs for any compiled-in [protocol](https://ffmpeg.org/ffmpeg-protocols.html), image sequences such as `frame_%04d.png`, and pseudo inputs such as `lavfi` sources. Prefer files whenever the data is on disk: FFmpeg can seek them, which some formats (such as regular MP4) need.

```ts
import { Input, Options } from "ffmpegu"

const remote = Input.fromFile("https://example.com/video.mp4")
const frames = Input.fromFile("frames/%04d.png", { framerate: 30 })
const tone = Input.fromFile("sine=frequency=440:duration=5", Options.format("lavfi"))
```

FFmpeg performs this I/O itself, so a fake Effect `FileSystem` cannot intercept it; see [testing](configuration.md#testing).

## Stream inputs

`Input.fromStream` accepts any `Stream<Uint8Array, E, R>`. Its error type `E` and requirements `R` flow into the command and then into `FFmpeg.run`.

```ts
import { Effect, FileSystem } from "effect"
import { Command, FFmpeg, Input, Output } from "ffmpegu"

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  yield* FFmpeg.run(
    Command.make({
      inputs: [
        Input.fromStream(fs.stream("audio.pcm"), { f: "s16le", ar: 48000, ac: 2 })
      ],
      outputs: [
        Output.toSink(fs.sink("audio.ogg"), { f: "ogg", "c:a": "libopus" })
      ]
    })
  )
})
```

This program requires `FFmpeg` and `FileSystem`, so provide both the media layer and the platform layer.

- **Name the format.** Pipes are not seekable and FFmpeg cannot always probe them; give raw and ambiguous inputs an explicit `f` (plus `ar`/`ac` or `s`/`pix_fmt` for raw media).
- **Backpressure.** The feeder holds at most three of the stream's batches (the chunk arrays it emits per pull) ahead of the pipe: one being written, one queued, one waiting. The pipe and OS buffers can absorb more before FFmpeg reads it. `Stream.rechunk(n)` limits the number of chunks per batch, not the size of each `Uint8Array`.
- **No copies.** Batches are written as emitted. A producer must not mutate or reuse an emitted buffer until the run settles; copy before emitting if your producer recycles buffers.
- **Early exit.** When FFmpeg finishes before the stream ends (for example with `-t`), the feeder is interrupted and its resources released.
- **Failure.** If the stream fails, its pipe is closed so FFmpeg stops promptly, and the run fails with the stream's own error. FFmpeg may still have finalized file outputs with partial content.

## Sink outputs

`Output.toSink` accepts a `Sink<void, Uint8Array, never, E, R>`. The run succeeds only after the sink has consumed the output through EOF and finished its own writes.

A sink that completes before EOF fails the run with an `OutputError` whose reason is `SinkEndedEarly`, rather than silently dropping media. Map a sink with an unrelated result to `void` with `Sink.map(sink, () => undefined)`.

Pipe outputs need a muxer that can write sequentially: name it with `f`, and for MP4 use a fragmented layout such as `movflags: "frag_keyframe+empty_moov"`. Write ordinary, seekable MP4 files with `Output.toFile`.

Sinks and functions see the end of their output only once FFmpeg exited with code 0. When the run fails they are interrupted instead, so a sink never commits a partial output as if it were complete.

## Function outputs

`Output.toStream((stream) => effect, ...options)` passes the output's bytes, as a `Stream<Uint8Array>`, to your function, which the library runs alongside FFmpeg and the other outputs. Use it for any number of outputs whose consumers are effects, such as uploads, with `FFmpeg.run`:

```ts
import { Effect, type Stream } from "effect"
import { Command, FFmpeg, Input, Output } from "ffmpegu"

declare const upload: (name: string, bytes: Stream.Stream<Uint8Array>) => Effect.Effect<void>

const both = FFmpeg.run(
  Command.make({
    inputs: [Input.fromFile("talk.wav")],
    outputs: [
      Output.toStream((bytes) => upload("talk.ogg", bytes), { f: "ogg" }),
      Output.toStream((bytes) => upload("talk.mp3", bytes), { f: "mp3" })
    ]
  })
)
```

- The function's error and requirement types flow into the command, like a sink's. Its return value is ignored.
- It must read its stream to the end: returning early fails the run with `OutputError` reason `SinkEndedEarly`, as a sink completing early does.
- It can read its stream only once, since the bytes come straight from FFmpeg's pipe: reading it again, for example with `Effect.retry` around an upload, fails the run with `OutputError` reason `StreamReadTwice`. Retry the whole run instead, `FFmpeg.run(command).pipe(Effect.retry(...))`, and use `Stream.peel` to read a header first.
- Its stream ends only after FFmpeg exited with code 0. When the run fails, or the output's pipe fails, the function is interrupted (its `Effect.onInterrupt` and finalizers run) and the run fails with the first failure. A pipe failure reaches the function when it pulls the next chunk, like a sink: the chunk it is handling is finished first.
- A function may never be called at all, if the run fails before the library starts it.
- Consumers are independent: one function can finish, and commit what it wrote, before another fails the run.

## Outputs you read

`Output.toStream(...options)`, without a function, creates an output whose bytes you read yourself: pass the value to [`FFmpeg.stream(command, output)`](running.md#streaming-one-output) for one output, or to `running.read(output)` of [`FFmpeg.start`](running.md#several-outputs) for several. The value is the key the bytes are read by; it has the type `ReadableOutput`, so passing a file, sink, or function output instead is a compile error. `FFmpeg.run` rejects a command with such an output before spawning, since nothing would read it.

## Resources in your streams and functions

Input streams, sinks, output functions, and progress callbacks run in your own context. A `Scope` they ask for is the one you run the command in, so a resource acquired into it (`Effect.acquireRelease`, `Effect.addFinalizer`) stays open after the run, until that scope closes. If you close the scope during a run started with `FFmpeg.start`, it releases such resources before it stops the run, as with any fiber forked into a scope. To release a resource with its consumer instead, close it there:

```ts
Output.toStream((bytes) => Effect.scoped(uploadWithConnection(bytes)), { f: "ogg" })
```

## Node streams

At the application boundary, adapt Node streams with `NodeStream.fromReadable` and `NodeSink.fromWritable` from `@effect/platform-node`. Their `evaluate` functions should create a fresh Node stream per execution so the command stays re-runnable. A borrowed, already-open Node stream is single-use; follow the adapter's ownership rules for closing it.

## Deadlines

`-t` limits media duration, not elapsed time. FFmpeg can wait indefinitely for a stalled producer or a slow network input; use `Effect.timeout` when the application needs an execution deadline.
