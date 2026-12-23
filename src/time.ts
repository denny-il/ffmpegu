import { secondsArgument, timestampArgument } from "./utils.ts"

export type {
  DurationValue,
  TemporalDuration,
  TimeArgument,
  TimeObject
} from "./utils.ts"

/** Renders decimal seconds, such as `61.5`. */
export const seconds = secondsArgument

/** Renders `HH:MM:SS.mmm`, such as `00:01:01.500`. */
export const timestamp = timestampArgument
