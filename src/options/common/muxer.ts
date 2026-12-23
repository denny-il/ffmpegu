import type { Argument } from "../../core/argument.ts"
import { resolveSecondsOptions } from "../../utils.ts"
import { format } from "../common.ts"
import { type ArgValue, make, type Options } from "../core.ts"

/** Arrays are joined with `+`. */
export type MuxerOptionValue = ArgValue | ReadonlyArray<string>

type WithArguments<Known> = {
  [K in keyof Known]?: Known[K] | Argument
}

/**
 * `Known` keys are hints: any other key passes through as a raw value. The
 * plain signature keeps `Parameters<typeof helper>` working.
 */
export type OpenMuxerHelper<Known> = {
  <
    T extends WithArguments<Known> & {
      [K in keyof T as Exclude<K, keyof Known>]: MuxerOptionValue | undefined
    }
  >(
    options?: T
  ): Options
  (options?: WithArguments<Known>): Options
}

/**
 * Booleans render as `1`/`0`: a bare flag would take the next argument as its
 * value.
 */
export const muxerOptions = (
  name: string,
  options: Readonly<Record<string, unknown>>,
  durationKeys: ReadonlyArray<string>
) => {
  const args: Record<string, ArgValue> = {}

  for (const [key, value] of Object.entries(
    resolveSecondsOptions(options, durationKeys)
  )) {
    if (value === undefined) continue
    args[key] =
      typeof value === "boolean"
        ? value
          ? 1
          : 0
        : Array.isArray(value)
          ? value.join("+")
          : (value as ArgValue)
  }

  return make(format(name), args)
}
