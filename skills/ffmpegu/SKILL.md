---
name: ffmpegu
description: Builds and runs FFmpeg and FFprobe commands in TypeScript with the Effect v4 ffmpegu library (Node.js or Bun). Use when writing, reviewing, or debugging code that imports "ffmpegu", or when adding media transcoding, filtering, probing, HLS/DASH packaging, or byte-stream media conversion to an Effect application.
---

Use named imports from `"ffmpegu"`. Build a `Command` as an immutable value from `Input`, `Output`, `Options.*`, and `Filter.*`. Check its argv with `command.toArgs()`, which starts no process. Execute it through the `FFmpeg` service. Use `FFprobe` for metadata.

Pick the runner by who consumes the outputs:

| Who consumes the outputs? | Use |
| --- | --- |
| FFmpeg writes files or URLs, or ffmpegu runs the sink or function | `FFmpeg.run(command)` |
| A caller pulls one output, such as an HTTP body | `FFmpeg.stream(command, output)` |
| A caller needs several outputs as streams, or progress as a stream | `FFmpeg.start(command)` |

Read the reference for the task before writing code:

| Task | Read |
| --- | --- |
| Build a command, map tracks, compose options or filters, set times, or package HLS/DASH | [Building](references/building.md) |
| Run a command, pipe media, consume outputs, report progress, or cancel | [Running](references/running.md) |
| Provide services, configure binaries, or mock runners | [Setup and tests](references/setup.md) |
| Read or project metadata, or decode it with a schema | [Probing](references/probe.md) |
| Handle tagged failures, diagnose a run, or check runner-owned arguments | [Errors](references/errors.md) |
