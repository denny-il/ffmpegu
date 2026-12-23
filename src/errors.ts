import { Schema } from "effect"

export const CommandLocation = Schema.Union([
  Schema.TaggedStruct("Global", {}),
  Schema.TaggedStruct("Input", { index: Schema.Int }),
  Schema.TaggedStruct("Output", { index: Schema.Int }),
  Schema.TaggedStruct("Probe", {})
])
export type CommandLocation = typeof CommandLocation.Type

// Messages are written where a reason is detected, since they carry the remedy
// for that call site.

export class DuplicateInput extends Schema.TaggedClass<DuplicateInput>()(
  "DuplicateInput",
  {
    index: Schema.Int,
    firstIndex: Schema.Int,
    message: Schema.String
  }
) {}

export class DuplicateOutput extends Schema.TaggedClass<DuplicateOutput>()(
  "DuplicateOutput",
  {
    index: Schema.Int,
    firstIndex: Schema.Int,
    message: Schema.String
  }
) {}

/** A stream reference points to an input outside the command. */
export class ForeignReference extends Schema.TaggedClass<ForeignReference>()(
  "ForeignReference",
  { message: Schema.String }
) {}

/** A path or option value addresses a descriptor owned by ffmpegu. */
export class ReservedPath extends Schema.TaggedClass<ReservedPath>()(
  "ReservedPath",
  {
    path: Schema.String,
    location: CommandLocation,
    message: Schema.String
  }
) {}

/** An option managed by ffmpegu was set. */
export class ReservedOption extends Schema.TaggedClass<ReservedOption>()(
  "ReservedOption",
  {
    option: Schema.String,
    location: CommandLocation,
    message: Schema.String
  }
) {}

/**
 * Any other invalid value. If a builder failed to render, its error is the
 * `cause` of the {@link CommandError}.
 */
export class InvalidArgument extends Schema.TaggedClass<InvalidArgument>()(
  "InvalidArgument",
  { message: Schema.String }
) {}

/**
 * An `Output.toStream(...options)` output does not fit how the command runs:
 * `FFmpeg.run` accepts none, `FFmpeg.stream` one, and `running.read` reads each
 * once.
 */
export class StreamOutput extends Schema.TaggedClass<StreamOutput>()(
  "StreamOutput",
  {
    /** Number of caller-read outputs in the command. */
    count: Schema.Int,
    message: Schema.String
  }
) {}

export type CommandErrorReason =
  | DuplicateInput
  | DuplicateOutput
  | ForeignReference
  | ReservedPath
  | ReservedOption
  | InvalidArgument
  | StreamOutput

/** Handle a single reason with `Effect.catchReason("CommandError", tag, f)`. */
export class CommandError extends Schema.TaggedError<CommandError>()(
  "CommandError",
  {
    reason: Schema.Union([
      DuplicateInput,
      DuplicateOutput,
      ForeignReference,
      ReservedPath,
      ReservedOption,
      InvalidArgument,
      StreamOutput
    ]),
    cause: Schema.optional(Schema.Defect())
  }
) {
  // An own property rather than a getter, here and below, so that `toJSON` and
  // `stack` include it.
  override readonly message: string = this.reason.message
}

export class SpawnError extends Schema.TaggedError<SpawnError>()("SpawnError", {
  binary: Schema.String,
  cause: Schema.Defect()
}) {
  override readonly message: string = `Failed to spawn ${this.binary}`
}

/**
 * `exitCode` is `null` after termination by a signal; `cause` then describes
 * it.
 *
 * The message names only the file name of `binary`, as tracing exports messages
 * and a path can reveal more.
 */
export class ExitError extends Schema.TaggedError<ExitError>()("ExitError", {
  binary: Schema.optional(Schema.String),
  exitCode: Schema.NullOr(Schema.Number),
  stderr: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  override readonly message: string = (() => {
    const status =
      this.exitCode === null
        ? "without an exit code"
        : `with exit code ${this.exitCode}`
    const name =
      this.binary === undefined
        ? "Process"
        : this.binary.slice(this.binary.lastIndexOf("/") + 1)
    return this.stderr.length > 0
      ? `${name} exited ${status}: ${this.stderr}`
      : `${name} exited ${status}`
  })()
}

/**
 * A library-owned pipe failed. Errors of caller streams and sinks are never
 * wrapped in it.
 */
export class PipeError extends Schema.TaggedError<PipeError>()("PipeError", {
  fd: Schema.Number,
  direction: Schema.Literals(["input", "output"]),
  cause: Schema.Defect()
}) {
  override readonly message: string = `Failed to ${this.direction === "input" ? "write to" : "read from"} fd ${this.fd}`
}

export class SinkEndedEarly extends Schema.TaggedClass<SinkEndedEarly>()(
  "SinkEndedEarly",
  { fd: Schema.Number }
) {
  get message() {
    return `Output sink for fd ${this.fd} completed before the end of the output stream`
  }
}

export class ReaderStoppedEarly extends Schema.TaggedClass<ReaderStoppedEarly>()(
  "ReaderStoppedEarly",
  { fd: Schema.Number }
) {
  get message() {
    return `The reader of the output on fd ${this.fd} stopped before the end of the output stream`
  }
}

export class StreamReadTwice extends Schema.TaggedClass<StreamReadTwice>()(
  "StreamReadTwice",
  { fd: Schema.Number }
) {
  get message() {
    return `The stream of the output on fd ${this.fd} was read more than once; its bytes cannot be replayed. Retry the whole run instead.`
  }
}

export class OutputError extends Schema.TaggedError<OutputError>()(
  "OutputError",
  {
    reason: Schema.Union([SinkEndedEarly, ReaderStoppedEarly, StreamReadTwice])
  }
) {
  override readonly message: string = this.reason.message
}

export class ProbeOutputError extends Schema.TaggedError<ProbeOutputError>()(
  "ProbeOutputError",
  {
    maxOutputBytes: Schema.Number
  }
) {
  override readonly message: string = `ffprobe output exceeded ${this.maxOutputBytes} bytes`
}

export class ProbeDecodeError extends Schema.TaggedError<ProbeDecodeError>()(
  "ProbeDecodeError",
  {
    message: Schema.String,
    cause: Schema.Defect()
  }
) {}

export type FFmpegError =
  | CommandError
  | SpawnError
  | ExitError
  | PipeError
  | OutputError

export type ProbeError =
  | CommandError
  | SpawnError
  | ExitError
  | PipeError
  | ProbeOutputError
  | ProbeDecodeError
