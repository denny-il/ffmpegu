import type * as Effect from "effect/Effect"
import type * as Sink from "effect/Sink"
import type * as Stream from "effect/Stream"
import { type Arg, fromArgs, type Options } from "../options/core.ts"

/**
 * Destination of an output whose bytes the caller reads, through
 * `running.read(output)` or `FFmpeg.stream(command, output)`; see
 * {@link Output.toStream}.
 */
export const STREAM_DESTINATION: unique symbol = Symbol.for(
  "ffmpegu/StreamDestination"
)

/**
 * Reads an output's bytes alongside ffmpeg and the other outputs. Its result
 * is ignored; it must read the stream to its end, and only once: the bytes
 * cannot be replayed, so retry the whole run rather than the reading.
 */
export type StreamConsumer<E, R> = (
  stream: Stream.Stream<Uint8Array>
) => Effect.Effect<unknown, E, R>

/**
 * A file path or URL passed to ffmpeg verbatim, a sink or a function
 * receiving the bytes ffmpeg writes to a dedicated pipe, or
 * {@link STREAM_DESTINATION} for a pipe the caller reads.
 */
export type OutputDestination<E, R> =
  | string
  | Sink.Sink<void, Uint8Array, never, E, R>
  | StreamConsumer<E, R>
  | typeof STREAM_DESTINATION

/**
 * Represents an output of an ffmpeg command.
 *
 * A sink or function must consume the whole output: completing early fails
 * the run with `OutputError` (`SinkEndedEarly`). Neither sees the end of its
 * output unless ffmpeg exited with code 0; otherwise it is interrupted.
 */
export class Output<E = never, R = never> {
  constructor(
    readonly destination: OutputDestination<E, R>,
    readonly options?: Options
  ) {}

  /**
   * Create an output to a file path or URL.
   */
  static toFile(
    filePath: string,
    ...options: ReadonlyArray<Arg | undefined>
  ): Output {
    return new Output(filePath, fromArgs(options))
  }

  /**
   * Create an output written into a sink.
   */
  static toSink<E, R>(
    sink: Sink.Sink<void, Uint8Array, never, E, R>,
    ...options: ReadonlyArray<Arg | undefined>
  ): Output<E, R> {
    return new Output(sink, fromArgs(options))
  }

  /**
   * With a function: create an output read by that function, which runs
   * alongside ffmpeg and must read its stream to the end, once: a second read
   * fails the run with `OutputError` (`StreamReadTwice`). Its errors and
   * requirements become the command's; its result is ignored.
   *
   * Without one: create an output whose bytes the caller reads, by passing
   * the returned value to `running.read` (`FFmpeg.start`) or to
   * `FFmpeg.stream(command, output)`. `FFmpeg.run` rejects commands with such
   * an output, since nothing would read it.
   */
  static toStream<E, R>(
    consume: StreamConsumer<E, R>,
    ...options: ReadonlyArray<Arg | undefined>
  ): Output<E, R>
  static toStream(...options: ReadonlyArray<Arg | undefined>): ReadableOutput
  static toStream(
    ...args: ReadonlyArray<StreamConsumer<unknown, unknown> | Arg | undefined>
  ): Output<unknown, unknown> {
    const [first, ...rest] = args
    return typeof first === "function"
      ? new Output(first, fromArgs(rest as ReadonlyArray<Arg | undefined>))
      : new Output(
          STREAM_DESTINATION,
          fromArgs(args as ReadonlyArray<Arg | undefined>)
        )
  }
}

/**
 * An output created by `Output.toStream(...options)`, whose bytes the caller
 * reads. Narrower than `Output`, so that `running.read` and `FFmpeg.stream`
 * reject other outputs at compile time. The value is the key its bytes are
 * read by, in every run of a command that contains it.
 */
// An intersection rather than an interface extending `Output`: inference of
// `Output<E, R>` from an intersection containing `Output` finds `never`,
// from an interface it finds nothing and falls back to `unknown`.
export type ReadableOutput = Output & {
  readonly destination: typeof STREAM_DESTINATION
}
