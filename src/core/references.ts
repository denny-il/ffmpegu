import type { References } from "../types/index.ts"

/** For rendering builders outside a command; commands never use it. */
export class StandaloneReferences implements References {
  #refs: Map<object, number> = new Map()

  get(ref: object): number {
    if (!this.has(ref)) {
      this.#refs.set(ref, this.#refs.size)
    }
    return this.#refs.get(ref)!
  }

  has(ref: object): boolean {
    return this.#refs.has(ref)
  }

  set(ref: object, index: number): void {
    if (this.has(ref)) {
      throw new Error("Reference already exists")
    }
    if (index < 0) {
      throw new Error(`Reference index must be non-negative, got: ${index}`)
    }
    this.#refs.set(ref, index)
  }
}

export class ForeignReference extends Error {
  constructor(readonly ref: object) {
    super("Reference does not belong to the command")
  }
}

// Custom builders may change `message` or add user data before rethrowing, so
// compilers read this copy.
const invalidStreamIndexDetails = new WeakMap<object, string>()

/** FFmpeg parses the index as a C int; larger values wrap to another stream. */
export const MAX_STREAM_INDEX = 2_147_483_647

export class InvalidStreamIndex extends RangeError {
  constructor(got: unknown) {
    // Untyped callers may pass anything, so only numbers are rendered.
    const message = `Stream index must be an integer from 0 to ${MAX_STREAM_INDEX}, got: ${
      typeof got === "number" ? got : typeof got
    }`
    super(message)
    invalidStreamIndexDetails.set(this, message)
  }
}

/**
 * A `WeakMap` lookup triggers no getters or proxy traps, so a tampered cause
 * cannot throw out of `compile`.
 */
export const invalidStreamIndexDetail = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null
    ? invalidStreamIndexDetails.get(cause)
    : undefined

/**
 * Throws for foreign references, as `getArgs` has no other way to report them;
 * `Command.compile` converts the error.
 */
export class CommandReferences implements References {
  constructor(private readonly refs: ReadonlyMap<object, number>) {}

  get(ref: object): number {
    const index = this.refs.get(ref)
    if (index === undefined) throw new ForeignReference(ref)
    return index
  }

  has(ref: object): boolean {
    return this.refs.has(ref)
  }
}
