import type { References } from "../types/index.ts"

/**
 * Renders itself into arguments when a command compiles. Extend it to build
 * your own.
 */
export abstract class Argument {
  abstract getArgs(refs: References): string[]
}
