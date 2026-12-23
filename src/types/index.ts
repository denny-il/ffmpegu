import type * as Duration from "effect/Duration"

/** Resolves an input to its index in the command. */
export interface References {
  get(ref: object): number
  has(ref: object): boolean
}

/**
 * Values ffmpeg reports as `N/A`, or that are not finite, are `undefined`;
 * `raw` keeps every key as reported.
 */
export interface Progress {
  /** `"end"` only for ffmpeg's final block. */
  readonly progress: "continue" | "end"
  readonly frame?: number
  readonly fps?: number
  /** As reported, such as `"1234.5kbits/s"`. */
  readonly bitrate?: string
  /** In bytes. */
  readonly totalSize?: number
  /** Position in the output. */
  readonly outTime?: Duration.Duration
  readonly dupFrames?: number
  readonly dropFrames?: number
  /** Multiple of real time. */
  readonly speed?: number
  readonly raw: Readonly<Record<string, string>>
}

export interface RunResult {
  /** Full argv, including the flags the runner adds. */
  readonly args: ReadonlyArray<string>
  /** Bounded by `stderrTailBytes`. */
  readonly stderr: string
}
