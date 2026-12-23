import * as ByteSize from "effect/ByteSize"
import * as Cause from "effect/Cause"
import * as Config from "effect/Config"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as PlatformError from "effect/PlatformError"
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner"
import * as Schema from "effect/Schema"
import * as SchemaIssue from "effect/SchemaIssue"
import * as Stream from "effect/Stream"
import { PipeError } from "../errors.ts"
import { ByteTail } from "./diagnostics.ts"

export const DEFAULT_FORCE_KILL_AFTER = "5 seconds"
export const DEFAULT_STDERR_TAIL_BYTES = 64 * 1024

export interface ProcessExit {
  /** `null` when the process was terminated by a signal. */
  readonly exitCode: number | null
  readonly cause?: unknown
  readonly reasons: ReadonlyArray<Cause.Die>
}

/**
 * The platform fails `exitCode` after a signal; that becomes a `null` exit
 * code.
 */
export const awaitExit = (
  handle: ChildProcessHandle
): Effect.Effect<ProcessExit> =>
  handle.exitCode.pipe(
    Effect.map((exitCode): ProcessExit => ({ exitCode, reasons: [] })),
    Effect.catchCause((cause) => {
      const failure = cause.reasons.find(Cause.isFailReason)
      if (failure === undefined)
        return Effect.failCause(cause as Cause.Cause<never>)
      return Effect.succeed<ProcessExit>({
        exitCode: null,
        cause: failure.error,
        reasons: cause.reasons.filter(Cause.isDieReason)
      })
    })
  )

/**
 * Never waits for an exit code and never fails: tracing must not delay or
 * change the outcome.
 */
export const annotateExitCode = (
  handle: ChildProcessHandle
): Effect.Effect<void> =>
  Effect.gen(function* () {
    // Started immediately, so that a known exit code is read synchronously.
    const reader = yield* Effect.forkDetach(handle.exitCode, {
      startImmediately: true
    })
    const exit = reader.pollUnsafe()
    if (exit === undefined) {
      reader.interruptUnsafe()
      return
    }
    if (Exit.isSuccess(exit)) {
      yield* Effect.annotateCurrentSpan("process.exit.code", exit.value)
    }
  }).pipe(Effect.ignoreCause)

export const drainToTail = (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  fd: number,
  tail: ByteTail
): Effect.Effect<void, PipeError> =>
  stream.pipe(
    mapStreamErrors(
      (cause) => new PipeError({ fd, direction: "output", cause })
    ),
    Stream.runForEach((chunk) => Effect.sync(() => tail.push(chunk)))
  )

const EXPECTED_CLOSE_CODES: ReadonlySet<unknown> = new Set([
  "EPIPE",
  "ECONNRESET",
  // macOS can report a disconnected child-process socket as ENOTCONN.
  "ENOTCONN",
  "ERR_STREAM_DESTROYED",
  // The descriptor closed without an error of its own during a write.
  "ERR_STREAM_PREMATURE_CLOSE"
])

/**
 * The process closed its end, which is normal when ffmpeg stops reading early
 * (`-t`, `-frames`).
 */
export const isClosedByReader = (error: unknown): boolean => {
  if (!PlatformError.isPlatformError(error)) return false
  const original = error.reason.cause
  return (
    typeof original === "object" &&
    original !== null &&
    "code" in original &&
    EXPECTED_CLOSE_CODES.has(original.code)
  )
}

/**
 * For span attributes: a configured path can reveal more than the executable.
 */
export const executableName = (binary: string): string =>
  binary.slice(binary.lastIndexOf("/") + 1)

export class InvalidOption {
  readonly _tag = "InvalidOption"
  constructor(
    readonly option: string,
    readonly value: unknown,
    readonly expected: string
  ) {}
  get message(): string {
    return `${this.option} must be ${this.expected}, got: ${String(this.value)}`
  }
}

export const byteLimit = (
  name: string,
  value: ByteSize.Input | undefined,
  fallback: number
): Effect.Effect<number, InvalidOption> => {
  if (value === undefined) return Effect.succeed(fallback)
  const limit = Option.flatMap(ByteSize.fromInput(value), ByteSize.toNumber)
  return Option.isSome(limit)
    ? Effect.succeed(limit.value)
    : Effect.fail(
        new InvalidOption(
          name,
          value,
          "a non-negative safe integer or byte size"
        )
      )
}

const NANOS_PER_UNIT = {
  weeks: 604_800e9,
  days: 86_400e9,
  hours: 3_600e9,
  minutes: 60e9,
  seconds: 1e9,
  milliseconds: 1e6,
  microseconds: 1e3,
  nanoseconds: 1
} as const

// `Duration.fromInput` reads NaN as zero and sums the parts of a tuple or
// object in floating point, where parts can cancel out or get lost. So no part
// may be negative or NaN, and the total must be a safe integer of nanoseconds.
const isSafeInput = (input: Duration.Input): boolean => {
  switch (typeof input) {
    case "number":
      return input >= 0
    case "bigint":
      return input >= 0n
    case "string":
      // Parsing could underflow to `-0`, so even `"-0 seconds"` is rejected.
      return !input.startsWith("-")
  }
  if (Duration.isDuration(input)) return !Duration.isNegative(input)
  const parts: ReadonlyArray<readonly [unknown, number]> = Array.isArray(input)
    ? [
        [input[0], 1e9],
        [input[1], 1]
      ]
    : Object.entries(NANOS_PER_UNIT).map(([field, nanos]) => [
        (input as Record<string, unknown>)[field],
        nanos
      ])
  let total = 0
  for (const [value, nanos] of parts) {
    if (value === undefined) continue
    if (typeof value !== "number" || !(value >= 0)) return false
    total += value * nanos
  }
  return total <= Number.MAX_SAFE_INTEGER
}

export const durationOption = (
  name: string,
  value: Duration.Input | undefined,
  fallback: Duration.Input
): Effect.Effect<Duration.Duration, InvalidOption> => {
  const input = value ?? fallback
  const duration = isSafeInput(input)
    ? Duration.fromInput(input)
    : Option.none()
  return Option.isSome(duration)
    ? Effect.succeed(duration.value)
    : Effect.fail(new InvalidOption(name, value, "a non-negative duration"))
}

export const orDieInvalid = <A, R>(
  self: Effect.Effect<A, InvalidOption, R>
): Effect.Effect<A, never, R> =>
  Effect.catch(self, (invalid) =>
    Effect.die(new Cause.IllegalArgumentError(invalid.message))
  )

// `Config.unwrap` treats an `undefined` record field as a nested record and
// throws, so such fields are dropped: they mean an omitted option.
const omitUndefined = <Options>(
  options: Config.Wrap<Options>
): Config.Wrap<Options> =>
  Config.isConfig(options)
    ? options
    : (Object.fromEntries(
        Object.entries(options).filter(([, field]) => field !== undefined)
      ) as unknown as Config.Wrap<Options>)

export const validatedConfig = <Options, Settings>(
  options: Config.Wrap<Options>,
  validate: (options: Options) => Effect.Effect<Settings, InvalidOption>
): Config.Config<Settings> =>
  Config.mapEffect(Config.unwrap(omitUndefined(options)), (unwrapped) =>
    Effect.mapError(
      validate(unwrapped),
      (invalid) =>
        new Config.ConfigError(
          new Schema.SchemaError(
            new SchemaIssue.Pointer(
              [invalid.option],
              new SchemaIssue.InvalidValue({ message: invalid.message })
            )
          )
        )
    )
  )

/** Unlike `Stream.mapError`, keeps every reason of a composite cause. */
export const mapStreamErrors =
  <E, E2>(f: (error: E) => E2) =>
  <A, R>(self: Stream.Stream<A, E, R>): Stream.Stream<A, E2, R> =>
    Stream.catchCause(self, (cause) => Stream.failCause(Cause.map(cause, f)))

export const mapEffectErrors =
  <E, E2>(f: (error: E) => E2) =>
  <A, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E2, R> =>
    Effect.catchCause(self, (cause) => Effect.failCause(Cause.map(cause, f)))

export const settle = <A, E>(
  fiber: Fiber.Fiber<A, E>
): Effect.Effect<Exit.Exit<A, E>> =>
  Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))

/** All at once: their finalizers may wait for each other. */
export const settleAll = <A, E>(
  fibers: ReadonlyArray<Fiber.Fiber<A, E>>
): Effect.Effect<Array<Exit.Exit<A, E>>> =>
  Fiber.interruptAll(fibers).pipe(Effect.andThen(Fiber.awaitAll(fibers)))

/**
 * Leaves out interruptions: once fibers are settled, they are the supervisor's
 * own.
 */
export const failureReasons = <E>(
  exit: Exit.Exit<unknown, E>
): ReadonlyArray<Cause.Reason<E>> =>
  Exit.isSuccess(exit)
    ? []
    : exit.cause.reasons.filter((reason) => !Cause.isInterruptReason(reason))

const sameReason = (a: Cause.Reason<unknown>, b: Cause.Reason<unknown>) =>
  a._tag === "Fail"
    ? b._tag === "Fail" && a.error === b.error
    : a._tag === "Die"
      ? b._tag === "Die" && a.defect === b.defect
      : a._tag === b._tag

/** A reason can be observed both directly and through a settled fiber. */
export const uniqueReasons = <E>(
  reasons: ReadonlyArray<Cause.Reason<E>>
): Array<Cause.Reason<E>> =>
  reasons.reduce<Array<Cause.Reason<E>>>(
    (unique, reason) =>
      unique.some((known) => sameReason(known, reason))
        ? unique
        : [...unique, reason],
    []
  )
