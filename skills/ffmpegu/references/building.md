# Building commands

Place options on the input or output they affect. For fast seeking, put `Options.startTime` on the input. `Input.fromFile` also accepts URLs, image sequences and sources such as `Input.fromFile("sine=frequency=440", { f: "lavfi" })`.

```ts
import { Command, Filter, Input, Options, Output } from "ffmpegu"

const input = Input.fromFile("source.mov", Options.startTime(2))
const command = Command.make({
  global: Options.overwrite(),
  inputs: [input],
  outputs: [
    Output.toFile(
      "clip.mp4",
      Options.map(input.video.track(0)),
      { map: input.audio.track(0), crf: 23 },
      ["c:v", "libx264"],
      Options.videoFilter(Filter.scale({ w: -2, h: 720 })),
      Options.duration(10)
    )
  ]
})
```

- Inputs and outputs accept bundles, records, tuples and raw tokens like `"-y"` in order. Use `Options.make(...forms)` for a single slot such as `global`. Pass spaces literally, without shell quotes.
- Skip optional arguments with `undefined`. Both `{ crf: undefined }` and `["crf", undefined]` are omitted. `["shortest"]` and `{ shortest: true }` emit a flag. `false` omits it. Use `1` or `0` for explicit boolean values.
- Use separate entries for repeated keys. Explicit mapping disables automatic stream selection, so map audio too if needed. Reuse the same input object for `.video`, `.audio`, `.subtitle` or `.data`. Track indices start at zero within each type.
- Find helper tables in the package’s `docs/ffmpegu/options.md` and `docs/ffmpegu/filters.md`. Use records or tuples for other options. Format names can differ from extensions (`matroska` for `.mkv`, `mpegts` for `.ts`).

## Filters

Pass filters in order to `Options.videoFilter(...)` or `Options.audioFilter(...)`. For filters without helpers use `Filter.make(name, options, labels)`. Filter options escape strings and render booleans as `1`/`0`. For literal `drawtext`, also set `expansion: "none"`.

Attach a complex graph once. Use names for internal links and `Filter.label` for outputs you map. Each label has one consumer. Use `split` or `asplit` for fan-out.

```ts
import { Command, Filter, Input, Options, Output } from "ffmpegu"

const video = Input.fromFile("video.mp4")
const logo = Input.fromFile("logo.png")
const marked = Filter.label("marked")
const graph = Filter.graph(
  Filter.overlay({ x: 16, y: 16 }, { inputs: [video.video, logo.video], outputs: [marked] })
)
const command = Command.make({
  global: Options.filterComplex(graph),
  inputs: [video, logo],
  outputs: [Output.toFile("marked.mp4", Options.map(marked), { map: video.audio })]
})
```

## Times and muxers

`Options.startTime`, `duration` and `to` accept seconds, FFmpeg strings, time objects, Effect `Duration` and `Temporal.Duration`. In raw records or `Filter.make`, use `Time.seconds(d)` or `Time.timestamp(d)` as the field requires.

`Options.hls({ hls_time: 4 })` and `Options.dash({ seg_duration: 4 })` set the muxer and accept FFmpeg keys. Booleans render as `1`/`0` and arrays join with `+`. Create local directories before writing the manifest with `Output.toFile`.
