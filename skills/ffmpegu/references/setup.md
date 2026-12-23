# Services and tests

Use Effect 4.0.6+ and matching platform packages on Linux or macOS with Node.js 26.3+ or Bun 1.4.3+. Install `ffmpeg` and `ffprobe` on `PATH` or set `binary` per layer.

```ts
import { NodeServices } from "@effect/platform-node"
import { Layer } from "effect"
import { FFmpeg, FFprobe } from "ffmpegu"

const media = Layer.merge(FFmpeg.layer(), FFprobe.layer()).pipe(
  Layer.provide(NodeServices.layer)
)
```

- Apply `Effect.provide(media)` at the application boundary. On Bun use `BunServices.layer` from `@effect/platform-bun`. Use `Layer.provideMerge` to expose platform services such as `FileSystem` too.
- Both layers accept `binary`, `forceKillAfter` (5 seconds) and `stderrTailBytes` (64 KiB, zero disables retention). Invalid settings are defects. For Effect `Config`, use `layerConfig`, which fails with `ConfigError`.

## Tests

- Inspect `Result.getOrThrow(command.toArgs())` without spawning. `RunResult.args` also includes runner-added flags.
- Use `Layer.mock` for the service methods called. Omitted methods die on use. For `FFprobe.probeWith`, mock `probeWith` for two arguments or `probeJson` for the schema overload. Return the raw document from `probeJson`.
- To exercise the runner, provide a fake `ChildProcessSpawner` to the live layer. Use `it.live` with real binaries in `@effect/vitest`.
