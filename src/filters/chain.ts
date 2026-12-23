import { Argument } from "../core/argument.ts"
import type { References } from "../types/index.ts"
import type { Filter } from "./core.ts"

/**
 * Raw text renders as it is; every token of another argument is a filter of the
 * chain.
 */
export class Chain extends Argument {
  private readonly filters: ReadonlyArray<string | Argument>

  constructor(filters: ReadonlyArray<string | Argument>) {
    super()
    this.filters = [...filters]
  }

  getArgs(refs: References): string[] {
    return [
      this.filters
        .flatMap((filter) =>
          typeof filter === "string" ? [filter] : filter.getArgs(refs)
        )
        .join(",")
    ]
  }
}

export const chain = (...filters: ReadonlyArray<Filter>): Chain =>
  new Chain(filters)
