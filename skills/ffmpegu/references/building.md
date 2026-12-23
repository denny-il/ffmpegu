# Building commands

`Command.make({ global, inputs, outputs })` places input options before each `-i` and output options before each destination. Put `Options.startTime(t)` on the input for fast seeking. `Input.fromFile` also takes URLs, image sequences, and pseudo inputs such as `Input.fromFile("sine=frequency=440", { f: "lavfi" })`. `withGlobal`, `withInput`, and `withOutput` return new commands, including in `command.pipe(Command.withOutput(output))`.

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

- Mix bundles, records, tuples, and verbatim single tokens such as `"-y"` in input and output options. Pass `undefined` to skip an optional argument. For one option slot such as `global` or `withGlobal`, wrap multiple forms in `Options.make(...forms)`.
- Records and `[name, value]` tuples skip `undefined`; `[name]` alone is a flag. In records and tuples, `true` emits a bare flag and `false` omits it. For a flag that takes a boolean value, pass `1` or `0`. Bundles append in order. Use separate entries for repeated keys such as `map`. Pass values containing spaces as single arguments without shell quotes.
- Use `input.video`, `input.audio`, `input.subtitle`, or `input.data`, optionally with `.track(n)` for a zero-based index within that stream type. The command resolves input indices by identity. Use references as option values or filter inputs.

## Filters

Use `Options.videoFilter(first, ...filters)` or `Options.audioFilter(first, ...filters)` for a chain. The first item can be raw filtergraph text, a filter, a chain, or an `Argument` that renders only filter text. Pass extra FFmpeg keys to typed helpers or use `Filter.make(name, options, labels)`. Filter strings and `Time` adapters are escaped automatically. Other `Argument` values splice raw text. Booleans render as `1`/`0`. For literal `drawtext`, also set `expansion: "none"`.

Use `Filter.graph(...chainsOrFilters)` with `Options.filterComplex` once per command. Pass names or input references directly in `inputs` and names in `outputs`. Use a shared `Filter.label` value for an output you also map. Split a link before mapping it to multiple consumers.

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
  // An explicit map turns off automatic stream selection: map the audio too.
  outputs: [Output.toFile("marked.mp4", Options.map(marked), { map: video.audio })]
})
```

## Times and muxers

`Options.startTime`, `Options.duration`, and `Options.to` accept numeric seconds, FFmpeg strings, time objects, Effect `Duration`, and `Temporal.Duration`. Typed filter and muxer helpers convert objects and durations to seconds on designated time keys. Use `Time.seconds(d)` or `Time.timestamp(d)` in generic records or `Filter.make`. Choose the adapter for the key's units.

`Options.hls({ hls_time: 4, hls_flags: ["independent_segments"] })` and `Options.dash({ seg_duration: 4, use_template: true })` set the muxer and take FFmpeg keys. Extra keys pass through. Booleans become `1`/`0` and arrays join with `+`. Use `Output.toFile` for a manifest and create local output directories before running.

## Helper names

Use only these helpers. For anything else, pass a record or tuple, or `Filter.make(name, options, labels)`.

- `Options`: `overwrite` `noOverwrite` `format` `map` `copy` `noVideo` `noAudio` `noSubtitle` `noData` `startTime` `duration` `to` `shortest` `metadata` `movFlags` `filterComplex` `logLevel` `threads` `videoCodec` `videoCopy` `crf` `preset` `tune` `videoProfile` `level` `videoBitrate` `minRate` `maxRate` `bufferSize` `frameRate` `gop` `keyintMin` `bFrames` `refs` `pixelFormat` `size` `aspect` `videoFilter` `audioCodec` `audioCopy` `audioBitrate` `audioQuality` `audioProfile` `audioChannels` `audioSampleRate` `audioSampleFormat` `audioFilter` `subtitleCodec` `subtitleCopy` `hls` `dash` `make`
- `Filter`: `scale` `fps` `crop` `pad` `format` `setsar` `setdar` `transpose` `hflip` `vflip` `overlay` `drawtext` `select` `setpts` `volume` `atempo` `aresample` `atrim` `asetpts` `afade` `highpass` `lowpass` `aformat` `chain` `graph` `label` `make`
- `Time`: `seconds` `timestamp`

Bitrate helpers take `(value, unit?)` with unit `"k"`, `"K"`, `"M"`, `"G"`, or `"T"`, or one string such as `"2.5M"`. Codec, format, and preset parameters accept any string FFmpeg accepts.
