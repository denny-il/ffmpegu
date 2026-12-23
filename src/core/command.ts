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

export const PROGRESS_FD = 3
export const FIRST_STREAM_FD = 4

export interface CompiledInputStream<E, R> {
  readonly fd: number
  readonly source: Stream.Stream<Uint8Array, E, R>
}

export interface CompiledOutputStream<E, R> {
  readonly fd: number
  readonly sink: Sink.Sink<void, Uint8Array, never, E, R> | StreamConsumer<E, R>
}

export interface CompiledReadOutput {
  readonly fd: number
  readonly output: ReadableOutput
}

/** Stream inputs and piped outputs are `pipe:<fd>` in `args`. */
export interface CompiledCommand<E, R> {
  readonly args: ReadonlyArray<string>
  readonly inputStreams: ReadonlyArray<CompiledInputStream<E, R>>
  readonly outputStreams: ReadonlyArray<CompiledOutputStream<E, R>>
  readonly readOutputs: ReadonlyArray<CompiledReadOutput>
}

type ValidInput = Input<unknown, unknown>
type ValidOutput = Output<unknown, unknown>

// `new Input(path)` has nothing to infer `E`/`R` from and would adopt `any`
// from a contextual `Input<any, any>`. So `make` infers from types that do not
// mention them, and `ValidElements` checks them afterwards.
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
  readonly global?: Arg | undefined
  readonly inputs?: ReadonlyArray<Input<E, R>> | undefined
  readonly outputs?: ReadonlyArray<Output<E, R>> | undefined
}

/**
 * Immutable description of an ffmpeg invocation. `E` and `R` are the errors and
 * requirements of its streams, sinks and functions.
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
    // Checked by `ValidElements`.
    return new Command(options as CommandOptions<any, any>)
  }

  static withGlobal: {
    (options: Arg): <E, R>(self: Command<E, R>) => Command<E, R>
    <E, R>(self: Command<E, R>, options: Arg): Command<E, R>
  } = dual(2, <E, R>(self: Command<E, R>, options: Arg) =>
    self.withGlobal(options)
  )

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

  /** Pure: creates no resources and does not touch streams or sinks. */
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

  /** Without the flags the runner adds. */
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
 * An extra `-i` would shift the indices that stream references resolve to. The
 * runner owns the others.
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
