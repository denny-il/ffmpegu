import * as Duration from "effect/Duration"
import { Argument } from "./core/argument.ts"

export type TimeObject = {
  hours?: number
  minutes?: number
  seconds?: number
  milliseconds?: number
}

/**
 * `never` without `Temporal` in the TypeScript lib, so that the declarations
 * still compile.
 */
export type TemporalDuration = typeof globalThis extends {
  Temporal: { Duration: new (...args: any[]) => infer T }
}
  ? T
  : never

export type DurationValue = Duration.Duration | TemporalDuration

const MS_IN_SECOND = 1_000
const MS_IN_MINUTE = 60 * MS_IN_SECOND
const MS_IN_HOUR = 60 * MS_IN_MINUTE
// Bigint keeps durations beyond 2^53 microseconds exact.
const US_IN_MS = 1_000n
const US_IN_SECOND = 1_000_000n
const US_IN_MINUTE = 60n * US_IN_SECOND
const US_IN_HOUR = 60n * US_IN_MINUTE
const NS_IN_SECOND = 1_000_000_000n
const NS_IN_MINUTE = 60n * NS_IN_SECOND
const NS_IN_HOUR = 60n * NS_IN_MINUTE
const NS_IN_DAY = 24n * NS_IN_HOUR
// FFmpeg reads at most four hour digits in `HH:MM:SS`.
const MAX_TIMESTAMP_HOURS = 9_999

export const isTimeObject = (value: unknown): value is TimeObject =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !("getArgs" in value)

// The native getter recognises Durations from other realms, and throws for
// lookalikes and proxies.
// oxlint-disable-next-line typescript/unbound-method
const temporalDurationSign = Object.getOwnPropertyDescriptor(
  Temporal.Duration.prototype,
  "sign"
)!.get!

const isTemporalDuration = (value: object): value is Temporal.Duration => {
  try {
    temporalDurationSign.call(value)
    return true
  } catch {
    return false
  }
}

// A proxy's `has` trap may throw, and builders must not.
const isEffectDuration = (value: object): value is Duration.Duration => {
  try {
    return Duration.isDuration(value)
  } catch {
    return false
  }
}

/** Must be checked before `isTimeObject`, which both kinds also satisfy. */
export const isDurationValue = (value: unknown): value is DurationValue =>
  typeof value === "object" &&
  value !== null &&
  (isTemporalDuration(value) || isEffectDuration(value))

/**
 * A number of seconds. FFmpeg's time parser rejects the exponent notation
 * JavaScript uses below 1e-6, so values below its microsecond precision are
 * truncated, like finer parts of a duration.
 */
export const secondsNumber = (value: number): number =>
  Math.abs(value) < 1e-6 ? 0 : value

type ResolvedTimeOptions<T, K extends keyof T> = {
  [P in keyof T]: P extends K
    ? Exclude<T[P], TimeObject | DurationValue> | Argument
    : T[P]
}

const timeObjectToMilliseconds = (t: TimeObject): number => {
  const parts = [
    (t.hours ?? 0) * MS_IN_HOUR,
    (t.minutes ?? 0) * MS_IN_MINUTE,
    (t.seconds ?? 0) * MS_IN_SECOND,
    t.milliseconds ?? 0
  ]
  const total = parts.reduce((sum, part) => sum + part, 0)
  // Floating point can land just below a whole millisecond (1.001 * 1000 is
  // 1000.9999999999999), which truncation alone would turn into the one before.
  // The error scales with the parts, which can be larger than their total.
  const scale = parts.reduce((sum, part) => sum + Math.abs(part), 0)
  const nearest = Math.round(total)
  return Math.trunc(
    Math.abs(total - nearest) <= scale * Number.EPSILON ? nearest : total
  )
}

// FFmpeg parses the magnitude before the sign, so -2^63 is out of range too.
const MAX_MICROSECONDS = 9_223_372_036_854_775_807n

/**
 * FFmpeg's time base; finer precision is truncated. A number is in
 * milliseconds.
 */
const toMicroseconds = (value: DurationValue | number): bigint => {
  const microseconds =
    typeof value === "number"
      ? millisecondsToMicroseconds(value)
      : durationToMicroseconds(value)
  if (microseconds > MAX_MICROSECONDS || microseconds < -MAX_MICROSECONDS) {
    throw new RangeError(
      `A time value must be within ±${MAX_MICROSECONDS} microseconds.`
    )
  }
  return microseconds
}

const millisecondsToMicroseconds = (milliseconds: number): bigint => {
  if (!Number.isFinite(milliseconds)) {
    throw new RangeError("A time object's fields must be finite numbers.")
  }
  return BigInt(milliseconds) * US_IN_MS
}

const durationToMicroseconds = (value: DurationValue): bigint => {
  if (!isTemporalDuration(value)) {
    if (!Duration.isFinite(value)) {
      throw new RangeError("A time value must be a finite Duration.")
    }
    return Duration.toNanosUnsafe(value) / 1_000n
  }
  // Copied into this realm, so that the fields below come from native getters.
  const d = Temporal.Duration.from(value)
  // Calendar units have no fixed length without a reference date.
  if (d.years !== 0 || d.months !== 0 || d.weeks !== 0) {
    throw new RangeError(
      `A Temporal.Duration time value cannot contain years, months, or weeks: ${d.toString()}`
    )
  }
  // `total()` returns a number, which rounds beyond 2^53.
  const nanoseconds =
    BigInt(d.days) * NS_IN_DAY +
    BigInt(d.hours) * NS_IN_HOUR +
    BigInt(d.minutes) * NS_IN_MINUTE +
    BigInt(d.seconds) * NS_IN_SECOND +
    BigInt(d.milliseconds) * 1_000_000n +
    BigInt(d.microseconds) * 1_000n +
    BigInt(d.nanoseconds)
  return nanoseconds / 1_000n
}

const pad = (n: bigint, length: number) => String(n).padStart(length, "0")

/** Beyond 9999 hours, decimal seconds with the same fraction. */
const formatTimestamp = (microseconds: bigint): string => {
  const sign = microseconds < 0n ? "-" : ""
  const absolute = microseconds < 0n ? -microseconds : microseconds
  const h = absolute / US_IN_HOUR
  const m = (absolute % US_IN_HOUR) / US_IN_MINUTE
  const s = (absolute % US_IN_MINUTE) / US_IN_SECOND
  const fraction = absolute % US_IN_SECOND
  const digits =
    fraction % US_IN_MS === 0n ? pad(fraction / US_IN_MS, 3) : pad(fraction, 6)
  if (h > BigInt(MAX_TIMESTAMP_HOURS)) {
    return `${sign}${absolute / US_IN_SECOND}.${digits}`
  }
  return `${sign}${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}.${digits}`
}

const formatSeconds = (microseconds: bigint): string => {
  const sign = microseconds < 0n ? "-" : ""
  const absolute = microseconds < 0n ? -microseconds : microseconds
  const fraction = pad(absolute % US_IN_SECOND, 6).replace(/0+$/, "")
  return `${sign}${absolute / US_IN_SECOND}${fraction && `.${fraction}`}`
}

/** Filters escape it like a string, but splice other arguments in unescaped. */
export class TimeArgument extends Argument {
  // Captured now, as time objects are mutable; validated when the command
  // compiles.
  private readonly value: DurationValue | number

  constructor(
    value: DurationValue | TimeObject,
    private readonly format: (microseconds: bigint) => string
  ) {
    super()
    this.value = isDurationValue(value)
      ? value
      : timeObjectToMilliseconds(value)
  }

  getArgs(): string[] {
    return [this.format(toMicroseconds(this.value))]
  }
}

export const timestampArgument = (value: DurationValue | TimeObject) =>
  new TimeArgument(value, formatTimestamp)

export const secondsArgument = (value: DurationValue | TimeObject) =>
  new TimeArgument(value, formatSeconds)

export const resolveSecondsOptions = <
  T extends Record<string, unknown>,
  K extends keyof T
>(
  options: T,
  keys: ReadonlyArray<K>
): ResolvedTimeOptions<T, K> => {
  const resolved = { ...options } as ResolvedTimeOptions<T, K>

  for (const key of keys) {
    const value = resolved[key]

    // These take seconds, not `HH:MM:SS`.
    if (isDurationValue(value) || isTimeObject(value)) {
      resolved[key] = secondsArgument(value) as ResolvedTimeOptions<T, K>[K]
    } else if (typeof value === "number") {
      resolved[key] = secondsNumber(value) as ResolvedTimeOptions<T, K>[K]
    }
  }

  return resolved
}
