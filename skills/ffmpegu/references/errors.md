# Errors

Use `Effect.catchTag` for error classes. Match individual `CommandError` or `OutputError` reasons with `Effect.catchReason("CommandError", "ReservedPath", handler)`. Caller errors retain their types. Neither handler recovers a failure accompanied by a cleanup defect. Inspect both with `Effect.catchCause`.

| Error | Check |
| --- | --- |
| `SpawnError` | Executable path and permissions |
| `ExitError` | `exitCode` (`null` for a signal) and the `stderr` tail |
| `PipeError` | `fd` and `direction` of the failed pipe |
| `OutputError` | [Early stops and repeated reads](running.md) |
| `ProbeOutputError` / `ProbeDecodeError` | [Output limit or JSON schema](probe.md) |

## CommandError reasons

- `DuplicateInput` / `DuplicateOutput` — create a distinct object per position. For `ForeignReference`, use the input object from this command.
- `ReservedOption` — FFmpeg owns `-i`, `-progress` and `-stdin`, including `-progress:v` and `-/progress`. Standalone value tokens also match. [FFprobe reserves different options](probe.md).
- `ReservedPath` — use stream builders for pipes. Descriptor paths such as `pipe:1`, `fd:0` and `/dev/stdin` are reserved even as option values. Avoid bare `-` paths.
- `InvalidArgument` — check for NUL bytes, invalid times or track indices. Prefix leading-dash output paths with `./`.
- `StreamOutput` — check [runner choice](../SKILL.md) and [output identity](running.md).

Redact paths, URLs, argv, stderr and nested causes before sharing diagnostics.
