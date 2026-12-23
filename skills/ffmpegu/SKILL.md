---
name: ffmpegu
description: Use when writing, reviewing, or debugging TypeScript that uses ffmpegu for FFmpeg or FFprobe, or adding media processing to an Effect v4 app on Node.js or Bun.
---

Use named imports from `"ffmpegu"`. Build an immutable `Command` and choose the runner by who reads the output.

| Output | Runner |
| --- | --- |
| Files, URLs, sinks or functions managed by ffmpegu | `FFmpeg.run(command)` |
| One stream read by the caller, e.g. an HTTP body | `FFmpeg.stream(command, output)` |
| Several caller-read streams or a progress stream | `FFmpeg.start(command)` |

Read only the relevant references.

- [Building](references/building.md) — options, tracks, filters, times and HLS/DASH
- [Running](references/running.md) — pipes, output lifetimes, progress and cancellation
- [Setup and tests](references/setup.md) — layers, binaries, argv and mocks
- [Probing](references/probe.md) — FFprobe metadata, projections and schemas
- [Errors](references/errors.md) — tagged failures and reserved arguments
