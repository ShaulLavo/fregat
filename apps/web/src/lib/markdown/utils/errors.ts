import { createClientError } from '@workspace/client-core/errors'
import { defineErrorCatalog } from 'evlog'

const errors = defineErrorCatalog('markdown', {
  RUNTIME_UNAVAILABLE: {
    status: 503,
    message: 'The Markdown renderer could not be loaded',
    why: 'Loading the Markdown parser or its WebAssembly assets failed.',
    fix: 'Check your connection and try loading the Markdown renderer again.',
  },
})

export function markdownRuntimeError(cause: unknown) {
  const { code, status, message, why, fix } = errors.RUNTIME_UNAVAILABLE
  return createClientError({
    code,
    status,
    message,
    why,
    fix,
    cause,
    internal: { phase: 'initialize', causeType: typeof cause },
  })
}
