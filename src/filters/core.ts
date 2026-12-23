import { Argument } from "../core/argument.ts"
import type { StreamReference, StreamTrackReference } from "../core/input.ts"
import type { References } from "../types/index.ts"
import {
  type DurationValue,
  resolveSecondsOptions,
  TimeArgument,
  type TimeObject
} from "../utils.ts"
import { Label } from "./label.ts"

export type OptionValue = string | number | boolean | Argument

/** Durations and time objects render as seconds. */
export type TimeOptionValue = OptionValue | TimeObject | DurationValue

export interface Options {
  [key: string]: OptionValue
}

export type LabelLike = string | StreamReference | StreamTrackReference | Label

export type Labels = {
  inputs?: ReadonlyArray<LabelLike>
  outputs?: ReadonlyArray<string | Label>
}

const toLabel = (value: LabelLike): Label =>
  value instanceof Label ? value : new Label(value)

// Each parsing layer trims unescaped boundary whitespace from its tokens.
const boundaryWhitespace = /^[ \t\n\r]+|[ \t\n\r]+$/g

const escapeLayer = (value: string, special: RegExp): string =>
  value
    .replace(special, "\\$&")
    .replace(boundaryWhitespace, (run) => run.replace(/./gs, "\\$&"))

/**
 * `Known` keys are hints: any other key passes through as a raw value. The
 * mapped type is needed because `Known & Options` would reject time objects on
 * known keys; the plain signature keeps `Parameters<typeof helper>` working.
 */
export type OpenHelper<Known> = {
  <
    T extends Known & {
      [K in keyof T as Exclude<K, keyof Known>]: OptionValue
    }
  >(
    options?: T,
    labels?: Labels
  ): Filter
  (options?: Known, labels?: Labels): Filter
}

/** `[inputs]name=options[outputs]` in FFmpeg's filtergraph syntax. */
export class Filter extends Argument {
  protected readonly options: Readonly<Options>
  protected readonly inputs: ReadonlyArray<Label>
  protected readonly outputs: ReadonlyArray<Label>

  constructor(
    protected readonly name: string,
    options: Readonly<Options> = {},
    labels: Labels = {}
  ) {
    super()
    this.options = { ...options }
    this.inputs = (labels.inputs ?? []).map(toLabel)
    this.outputs = (labels.outputs ?? []).map(toLabel)
  }

  getArgs(refs: References): string[] {
    const filterParts: string[] = []

    if (this.inputs.length > 0) {
      filterParts.push(
        this.inputs.map((input) => `[${input.getLabel(refs)}]`).join("")
      )
    }

    filterParts.push(this.name)

    const optionStrings = this.buildOptions(refs)
    if (optionStrings.length > 0) {
      filterParts.push(`=${optionStrings.join(":")}`)
    }

    if (this.outputs.length > 0) {
      filterParts.push(
        this.outputs.map((output) => `[${output.getLabel(refs)}]`).join("")
      )
    }

    return [filterParts.join("")]
  }

  protected buildOptions(refs: References): string[] {
    const options: string[] = []

    for (const [key, value] of Object.entries(this.options)) {
      if (value === undefined) continue
      if (value instanceof TimeArgument) {
        // A timestamp's colons would otherwise split the option.
        options.push(`${key}=${this.escapeFilterValue(value.getArgs()[0]!)}`)
      } else if (value instanceof Argument) {
        // Raw fragments, spliced in unescaped.
        const args = value.getArgs(refs)
        options.push(`${key}=${args.join(":")}`)
      } else if (typeof value === "boolean") {
        // FFmpeg parses a bare key as a positional value.
        options.push(`${key}=${value ? 1 : 0}`)
      } else if (typeof value === "object" || typeof value === "function") {
        // For example a Duration on a key that is not a known time key; FFmpeg
        // would misread its string form.
        throw new TypeError(
          `Filter option "${key}" must be a string, number, boolean or ffmpegu argument`
        )
      } else {
        options.push(`${key}=${this.escapeFilterValue(String(value))}`)
      }
    }

    return options
  }

  protected escapeFilterValue(value: string): string {
    // FFmpeg parses the graph first, then each option value, so both layers are
    // escaped. No shell is involved.
    return escapeLayer(escapeLayer(value, /[\\':]/g), /[\\'[\],;]/g)
  }
}

export const make = (
  name: string,
  options?: Options,
  labels?: Labels
): Filter => new Filter(name, options, labels)

export const helper =
  <Known extends object>(
    name: string,
    timeKeys?: ReadonlyArray<keyof Known & string>
  ): OpenHelper<Known> =>
  (options: Known = {} as Known, labels?: Labels) =>
    new Filter(
      name,
      (timeKeys
        ? resolveSecondsOptions(options as Record<string, unknown>, timeKeys)
        : options) as Options,
      labels
    )
