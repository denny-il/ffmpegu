import type * as Stream from "effect/Stream"
import { type Arg, fromArgs, type Options } from "../options/core.ts"
import type { References } from "../types/index.ts"
import { Argument } from "./argument.ts"
import { InvalidStreamIndex, MAX_STREAM_INDEX } from "./references.ts"

/**
 * Strings are passed to `-i` verbatim: a path, URL or pseudo input such as a
 * `lavfi` source.
 */
export type InputSource<E, R> = string | Stream.Stream<Uint8Array, E, R>

export type AnyInput = Input<unknown, unknown>

/** Video, audio, subtitle or data. */
export type StreamType = "v" | "a" | "s" | "d"

export class StreamTrackReference extends Argument {
  constructor(
    readonly input: AnyInput,
    readonly streamType: StreamType,
    readonly index: number
  ) {
    super()
  }

  // Validated here so that an invalid index fails `compile`. FFmpeg parses it
  // as a C int, so a larger value would select another stream.
  getArgs(refs: References): string[] {
    const track: unknown = this.index
    if (
      typeof track !== "number" ||
      !Number.isInteger(track) ||
      track < 0 ||
      track > MAX_STREAM_INDEX
    ) {
      throw new InvalidStreamIndex(track)
    }
    return [`${refs.get(this.input)}:${this.streamType}:${track}`]
  }
}

export class StreamReference extends Argument {
  constructor(
    readonly input: AnyInput,
    readonly streamType: StreamType
  ) {
    super()
  }

  getArgs(refs: References): string[] {
    return [`${refs.get(this.input)}:${this.streamType}`]
  }

  track(index: number): StreamTrackReference {
    return new StreamTrackReference(this.input, this.streamType, index)
  }
}

/** A stream source runs each time a command using it runs. */
export class Input<E = never, R = never> {
  readonly video: StreamReference
  readonly audio: StreamReference
  readonly subtitle: StreamReference
  readonly data: StreamReference

  constructor(
    readonly source: InputSource<E, R>,
    readonly options?: Options
  ) {
    this.video = new StreamReference(this, "v")
    this.audio = new StreamReference(this, "a")
    this.subtitle = new StreamReference(this, "s")
    this.data = new StreamReference(this, "d")
  }

  static fromFile(
    filePath: string,
    ...options: ReadonlyArray<Arg | undefined>
  ): Input {
    return new Input(filePath, fromArgs(options))
  }

  static fromStream<E, R>(
    stream: Stream.Stream<Uint8Array, E, R>,
    ...options: ReadonlyArray<Arg | undefined>
  ): Input<E, R> {
    return new Input(stream, fromArgs(options))
  }
}
