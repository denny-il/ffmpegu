# Errors and runner-owned arguments

Use `Effect.catchTag` for error classes and `Effect.catchReason` or `error.reason._tag` for `CommandError` and `OutputError` reasons.

```ts
import { Effect } from "effect"
import { type Command, FFmpeg } from "ffmpegu"

declare const command: Command
const handled = FFmpeg.run(command).pipe(
  Effect.catchReason("CommandError", "ReservedPath", () => Effect.succeed(undefined)),
  Effect.catchTag("ExitError", (error) => Effect.succeed(error.exitCode))
)
```

| Error | Diagnose |
| --- | --- |
| `SpawnError` | Check the configured `binary` and executable availability. |
| `ExitError` | Inspect `exitCode` and the bounded `stderr` tail. A missing exit code is `null`. |
| `PipeError` | Library-owned descriptor I/O failed. Check `fd` and `direction`. Caller errors propagate with their original types. |
| `ProbeOutputError` / `ProbeDecodeError` | Check the byte cap or the JSON and schema, respectively. |
| `OutputError` | Check [consumer and reader lifetimes](running.md). |

`CommandError` reasons:

- For `DuplicateInput` or `DuplicateOutput`, create a distinct builder value for each occurrence. For `ForeignReference`, use a reference from an input in the command.
- For `ReservedOption`, declare inputs with builders and leave `-i`, `-progress`, and `-stdin` to the FFmpeg runner. Reserved names also match standalone value tokens and stream-specifier forms. See [probe-owned options](probe.md).
- For `ReservedPath`, use builders for media pipes. Descriptor tokens are reserved even as option values, including nested `pipe:` or `fd:` URLs, `/dev/stdin`, `/dev/stdout`, `/dev/stderr`, `/dev/fd/<n>`, and `/proc/{self,thread-self,<pid>}/fd/…`. A bare `-` is reserved as a path and in probe options.
- For `InvalidArgument`, check the message for rendering failures, such as invalid converted times or non-integer track indices. Use `./-name.mp4` for a leading-dash output path.
- For `StreamOutput`, check [runner and reader selection](running.md).

Redact paths, URLs, argv, stderr, and nested causes when exporting logs or traces.
