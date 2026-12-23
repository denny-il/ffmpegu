# Changelog

Notable changes to ffmpegu, newest first. Versions follow [semantic versioning](https://semver.org); while the package is `0.x`, a minor release can contain breaking changes.

Releases before 0.6.0 are described in the [GitHub releases](https://github.com/denny-il/ffmpegu/releases).

## 0.7.0 (2026-12-23)

### 💥 Breaking / Migration

- Requires `effect` 4.0.6 or later.
- Reading the stream passed to `Output.toStream((bytes) => …)` twice now fails the run with `OutputError` reason `StreamReadTwice`. Previously, retrying an upload could silently skip bytes already read. If the command is safe to repeat, retry `FFmpeg.run(command)` as a whole. To read a header and continue with the remaining bytes, use `Stream.peel`.
- Input streams, sinks, output functions and progress callbacks now use the caller’s `Scope`. Resources acquired in that scope stay open until it closes. To release a connection when the upload finishes, scope the upload itself.

  ```ts
  Output.toStream((bytes) => Effect.scoped(uploadWithConnection(bytes)), { f: "ogg" })
  ```

- `["crf", undefined]` is now omitted, just like `{ crf: undefined }`. Previously it emitted a bare `-crf` that could consume the next argument. For a flag, use a one-element tuple such as `["shortest"]`.

### 🎬 FFmpeg Runner

- Fixed hangs when one input or output failed while another was waiting for cleanup.
- Broken pipes now trigger shutdown even when a sink or `onProgress` callback is busy.
- If one task fails and another’s cleanup dies, the run preserves both the typed error and the defect. Use `Effect.catchCause` to inspect both.
- Interrupting `FFmpeg.start` before it returns a handle now stops FFmpeg and releases its inputs.
- Long-lived scopes now release finished runs as soon as you await `running.result` or read an output to the end.

### 🐛 Fixes

- Time objects no longer lose a millisecond to floating-point rounding. `Options.startTime({ seconds: 1.001 })` now emits `-ss 00:00:01.001`. Numeric times smaller than a microsecond in magnitude render as `0` to avoid exponents FFmpeg rejects.
- Command compilation now rejects NUL bytes and file-loaded forms of reserved options such as `-/progress`.
- Format autocomplete now suggests `matroska` for `.mkv` and `mpegts` for `.ts`.
- Errors with an `Error` cause now encode to JSON through Effect Schema. The encoded cause keeps its name and message. The original stays intact in memory.
- Published source maps now include the TypeScript sources.

### ⚠️ Known Issues

- On macOS with Node.js or Bun, FFmpeg can occasionally finish writing all output and still wait indefinitely for the end of a streamed input. This hasn’t been observed on Linux. See [#65](https://github.com/denny-il/ffmpegu/issues/65).

### ✅ Tests / CI

- CI now tests the minimum supported Effect version on Linux with both Node.js and Bun.
- Three streaming tests affected by [#65](https://github.com/denny-il/ffmpegu/issues/65) are skipped on macOS and still run on Linux.
- Enabled `noImplicitAny` across the codebase.

### 📦 Dependencies

- `effect` peer range changed from `^4.0.0` to `^4.0.6`.

### 📚 Docs / Skill

- Updated the docs and agent skill to cover single-use output streams, resource lifetimes and optional arguments.

**[Full Changelog](https://github.com/denny-il/ffmpegu/compare/v0.6.0...v0.7.0)**

## 0.6.0 (2026-11-30)

The public API now has one name per concept. Builders, helpers, and their types live in three namespaces, `Options`, `Filter`, and `Time`, and commands run through the `FFmpeg` and `FFprobe` services. One process can now write any number of outputs read as streams: by functions the library runs (`Output.toStream((stream) => effect)`), or by the caller through `FFmpeg.start`. This release is breaking and ships no compatibility aliases.

### Migrating from 0.5

| 0.5 | 0.6 |
| --- | --- |
| `Options.create(...)`, `options.custom(...)`, `Options.merge(...)`, `Options.concat(...)` | `Options.make(...)` |
| `options.crf(23)`, `options.hls({...})`, … | `Options.crf(23)`, `Options.hls({...})`, … |
| `filters.scale(...)`, `filters.chain(...)`, `filters.graph(...)`, `filters.label(...)` | `Filter.scale(...)`, `Filter.chain(...)`, `Filter.graph(...)`, `Filter.label(...)` |
| `filters.custom(name, options, inputs, outputs)` | `Filter.make(name, options, { inputs, outputs })` |
| `filters.builder().chain(a).chain(b).build()` | `Filter.graph(Filter.chain(a), Filter.chain(b))` |
| `time.seconds(d)`, `time.timestamp(d)` | `Time.seconds(d)`, `Time.timestamp(d)` |
| `run(command)` | `FFmpeg.run(command)` |
| `stream(command)`, with its `Output.toStream()` output inline | `FFmpeg.stream(command, output)`, with `const output = Output.toStream(...)` declared first and passed to both |
| `Command<E, R, S>`, `Output<E, R, S>`, `FFmpeguOutput<never, never, 1>` | `Command<E, R>`, `Output<E, R>`, `ReadableOutput` |
| `compiled.streamOutputFds` | `compiled.readOutputs` (`{ fd, output }`) |
| `probe(input)`, `probeWith(input, options)`, `probeWith(input, options, schema)` | `FFprobe.probe(input)`, `FFprobe.probeWith(input, options)`, `FFprobe.probeWith(input, options, schema)` |
| `Command.create({...})` | `Command.make({...})` |
| `Command.toArgs(command)` | `command.toArgs()` |
| `FFmpeguCommand`, `FFmpeguInput`, `FFmpeguOutput` | `Command`, `Input`, `Output` |
| `FFmpeguOptions` (the bundle class and type) | `Options.Options` |
| `FFmpeguSimpleFilter`, `FFmpeguFilterChain`, `FFmpeguFilterGraph`, `FFmpeguFilterLabelRef` (as types) | `Filter.Filter`, `Filter.Chain`, `Filter.Graph`, `Filter.Label` |
| `FFmpeguSimpleFilter.create(name, options, inputs, outputs)`, `new FFmpeguSimpleFilter(name, options, inputs, outputs)` | `Filter.make(name, options, { inputs, outputs })` |
| `FFmpeguFilterChain.create(...)`, `FFmpeguFilterGraph.create(...)`, `FFmpeguFilterLabelRef.create(...)` | `Filter.chain(...)`, `Filter.graph(...)`, `Filter.label(...)` |
| `FFmpeguStreamReference`, `FFmpeguStreamTrackReference` | `StreamReference`, `StreamTrackReference` |
| `FFmpeguCommandOptions`, `FFmpeguAnyInput`, `FFmpeguInputSource`, `FFmpeguOutputDestination` | `CommandOptions`, `AnyInput`, `InputSource`, `OutputDestination` |
| `FFmpegOptions`, `FFprobeOptions` (layer settings) | `FFmpegConfig`, `FFprobeConfig` |
| `options.profileVideo(...)`, `options.profileAudio(...)` | `Options.videoProfile(...)`, `Options.audioProfile(...)` |
| `import ffmpegu from "ffmpegu"`, `import { ffmpegu } from "ffmpegu"` | `Command`, `Input`, `Output`, `Options`, `Filter`, `Time`; the `ffmpegu` object is gone, as a default and as a named export |

Streaming one output before and after:

```ts
// 0.5
const pcm = stream(
  Command.make({ inputs: [Input.fromFile("speech.webm")], outputs: [Output.toStream(Options.create({ f: "s16le" }))] })
)

// 0.6
const output = Output.toStream({ f: "s16le" })
const pcm = FFmpeg.stream(Command.make({ inputs: [Input.fromFile("speech.webm")], outputs: [output] }), output)
```

A typical command before and after:

```ts
// 0.5
import { Command, Input, Options, Output, filters, options, run } from "ffmpegu"

const input = Input.fromFile("input.mov")
const command = Command.make({
  global: options.overwrite(),
  inputs: [input],
  outputs: [
    Output.toFile(
      "output.mp4",
      Options.create(
        { map: input.video },
        options.videoFilter(filters.chain(filters.scale({ w: -2, h: 720 }))),
        options.videoCodec("libx264"),
        options.crf(23)
      )
    )
  ]
})
const program = run(command)
```

```ts
// 0.6
import { Command, FFmpeg, Filter, Input, Options, Output } from "ffmpegu"

const input = Input.fromFile("input.mov")
const command = Command.make({
  global: Options.overwrite(),
  inputs: [input],
  outputs: [
    Output.toFile(
      "output.mp4",
      { map: input.video },
      Options.videoFilter(Filter.scale({ w: -2, h: 720 })),
      Options.videoCodec("libx264"),
      { crf: 23 }
    )
  ]
})
const program = FFmpeg.run(command)
```

### Breaking changes

- **Namespaces.** `Options`, `Filter`, and `Time` replace the `options`, `filters`, and `time` objects and the separate `Options` class. Each holds its constructor, helpers, and types.
- **One constructor per builder.** `Options.make` replaces `create`, `custom`, `merge`, and `concat`; bundles nest, so one call builds, extends, and concatenates. `Filter.make` replaces `filters.custom` and takes labels as `{ inputs, outputs }`, like the typed helpers.
- **Runners on the services.** `FFmpeg.run`, `FFmpeg.stream`, `FFprobe.probe`, and `FFprobe.probeWith` replace the bare `run`, `stream`, `probe`, and `probeWith` exports. The `FFmpeg` service gains `start`, and its `stream` takes the output to read; the `FFprobe` service is unchanged. A `Layer.mock(FFmpeg, { run })` keeps working.
- **No count of stream outputs in the types.** `Command` and `Output` lose their third type parameter `S`, and with it the compile-time check that `run` gets no `Output.toStream()` output and `stream` exactly one. That check now happens before spawning, as `CommandError` reason `StreamOutput`. Remove `S` from annotations: `Command<E, R, 0>` is `Command<E, R>`. `Output.toStream(...options)` returns a `ReadableOutput`, which `FFmpeg.stream` and `running.read` require, so passing them a file, sink, or function output is still a type error.
- **`FFmpeg.stream(command, output)`.** The stream reads the output passed to it, which must be the command's only `Output.toStream(...options)` output; it fails with `CommandError` reason `StreamOutput` before spawning otherwise. Its other outputs can be files, sinks, or function outputs.
- **No clean end for a sink unless FFmpeg succeeded.** A sink sees the end of its output only after FFmpeg exited with code 0. When FFmpeg exits with another code, or the run fails before that, the sink is interrupted instead of completing, so it cannot commit a truncated output as if it were complete. Put commits in the sink's success path. Sinks still finish independently: after a successful exit one can complete before another fails the run.
- **`OutputError` reasons.** `OutputError.reason` is `SinkEndedEarly` or the new `ReaderStoppedEarly`; code that reads `reason.fd` keeps working, code that assumed `SinkEndedEarly` should check `reason._tag`.
- **`CompiledCommand.readOutputs`** replaces `streamOutputFds`: each entry has the output's `fd` and the `output` value itself.
- **Removed.** The `FFmpegu*` class and type names, the `ffmpegu` object (default and named export), `Command.create`, the static `Command.toArgs`, the static `create` factories of the filter classes, and the filter builder (`filters.builder()`, `FFmpeguFilterBuilder`).
- **Renamed.** `FFmpegOptions` and `FFprobeOptions` are `FFmpegConfig` and `FFprobeConfig`; `profileVideo` and `profileAudio` are `videoProfile` and `audioProfile`.
- **Bundle entries.** A stream reference, label, or filter is an option value, not an entry of its own: `Options.make(input.video)` is now a type error. Write `{ map: input.video }` or `Options.map(input.video)`.
- **Nested bundles are flattened.** `Options.make(a, b).args` holds copies of the entries of `a` and `b`, not the bundles themselves. Rendering is unchanged. A subclass of the bundle is not flattened: it stays nested and renders through its own `getArgs`.
- **Filter options.** `Options.videoFilter` and `Options.audioFilter` take a filter, a chain, or a raw string, optionally followed by more filters. They no longer accept a boolean or number, so `Options.videoFilter(enabled && chain)` does not compile; pass `undefined` to the output instead: `Output.toFile(path, enabled ? Options.videoFilter(chain) : undefined)`. As a callback, wrap them: `filters.map((filter) => Options.videoFilter(filter))`.
- **Stream types.** `streamType` on a stream reference is `"v"`, `"a"`, `"s"`, or `"d"` instead of `"VIDEO"`, `"AUDIO"`, `"SUBTITLE"`, or `"DATA"`.

### Added

- **Option forms wherever options are taken.** `Input.fromFile`, `Input.fromStream`, `Output.toFile`, `Output.toSink`, and `Output.toStream` accept any number of bundles, records, tuples, and strings, and skip `undefined`. `global`, `withGlobal`, and `FFprobe.probeWith` accept one form. `Options.make` is only needed to name a bundle or to pass several forms where one is taken.
- **Labels without wrappers.** A filter's `inputs` accept names and stream references, and its `outputs` accept names. `Filter.label` is only needed for a label that is also passed to `-map`.
- **Shorter graphs and chains.** `Filter.graph` accepts filters as chains of one, and `Options.videoFilter` and `Options.audioFilter` accept several filters and render them as a chain.
- **Importable types.** The helper types can now be imported from the package: `Options.Arg`, `Options.VideoCodec`, `Options.AudioCodec`, `Options.Format`, `Options.TimeValue`, `Options.HlsOptions`, `Options.DashOptions`, `Filter.Labels`, `Filter.ScaleOptions` and the other helper option types, `Time.TimeObject`, and `Time.DurationValue`. In 0.5 they appeared in exported signatures but could not be named.
- **`Argument`.** The base class of bundles, filters, stream references, and time adapters is exported, for values of your own that render themselves when the command compiles.
- **Function outputs.** `Output.toStream((stream) => effect, ...options)` hands an output's bytes to a function that the library runs alongside FFmpeg, with `FFmpeg.run` or next to `FFmpeg.stream`. Its error and requirement types flow into the command like a sink's, and its result is ignored. It must read its stream to the end (returning early fails with `SinkEndedEarly`), sees the end only after FFmpeg exited with code 0, and is interrupted otherwise, including when its pipe fails.
- **`FFmpeg.start(command, options?)`.** Starts a command in the current `Scope` and returns a `Running` handle once FFmpeg is spawned: `running.read(output)` streams the bytes of each `Output.toStream(...options)` output, `running.progress` streams progress updates, and `running.result` awaits the outcome. Every output must be read, all of them concurrently. A reader that stops early fails the run with `OutputError` reason `ReaderStoppedEarly`, and any other failure that neither `result` nor a reader delivered becomes a defect when the scope closes. `{ progress: false }` turns progress reporting off. See [several outputs](docs/ffmpegu/running.md#several-outputs).
- **Progress callbacks may return any value.** `onProgress` returns `Effect<unknown, PE, PR>` instead of `Effect<void, PE, PR>`.
- **`Command.make()`** works without an argument, as a starting point for `withInput` and `withOutput`, and `Command.make` works as a callback, as in `configs.map(Command.make)`.

### Fixed

- A record entry set to `undefined`, such as `{ crf: undefined }`, is omitted. It used to render `-crf undefined`.
- An argument that renders several filters, passed to `Options.videoFilter` or `Options.audioFilter`, is joined into one chain. It used to spill into separate argv tokens, which FFmpeg read as output files. A bundle passed there must therefore hold filters only; give other options, such as `Options.noAudio()`, to the output.

### Agent skill

- The skill shipped in `skills/ffmpegu` is rewritten for this API and is about a quarter of its former size: `SKILL.md` plus the `building`, `running`, `setup`, `probe`, and `errors` references. The `video`, `audio`, `streaming`, and `recipes` references are removed.
