# Running FFmpeg

`Input.fromStream(bytes)`, `Output.toSink` and both forms of `Output.toStream` use non-seekable pipes. Use files when seeking is required. Copy recycled buffers before emitting them. Specify `f` for raw or ambiguous inputs and choose a streamable output format. For MP4 use `{ f: "mp4", movflags: "frag_keyframe+empty_moov" }`.

## One caller-read stream

Pass the same `Output.toStream(...options)` object to the command and `FFmpeg.stream`. Other outputs can be files, sinks or functions. A mismatched output or count fails before spawning with `CommandError` reason `StreamOutput`.

```ts
import { type Stream } from "effect"
import { Command, FFmpeg, Input, Output } from "ffmpegu"

const toOpus = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>) => {
  const opus = Output.toStream({ vn: true, "c:a": "libopus", f: "ogg" })
  const command = Command.make({ inputs: [Input.fromStream(bytes)], outputs: [opus] })
  return FFmpeg.stream(command, opus)
}
```

Each consumption starts FFmpeg on first pull. Stopping early cancels the run. Failures can still surface after bytes arrive.

## Managed outputs

Use `FFmpeg.run` for files, sinks and functions. It rejects caller-read outputs with `StreamOutput`. For concurrent uploads, use one `Output.toStream((bytes) => upload(bytes), { f: "ogg" })` per destination. The function’s return value is ignored. `Output.toSink` requires a void result, e.g. `Sink.map(sink, () => undefined)`.

- Consume through EOF. Early success fails the run with `OutputError` reason `SinkEndedEarly`. Consumers see EOF only after FFmpeg exits successfully. Commit on success. Another consumer can still fail later.
- Retrying an upload inside the function can read its stream twice and fail the run with `StreamReadTwice`. Retry the whole command only if inputs can replay and outputs are safe to repeat. Use `Stream.peel` to inspect a header in one pass.
- Inputs, sinks, functions and progress callbacks use the caller’s `Scope`. Wrap an upload in `Effect.scoped` to release its resources when it finishes.

## Several caller-read streams

Keep the handle and readers inside the scope. Drain **all** outputs concurrently with `running.result`. An unread pipe can stall FFmpeg.

```ts
import { Effect, type Stream } from "effect"
import { Command, FFmpeg, Input, Output } from "ffmpegu"

declare const upload: <E>(key: string, bytes: Stream.Stream<Uint8Array, E>) => Effect.Effect<void, E>

const ogg = Output.toStream({ "c:a": "libopus", f: "ogg" })
const mp3 = Output.toStream({ "c:a": "libmp3lame", f: "mp3" })
const command = Command.make({ inputs: [Input.fromFile("talk.wav")], outputs: [ogg, mp3] })

const program = Effect.scoped(Effect.gen(function* () {
  const running = yield* FFmpeg.start(command)
  const [, , result] = yield* Effect.all(
    [upload("talk.ogg", running.read(ogg)), upload("talk.mp3", running.read(mp3)), running.result],
    { concurrency: "unbounded" }
  )
  return result
}))
```

A repeated or foreign `running.read` fails that stream with `CommandError` reason `StreamOutput`. Stopping a reader early fails the run with `OutputError` reason `ReaderStoppedEarly`. Other failures become defects at scope closure if neither a reader nor `running.result` delivered them.

## Progress and cancellation

- `run` and `stream` accept `{ onProgress: p => effect }`. Calls run serially, coalesce pending updates and propagate failures. `outTime` is an optional Effect `Duration`.
- `running.progress` replays the latest update. Reading it is optional. Disable it with `FFmpeg.start(command, { progress: false })`.
- Interrupt the effect, use `Effect.timeout` or close the run’s scope to stop FFmpeg. `forceKillAfter` bounds the SIGTERM grace period only. Finalizers can take longer and partial files can remain.
