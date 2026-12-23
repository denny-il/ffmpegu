import type * as Effect from "effect/Effect"
import type * as Sink from "effect/Sink"
import type * as Stream from "effect/Stream"
import { type Arg, fromArgs, type Options } from "../options/core.ts"

export const STREAM_DESTINATION: unique symbol = Symbol.for(
  "ffmpegu/StreamDestination"
)

/**
 * Must read the stream to its end, and only once: the bytes cannot be replayed.
 * Its result is ignored.
 */
export type StreamConsumer<E, R> = (
  stream: Stream.Stream<Uint8Array>
) => Effect.Effect<unknown, E, R>

/** Strings are passed to ffmpeg verbatim: a path or URL. */
export type OutputDestination<E, R> =
  | string
  | Sink.Sink<void, Uint8Array, never, E, R>
  | StreamConsumer<E, R>
  | typeof STREAM_DESTINATION

/**
 * A sink or function must consume the whole output, or the run fails with
 * `OutputError`. It sees the end of the output only after exit code 0, and is
 * interrupted otherwise.
 */
export class Output<E = never, R = never> {
  constructor(
    readonly destination: OutputDestination<E, R>,
    readonly options?: Options
  ) {}

  static toFile(
    filePath: string,
    ...options: ReadonlyArray<Arg | undefined>
  ): Output {
    return new Output(filePath, fromArgs(options))
  }

  static toSink<E, R>(
    sink: Sink.Sink<void, Uint8Array, never, E, R>,
    ...options: ReadonlyArray<Arg | undefined>
  ): Output<E, R> {
    return new Output(sink, fromArgs(options))
  }

  /**
   * With a function, the library runs it alongside ffmpeg. Without one, the
   * caller reads the bytes by passing the returned value to `running.read` or
   * `FFmpeg.stream`; `FFmpeg.run` rejects such a command.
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

/** Its identity is the key its bytes are read by. */
// An intersection rather than an interface extending `Output`: inference of
// `Output<E, R>` from an intersection containing `Output` finds `never`,
// from an interface it finds nothing and falls back to `unknown`.
export type ReadableOutput = Output & {
  readonly destination: typeof STREAM_DESTINATION
}
