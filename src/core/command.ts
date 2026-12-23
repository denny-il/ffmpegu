import { dual } from "effect/Function"
import * as Pipeable from "effect/Pipeable"
import * as Result from "effect/Result"
import type * as Sink from "effect/Sink"
import type * as Stream from "effect/Stream"
import {
  CommandError,
  type CommandErrorReason,
  type CommandLocation,
  DuplicateInput,
  DuplicateOutput,
  ForeignReference as ForeignReferenceReason,
  InvalidArgument,
  ReservedOption,
  ReservedPath
} from "../errors.ts"
import { type Arg, fromArgs, Options } from "../options/core.ts"
import type { Input } from "./input.ts"
import {
  type Output,
  type ReadableOutput,
  STREAM_DESTINATION,
  type StreamConsumer
} from "./output.ts"
import {
  CommandReferences,
  ForeignReference,
  invalidStreamIndexDetail
} from "./references.ts"
import {
  hasNul,
  isDescriptorPath,
  isReservedInputPath,
  optionName
} from "./validation.ts"

/** File descriptor reserved for `-progress`; set up only when progress is requested. */
export const PROGRESS_FD = 3
/** First file descriptor assigned to stream inputs and piped outputs. */
export const FIRST_STREAM_FD = 4

export interface CompiledInputStream<E, R> {
  readonly fd: number
  readonly source: Stream.Stream<Uint8Array, E, R>
}

/** A sink or function output. */
export interface CompiledOutputStream<E, R> {
  readonly fd: number
  readonly sink: Sink.Sink<void, Uint8Array, never, E, R> | StreamConsumer<E, R>
}

/** An `Output.toStream(...options)` output, read by the caller. */
export interface CompiledReadOutput {
  readonly fd: number
  /** The output value, which `running.read` looks the descriptor up by. */
  readonly output: ReadableOutput
}

/**
 * Deterministic execution plan of a command. `args` reference stream inputs
 * and piped outputs as `pipe:<fd>`; the runner owns those descriptors.
 */
export interface CompiledCommand<E, R> {
  readonly args: ReadonlyArray<string>
  readonly inputStreams: ReadonlyArray<CompiledInputStream<E, R>>
  /** Sink and function outputs. */
  readonly outputStreams: ReadonlyArray<CompiledOutputStream<E, R>>
  /** Outputs read by the caller, in output order. */
  readonly readOutputs: ReadonlyArray<CompiledReadOutput>
}

type ValidInput = Input<unknown, unknown>
type ValidOutput = Output<unknown, unknown>

// Constraints of `make` that do not mention `E`/`R`: `new Input(path)`
// has no argument to infer them from and would otherwise adopt them from its
// contextual type, i.e. `any` from `Input<any, any>`. `ValidElements`
// checks sources and destinations once the arrays are inferred.
type InputLike = Omit<ValidInput, "source"> & { readonly source: unknown }
type OutputLike = Omit<ValidOutput, "destination"> & {
  readonly destination: unknown
}
type ValidElements<I, O> = ([I] extends [ReadonlyArray<ValidInput>]
  ? unknown
  : { readonly inputs?: ReadonlyArray<ValidInput> | undefined }) &
  ([O] extends [ReadonlyArray<ValidOutput>]
    ? unknown
    : { readonly outputs?: ReadonlyArray<ValidOutput> | undefined })

type InputError<I> = I extends Input<infer E, infer _R> ? E : never
type InputContext<I> = I extends Input<infer _E, infer R> ? R : never
type OutputError<O> = O extends Output<infer E, infer _R> ? E : never
type OutputContext<O> = O extends Output<infer _E, infer R> ? R : never
export interface CommandOptions<E, R> {
  /** Global options: a bundle or any single option form. */
  readonly global?: Arg | undefined
  readonly inputs?: ReadonlyArray<Input<E, R>> | undefined
  readonly outputs?: ReadonlyArray<Output<E, R>> | undefined
}

/**
 * Immutable description of an ffmpeg invocation:
 * `[global options] ([input options] -i input)* ([output options] output)*`.
 *
 * `E` and `R` are the unions of the error and requirement types of all stream
 * inputs and of all sink and function outputs.
 *
 * Pipeable: `withGlobal`, `withInput` and `withOutput` are also available as
 * data-first or data-last statics, e.g.
 * `command.pipe(Command.withOutput(output))`.
 */
export class Command<E = never, R = never> extends Pipeable.Class {
  readonly global: Options | undefined
  readonly inputs: ReadonlyArray<Input<E, R>>
  readonly outputs: ReadonlyArray<Output<E, R>>

  constructor(options: CommandOptions<E, R> = {}) {
    super()
    this.global = fromArgs([options.global])
    this.inputs = [...(options.inputs ?? [])]
    this.outputs = [...(options.outputs ?? [])]
  }

  /**
   * Create a command, inferring `E`/`R` as the union over all inputs and
   * outputs, including heterogeneous arrays.
   */
  static make<
    const I extends ReadonlyArray<InputLike> = readonly [],
    const O extends ReadonlyArray<OutputLike> = readonly []
  >(
    options?: {
      readonly global?: Arg | undefined
      readonly inputs?: I | undefined
      readonly outputs?: O | undefined
    } & ValidElements<I, O>
  ): Command<
    InputError<I[number]> | OutputError<O[number]>,
    InputContext<I[number]> | OutputContext<O[number]>
  > {
    // `ValidElements` has checked the inferred elements; see `InputLike`.
    return new Command(options as CommandOptions<any, any>)
  }

  /** Data-first or data-last {@link Command.prototype.withGlobal}. */
  static withGlobal: {
    (options: Arg): <E, R>(self: Command<E, R>) => Command<E, R>
    <E, R>(self: Command<E, R>, options: Arg): Command<E, R>
  } = dual(2, <E, R>(self: Command<E, R>, options: Arg) =>
    self.withGlobal(options)
  )

  /** Data-first or data-last {@link Command.prototype.withInput}. */
  static withInput: {
    <E2, R2>(
      input: Input<E2, R2>
    ): <E, R>(self: Command<E, R>) => Command<E | E2, R | R2>
    <E, R, E2, R2>(
      self: Command<E, R>,
      input: Input<E2, R2>
    ): Command<E | E2, R | R2>
  } = dual(2, <E, R, E2, R2>(self: Command<E, R>, input: Input<E2, R2>) =>
    self.withInput(input)
  )

  /** Data-first or data-last {@link Command.prototype.withOutput}. */
  static withOutput: {
    <E2, R2>(
      output: Output<E2, R2>
    ): <E, R>(self: Command<E, R>) => Command<E | E2, R | R2>
    <E, R, E2, R2>(
      self: Command<E, R>,
      output: Output<E2, R2>
    ): Command<E | E2, R | R2>
  } = dual(2, <E, R, E2, R2>(self: Command<E, R>, output: Output<E2, R2>) =>
    self.withOutput(output)
  )

  /** Append global options to those the command already has. */
  withGlobal(options: Arg): Command<E, R> {
    return new Command<E, R>({
      inputs: this.inputs,
      outputs: this.outputs,
      global: this.global ? new Options([this.global, options]) : options
    })
  }

  withInput<E2, R2>(input: Input<E2, R2>): Command<E | E2, R | R2> {
    return new Command<E | E2, R | R2>({
      global: this.global,
      inputs: [...this.inputs, input],
      outputs: this.outputs
    })
  }

  withOutput<E2, R2>(output: Output<E2, R2>): Command<E | E2, R | R2> {
    return new Command<E | E2, R | R2>({
      global: this.global,
      inputs: this.inputs,
      outputs: [...this.outputs, output]
    })
  }

  /**
   * Validate and render the command. Pure: no resources are created and
   * stream sources/sinks are not touched.
   */
  compile(): Result.Result<CompiledCommand<E, R>, CommandError> {
    const indices = new Map<object, number>()
    for (const [index, input] of this.inputs.entries()) {
      const firstIndex = indices.get(input)
      if (firstIndex !== undefined) {
        return fail(
          new DuplicateInput({
            index,
            firstIndex,
            message: `Input[${index}] is already part of the command as Input[${firstIndex}]. Create a separate input instead.`
          })
        )
      }
      indices.set(input, index)
    }

    const outputs = new Map<object, number>()
    for (const [index, output] of this.outputs.entries()) {
      const firstIndex = outputs.get(output)
      if (firstIndex !== undefined) {
        return fail(
          new DuplicateOutput({
            index,
            firstIndex,
            message: `Output[${index}] is already part of the command as Output[${firstIndex}]. Create a separate output instead.`
          })
        )
      }
      outputs.set(output, index)
    }

    const refs = new CommandReferences(indices)
    const args: string[] = []
    const inputStreams: Array<CompiledInputStream<E, R>> = []
    const outputStreams: Array<CompiledOutputStream<E, R>> = []
    const readOutputs: Array<CompiledReadOutput> = []
    let fd = FIRST_STREAM_FD

    try {
      if (this.global) {
        const error = pushOptions(args, this.global, refs, GLOBAL)
        if (error) return Result.fail(error)
      }

      for (const [index, input] of this.inputs.entries()) {
        const at: CommandLocation = { _tag: "Input", index }
        if (input.options) {
          const error = pushOptions(args, input.options, refs, at)
          if (error) return Result.fail(error)
        }
        if (typeof input.source === "string") {
          const error = validateInputPath(input.source, at)
          if (error) return Result.fail(error)
          args.push("-i", input.source)
        } else {
          inputStreams.push({ fd, source: input.source })
          args.push("-i", `pipe:${fd++}`)
        }
      }

      for (const [index, output] of this.outputs.entries()) {
        const at: CommandLocation = { _tag: "Output", index }
        if (output.options) {
          const error = pushOptions(args, output.options, refs, at)
          if (error) return Result.fail(error)
        }
        if (typeof output.destination === "string") {
          const error = validateOutputPath(output.destination, at)
          if (error) return Result.fail(error)
          args.push(output.destination)
        } else if (output.destination === STREAM_DESTINATION) {
          readOutputs.push({ fd, output: output as ReadableOutput })
          args.push(`pipe:${fd++}`)
        } else {
          outputStreams.push({ fd, sink: output.destination })
          args.push(`pipe:${fd++}`)
        }
      }
    } catch (cause) {
      if (cause instanceof ForeignReference) {
        return fail(
          new ForeignReferenceReason({
            message:
              "A stream reference points to an input that is not part of the command. Add the input to the command or reference one of its inputs."
          }),
          cause
        )
      }
      const detail = invalidStreamIndexDetail(cause)
      return fail(
        new InvalidArgument({
          message:
            detail === undefined
              ? "Failed to render command arguments"
              : `Failed to render command arguments: ${detail}`
        }),
        cause
      )
    }

    return Result.succeed({
      args,
      inputStreams,
      outputStreams,
      readOutputs
    })
  }

  /** Compiled argv of the command without runner-owned flags. */
  toArgs(): Result.Result<ReadonlyArray<string>, CommandError> {
    return Result.map(this.compile(), (compiled) => compiled.args)
  }
}

const fail = (reason: CommandErrorReason, cause?: unknown) =>
  Result.fail(new CommandError({ reason, cause }))

const GLOBAL: CommandLocation = { _tag: "Global" }

const describeLocation = (location: CommandLocation) =>
  location._tag === "Input" || location._tag === "Output"
    ? `${location._tag}[${location.index}]`
    : location._tag.toLowerCase()

const describeOptions = (location: CommandLocation) =>
  `${describeLocation(location)} options`

const reservedPath = (location: CommandLocation, what: string, path: string) =>
  new CommandError({
    reason: new ReservedPath({
      path,
      location,
      message: `${what} uses "${path}", which addresses a file descriptor owned by ffmpegu. Use Input.fromStream/Output.toSink/Output.toStream for piped data.`
    })
  })

/**
 * Options owned by the compiler and runner, with the hint shown when a user
 * option sets them:
 * - `-i` declares an input; inputs added outside `inputs` would shift the
 *   positional indices that stream references resolve to.
 * - `-progress` would redirect the progress report away from the runner.
 * - `-stdin` would re-enable interaction on a stdin the runner does not
 *   provide.
 */
const ENGINE_OPTIONS: ReadonlyMap<string, string> = new Map([
  ["i", "Declare inputs with Input.fromFile or Input.fromStream."],
  ["progress", "Use onProgress or the progress of FFmpeg.start instead."],
  ["stdin", "The runner never provides stdin."]
])

// The value is left out of the message: it may be a credential.
const nulByte = (what: string) =>
  new CommandError({
    reason: new InvalidArgument({ message: `${what} contains a NUL byte.` })
  })

function pushOptions(
  args: string[],
  options: Options,
  refs: CommandReferences,
  location: CommandLocation
): CommandError | undefined {
  const what = describeOptions(location)
  const rendered = options.getArgs(refs)
  for (const token of rendered) {
    if (hasNul(token)) return nulByte(`One of the ${what}`)
    if (isDescriptorPath(token)) return reservedPath(location, what, token)
    const name = optionName(token)
    const hint = name === undefined ? undefined : ENGINE_OPTIONS.get(name)
    if (hint !== undefined) {
      return new CommandError({
        reason: new ReservedOption({
          option: token,
          location,
          message: `${what} set "${token}", which is managed by ffmpegu. ${hint}`
        })
      })
    }
  }
  args.push(...rendered)
  return undefined
}

function validateInputPath(path: string, location: CommandLocation) {
  if (hasNul(path)) return nulByte(`${describeLocation(location)} path`)
  // "-" is stdin, which the runner does not provide.
  if (isReservedInputPath(path)) {
    return reservedPath(location, describeLocation(location), path)
  }
  return undefined
}

function validateOutputPath(path: string, location: CommandLocation) {
  const what = describeLocation(location)
  if (hasNul(path)) return nulByte(`${what} path`)
  if (isReservedInputPath(path)) {
    return reservedPath(location, what, path)
  }
  // Output names are positional, so ffmpeg would parse them as options.
  if (path.startsWith("-")) {
    return new CommandError({
      reason: new InvalidArgument({
        message: `${what} path "${path}" starts with "-" and would be parsed as an option. Use "./${path}" instead.`
      })
    })
  }
  return undefined
}
