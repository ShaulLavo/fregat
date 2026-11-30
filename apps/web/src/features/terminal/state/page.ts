import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'
import { startPageSubscription } from '@/lib/state/page-subscription'
import { terminalQueryKeys } from '@/features/terminal/utils/query-keys'

let currentPage = Promise.withResolvers<AbortSignal>()

if (typeof window !== 'undefined') {
  startPageSubscription(() => {
    const generation = new AbortController()
    currentPage.resolve(generation.signal)
    return () => {
      currentPage = Promise.withResolvers<AbortSignal>()
      generation.abort()
      void resourceQueryClient.cancelQueries({ queryKey: terminalQueryKeys.runtime, exact: true })
    }
  })
}

export async function acquireOnTerminalPage<T>(
  signal: AbortSignal,
  acquire: () => Promise<T>,
  admit?: (value: T, generation: AbortSignal) => void,
): Promise<T> {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const cancel = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      const generation = await Promise.race([currentPage.promise, cancelled.promise])
      if (generation.aborted) continue
      const result = await acquireForGeneration(generation, signal, () =>
        Promise.race([acquire(), cancelled.promise]),
      )
      if (!result || generation.aborted) continue
      signal.throwIfAborted()
      admit?.(result.value, generation)
      return result.value
    }
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

async function acquireForGeneration<T>(
  page: AbortSignal,
  signal: AbortSignal,
  acquire: () => Promise<T>,
) {
  try {
    const value = await acquire()
    if (!page.aborted) return { value }
  } catch (error) {
    if (signal.aborted || !page.aborted) throw error
  }
}
