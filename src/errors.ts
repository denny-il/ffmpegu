import { Schema } from "effect"

/**
 * Part of a command a rejected value belongs to: the global options, the
 * input or output at `index` (its path or options), or an FFprobe invocation
 * (its input or options).
 */
export const CommandLocation = Schema.Union([
  Schema.TaggedStruct("Global", {}),
  Schema.TaggedStruct("Input", { index: Schema.Int }),
  Schema.TaggedStruct("Output", { index: Schema.Int }),
  Schema.TaggedStruct("Probe", {})
])
export type CommandLocation = typeof CommandLocation.Type

// Reasons keep the message written where they are detected, since it carries
// the remedy for that call site; the other fields are for programmatic use.

/** An input object appears more than once in a command. */
export class DuplicateInput extends Schema.TaggedClass<DuplicateInput>()(
  "DuplicateInput",
  {
    index: Schema.Int,
    /** Position of the first occurrence. */
    firstIndex: Schema.Int,
    message: Schema.String
  }
) {}

/** An output object appears more than once in a command. */
export class DuplicateOutput extends Schema.TaggedClass<DuplicateOutput>()(
  "DuplicateOutput",
  {
    index: Schema.Int,
    /** Position of the first occurrence. */
    firstIndex: Schema.Int,
    message: Schema.String
  }
) {}

/** A stream reference points to an input that is not part of the command. */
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

/** An option managed by ffmpegu is set by the caller. */
export class ReservedOption extends Schema.TaggedClass<ReservedOption>()(
  "ReservedOption",
  {
    /** The option as given, including any stream specifier. */
    option: Schema.String,
    location: CommandLocation,
    message: Schema.String
  }
) {}

/**
 * Any other invalid value, including a builder that failed to render; the
 * failure is then the `cause` of the {@link CommandError}.
 */
export class InvalidArgument extends Schema.TaggedClass<InvalidArgument>()(
  "InvalidArgument",
  { message: Schema.String }
) {}

/**
 * The command's caller-read outputs (`Output.toStream(...options)`) do not fit
 * how it is run: `FFmpeg.run` accepts none, `FFmpeg.stream` only the one it
 * reads, and `running.read` reads each output of its command once.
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

/**
 * The command cannot be compiled into a safe ffmpeg or ffprobe invocation.
 * Handle a single reason with `Effect.catchReason("CommandError", tag, f)`.
 */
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
  // An own property rather than a getter so `toJSON` and `stack` include it.
  // Field initializers run after `super`, once `reason` is assigned.
  override readonly message: string = this.reason.message
}

/**
 * The binary could not be started (missing, not executable, bad cwd, ...).
 */
export class SpawnError extends Schema.TaggedError<SpawnError>()("SpawnError", {
  binary: Schema.String,
  cause: Schema.Defect()
}) {
  // See `CommandError.message`.
  override readonly message: string = `Failed to spawn ${this.binary}`
}

/**
 * The process exited unsuccessfully.
 *
 * `binary` is the configured executable, as in {@link SpawnError}, so a
 * workflow running both ffprobe and ffmpeg can tell which one failed. The
 * runners always set it; it is optional only so that errors constructed
 * elsewhere (e.g. in mocks) without it stay valid. The message names only
 * the executable's file name: tracing exports error messages, and a
 * configured path can reveal more than the executable.
 * `exitCode` is `null` when the process did not report an exit code, which
 * happens when it was terminated by a signal; `cause` then carries the
 * platform error describing the termination.
 */
export class ExitError extends Schema.TaggedError<ExitError>()("ExitError", {
  binary: Schema.optional(Schema.String),
  exitCode: Schema.NullOr(Schema.Number),
  stderr: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  // See `CommandError.message`.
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
 * A library-owned pipe (media file descriptor, stderr or progress) failed.
 * Errors raised by caller-provided streams or sinks are never wrapped in this
 * error; they surface unchanged.
 */
export class PipeError extends Schema.TaggedError<PipeError>()("PipeError", {
  fd: Schema.Number,
  direction: Schema.Literals(["input", "output"]),
  cause: Schema.Defect()
}) {
  // See `CommandError.message`.
  override readonly message: string = `Failed to ${this.direction === "input" ? "write to" : "read from"} fd ${this.fd}`
}

/** The sink or function of the output on `fd` completed before its end. */
export class SinkEndedEarly extends Schema.TaggedClass<SinkEndedEarly>()(
  "SinkEndedEarly",
  { fd: Schema.Number }
) {
  get message() {
    return `Output sink for fd ${this.fd} completed before the end of the output stream`
  }
}

/**
 * The reader of the caller-read output on `fd` (`running.read`) stopped
 * before the end of its stream.
 */
export class ReaderStoppedEarly extends Schema.TaggedClass<ReaderStoppedEarly>()(
  "ReaderStoppedEarly",
  { fd: Schema.Number }
) {
  get message() {
    return `The reader of the output on fd ${this.fd} stopped before the end of the output stream`
  }
}

/**
 * The function of the output on `fd` ran its stream more than once, e.g. by
 * retrying. The bytes already read are gone, so a second read has a gap.
 */
export class StreamReadTwice extends Schema.TaggedClass<StreamReadTwice>()(
  "StreamReadTwice",
  { fd: Schema.Number }
) {
  get message() {
    return `The stream of the output on fd ${this.fd} was read more than once; its bytes cannot be replayed. Retry the whole run instead.`
  }
}

/** A consumer of an output did not read the whole output exactly once. */
export class OutputError extends Schema.TaggedError<OutputError>()(
  "OutputError",
  {
    reason: Schema.Union([SinkEndedEarly, ReaderStoppedEarly, StreamReadTwice])
  }
) {
  // See `CommandError.message`.
  override readonly message: string = this.reason.message
}

/**
 * ffprobe wrote more to stdout than the configured limit.
 */
export class ProbeOutputError extends Schema.TaggedError<ProbeOutputError>()(
  "ProbeOutputError",
  {
    maxOutputBytes: Schema.Number
  }
) {
  // See `CommandError.message`.
  override readonly message: string = `ffprobe output exceeded ${this.maxOutputBytes} bytes`
}

/**
 * ffprobe output is not valid JSON or does not match the expected shape.
 */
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
