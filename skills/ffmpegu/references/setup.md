# Services and tests

Provide the service layers using `NodeServices.layer` from `@effect/platform-node` or `BunServices.layer` from `@effect/platform-bun`. Use `Layer.provideMerge` if the app also needs platform services such as `FileSystem`. Use Effect 4.0.6+ with `@effect/platform-*` on the same version, and Node.js 26.3+ or Bun 1.4.3+ on Linux or macOS with the binaries installed. Both default to `PATH` lookup.

```ts
import { NodeServices } from "@effect/platform-node"
import { Config, Layer } from "effect"
import { FFmpeg, FFprobe } from "ffmpegu"

const media = Layer.merge(
  FFmpeg.layerConfig({ binary: Config.String("FFMPEG_PATH") }),
  FFprobe.layer()
).pipe(Layer.provide(NodeServices.layer))
```

Apply the resulting layer via `Effect.provide(media)` at the application edge. Use `layer({ binary, forceKillAfter, stderrTailBytes })` for direct settings or `layerConfig` for Effect `Config`. Invalid direct settings are defects. Invalid configured settings fail with `ConfigError`. Defaults are a 5-second termination grace period and a 64 KiB stderr tail. Set `stderrTailBytes: 0` to suppress that tail.

Assert `Result.getOrThrow(command.toArgs())` to test argv without a process. Runner-added flags appear in `RunResult.args`. Mock each service member the code calls (`run`, `stream`, or `start`) with `Layer.mock`; omitted members die when called. Mock `probeWith` for the two-argument call and `probeJson` for the schema overload. Give `probeJson` the document before schema decoding.

```ts
import { Effect, Layer } from "effect"
import { FFmpeg, FFprobe } from "ffmpegu"

const mediaTest = Layer.merge(
  Layer.mock(FFmpeg, { run: () => Effect.succeed({ args: [], stderr: "" }) }),
  Layer.mock(FFprobe, {
    probe: () => Effect.succeed({ streams: [] }),
    probeWith: () => Effect.succeed({ streams: [{ width: 640 }] }),
    probeJson: () => Effect.succeed({ format: { duration: "12.5" } })
  })
)
```

For runner behavior, provide a fake `ChildProcessSpawner` to the actual service layer. With `@effect/vitest`, use `it.live` for tests that run the real binaries.
