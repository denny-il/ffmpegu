# Probing metadata

`FFprobe.probe(pathOrUrl)` selects format and streams. Save streamed input to a temporary file first. Built-in schemas preserve unknown fields, default missing streams to `[]` and keep numeric strings such as `format.duration` as strings.

`FFprobe.probeWith(input, options)` replaces the selection. Include `{ show_format: true, show_streams: true }` to keep both sections. Projected streams can omit `index`.

A third argument decodes the entire JSON document. Make omitted sections optional and use a custom schema when options change field types.

```ts
import { Schema } from "effect"
import { FFprobe } from "ffmpegu"

const Duration = Schema.Struct({
  format: Schema.optionalKey(Schema.Struct({ duration: Schema.optionalKey(Schema.NumberFromString) }))
})
const duration = FFprobe.probeWith("clip.mp4", { show_entries: "format=duration" }, Duration)
```

FFprobe owns `-i`, `-o`, `-of`, `-output_format`, `-print_format` and `--`. Avoid descriptor paths, bare `-` and FFmpeg stream references. For large frame or packet selections, adjust `FFprobe.layer({ maxOutputBytes })` (default 16 MiB).
