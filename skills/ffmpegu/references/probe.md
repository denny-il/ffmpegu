# Probing metadata

`FFprobe.probe(pathOrUrl)` selects format and streams. Built-in schemas preserve unknown fields, default missing streams to `[]`, and leave numeric strings such as `format.duration` as strings.

`FFprobe.probeWith(input, options)` takes one option form and replaces the default selection. Add `{ show_format: true, show_streams: true }` to retain it when adding options. The projected result allows a missing stream `index` and accepts `"N/A"` in `width`, `height`, `start_pts`, and `duration_ts`.

Pass a third argument to decode the entire JSON document with a schema. Model omitted sections explicitly. Use a custom schema when options such as `sexagesimal` change the types of known fields.

```ts
import { Schema } from "effect"
import { FFprobe } from "ffmpegu"

const Video = Schema.Struct({
  streams: Schema.Array(Schema.Struct({
    codec_name: Schema.String,
    width: Schema.Number,
    height: Schema.Number
  }))
})
const video = FFprobe.probeWith(
  "clip.mp4",
  { select_streams: "v:0", show_entries: "stream=codec_name,width,height" },
  Video
)

const Duration = Schema.Struct({
  format: Schema.optionalKey(Schema.Struct({ duration: Schema.optionalKey(Schema.NumberFromString) }))
})
const duration = FFprobe.probeWith("clip.mp4", { show_entries: "format=duration" }, Duration)
```

Probe path or URL inputs only. Materialize a byte stream to a temporary file first. Probe arguments reject NUL bytes, FFmpeg stream references, and a bare `-` or descriptor path, as the input or as an option value. FFprobe owns `-i`, `-o`, `-of`, `-output_format`, `-print_format`, and `--`. For large frame or packet selections, tune `FFprobe.layer({ maxOutputBytes })` (default 16 MiB).
