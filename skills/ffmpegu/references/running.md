# Running FFmpeg

The runner table is in [SKILL.md](../SKILL.md).

`Output.toStream(...options)` creates a `ReadableOutput`. Pass the same object to the command and the reader. `run` accepts zero caller-read outputs and waits for a successful exit and all managed consumers. `stream` accepts exactly the named caller-read output plus any file, sink, or function outputs. Either runner fails before spawning with `CommandError` reason `StreamOutput` on a mismatch.

`FFmpeg.stream` spawns on pull, once per consumption. It backpressures FFmpeg. Ending consumption early, such as a client disconnecting from a response body built on the stream, cancels the run and releases the inputs. Failures, including cleanup failures, can still surface after emitted bytes.

## Pipes and managed consumers

Prefer `Input.fromFile` for seekable input. `Input.fromStream(bytes, ...options)`, `Output.toSink`, and both `Output.toStream` forms use non-seekable pipes. Set `f` on raw or ambiguous inputs and choose a streamable `f` on pipe outputs. For MP4 output use `{ f: "mp4", movflags: "frag_keyframe+empty_moov" }`. Materialize input to a file when the demuxer needs seeking. Copy reusable input buffers before emitting.

```ts
import { type Stream } from "effect"
import { Command, FFmpeg, Input, Output } from "ffmpegu"

const toOpus = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>) => {
  const opus = Output.toStream({ vn: true, "c:a": "libopus", f: "ogg" })
  const command = Command.make({ inputs: [Input.fromStream(bytes)], outputs: [opus] })
  return FFmpeg.stream(command, opus)
}
```

When the consumers are effects, prefer function outputs with `FFmpeg.run`: ffmpegu reads every output concurrently.

```ts
import { Effect, type Stream } from "effect"
import { Command, FFmpeg, Input, Output } from "ffmpegu"

declare const upload: <E>(key: string, bytes: Stream.Stream<Uint8Array, E>) => Effect.Effect<void, E>

const published = FFmpeg.run(
  Command.make({
    inputs: [Input.fromFile("talk.wav")],
    outputs: [
      Output.toStream((bytes) => upload("talk.ogg", bytes), { "c:a": "libopus", f: "ogg" }),
      Output.toStream((bytes) => upload("talk.mp3", bytes), { "c:a": "libmp3lame", f: "mp3" })
    ]
  })
)
```

A function can read its stream only once. Never retry inside it: a second read fails the run with `OutputError` reason `StreamReadTwice`. Retry the whole run instead.

Input streams, sinks, functions, and progress callbacks see the `Scope` the command runs in. Resources they acquire into it stay open until that scope closes; wrap the callback in `Effect.scoped` to release them with it.

The function's Effect result is ignored. For `Output.toSink(sink, ...options)`, map non-void sink results with `Sink.map(sink, () => undefined)`.

Sinks and functions must consume through EOF. Early success fails the run with `OutputError` reason `SinkEndedEarly`. They see EOF only after FFmpeg exits with code 0. A nonzero exit interrupts them, and a function may never start if the process fails first. A failing output pipe interrupts a function and reaches a sink as a `PipeError` in its stream, in both cases after the chunk in hand. Put commits on the consumer's success path. Consumers can finish independently, so one commit can succeed before another consumer fails.

## Scoped readers

Keep the handle and every reader inside the `FFmpeg.start` scope. Consume every caller-read output concurrently and await `running.result` alongside them. Unread pipes can stall the run. Reading an output twice or reading an output from another command fails that stream with `CommandError` reason `StreamOutput`.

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

On full consumption, each reader observes the run's outcome after its bytes. A reader that stops early fails the run with `OutputError` reason `ReaderStoppedEarly`. An unobserved run failure becomes a defect at scope closure, except a failure consisting solely of early reader stops.

## Progress and cancellation

`run` and `stream` accept `{ onProgress: p => effect }`. Calls run serially, coalesce pending updates, and propagate callback failures. Success waits for the last pending update. `running.progress` is optional to consume, replays the latest update, and ends on any outcome. Disable it with `FFmpeg.start(command, { progress: false })`. Guard optional fields such as `outTime` (an Effect `Duration`); for a percentage, divide it by a probed duration and guard a zero total.

Use Effect interruption or `Effect.timeout` for a wall-clock deadline. Closing an active run's scope terminates FFmpeg. `forceKillAfter` bounds the SIGTERM grace period, while consumer finalizers can take longer. Failed runs can leave partial destinations.
