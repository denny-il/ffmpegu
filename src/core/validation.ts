/** Descriptors belong to the process service, including behind nested protocols. */
const RESERVED_DESCRIPTOR =
  /^(?:[a-z][a-z0-9+.-]*:)*(?:pipe|fd):|^\/dev\/(?:fd\/\d|std(?:in|out|err)$)|^\/proc\/(?:self|thread-self|\d+)\/fd\//i

export const isDescriptorPath = (value: string): boolean =>
  RESERVED_DESCRIPTOR.test(value)

/**
 * The name a token sets as an option: a stream specifier (`-progress:v`) and
 * the `/` of FFmpeg's file-loaded spelling (`-/progress`) do not change it.
 * Extra dashes, which FFmpeg rejects, are dropped too, to stay on the safe
 * side. `undefined` for tokens that are not options.
 */
export const optionName = (token: string): string | undefined =>
  token.startsWith("-")
    ? token.replace(/^-+\/?/, "").split(":", 1)[0]
    : undefined

/** The process cannot receive a NUL byte in an argument. */
export const hasNul = (value: string): boolean => value.includes("\0")

export const isReservedInputPath = (value: string): boolean =>
  value === "-" || isDescriptorPath(value)
