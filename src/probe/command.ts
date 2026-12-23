import * as Result from "effect/Result"
import {
  CommandError,
  type CommandErrorReason,
  type CommandLocation,
  ForeignReference as ForeignReferenceReason,
  InvalidArgument,
  ReservedOption,
  ReservedPath
} from "../errors.ts"
import type { Options } from "../options/core.ts"
import {
  CommandReferences,
  ForeignReference,
  invalidStreamIndexDetail
} from "../core/references.ts"
import { hasNul, isReservedInputPath, optionName } from "../core/validation.ts"

const RESERVED_OPTIONS = new Set([
  "i",
  "o",
  "of",
  "output_format",
  "print_format"
])

/** The service owns the input, the JSON format and stdout. */
export const probeArgs = (
  input: string,
  options?: Options
): Result.Result<ReadonlyArray<string>, CommandError> => {
  if (hasNul(input)) {
    return fail(
      new InvalidArgument({ message: "Probe input contains a NUL byte." })
    )
  }
  if (isReservedInputPath(input)) {
    return fail(
      new ReservedPath({
        path: input,
        location: PROBE,
        message: `Probe input "${input}" addresses a process-owned descriptor.`
      })
    )
  }

  let args: string[]
  try {
    // Stream references have no meaning in a probe.
    args = options?.getArgs(new CommandReferences(new Map())) ?? [
      "-show_format",
      "-show_streams"
    ]
  } catch (cause) {
    const detail = invalidStreamIndexDetail(cause)
    const message =
      detail === undefined
        ? "Failed to render probe options."
        : `Failed to render probe options: ${detail}`
    return fail(
      cause instanceof ForeignReference
        ? new ForeignReferenceReason({ message })
        : new InvalidArgument({ message }),
      cause
    )
  }

  for (const token of args) {
    if (hasNul(token))
      return fail(
        new InvalidArgument({ message: "Probe option contains a NUL byte." })
      )
    if (isReservedInputPath(token)) {
      return fail(
        new ReservedPath({
          path: token,
          location: PROBE,
          message: `Probe option "${token}" addresses a process-owned descriptor.`
        })
      )
    }
    // Inspect all tokens, like Command.compile, including raw builder args.
    const name = optionName(token)
    if (token === "--" || (name !== undefined && RESERVED_OPTIONS.has(name))) {
      return fail(
        new ReservedOption({
          option: token,
          location: PROBE,
          message: `Probe option "${token}" is managed by ffmpegu. Pass the input to probe; JSON output is collected from stdout.`
        })
      )
    }
  }

  if (options === undefined) {
    return Result.succeed(["-hide_banner", "-of", "json", ...args, "-i", input])
  }
  // The input comes first: ffprobe keeps the first positional input, so a stray
  // option value could otherwise replace it.
  return Result.succeed(["-hide_banner", "-of", "json", "-i", input, ...args])
}

const PROBE: CommandLocation = { _tag: "Probe" }

const fail = (reason: CommandErrorReason, cause?: unknown) =>
  Result.fail(new CommandError({ reason, cause }))
