import { vi } from 'vitest'
import { sseResponse, toSse } from '../../../server/src/sse'
import { expect, test } from '../fixtures'

test('idle SSE streams send a heartbeat before the server closes the connection', async () => {
  vi.useFakeTimers()
  const source = Promise.withResolvers<string>()
  const controller = new AbortController()
  const response = sseResponse(
    () => toSse(delayedEvent(source.promise), { event: () => 'message' }),
    controller.signal,
  )
  const reader = response.body?.getReader()
  if (!reader) throw new RangeError('expected SSE response stream')
  const decoder = new TextDecoder()
  const received: string[] = []
  const reading = reader.read().then((chunk) => {
    if (chunk.value) received.push(decoder.decode(chunk.value))
  })

  try {
    await vi.advanceTimersByTimeAsync(20_000)
    await reading
    expect(received[0]).toContain('event: heartbeat')
    expect(received[0]).toContain('data: null')
    source.resolve('changed')
    const next = await reader.read()
    const message = next.value ? decoder.decode(next.value) : ''
    expect(message).toContain('event: message')
    expect(message).toContain('data: changed')
  } finally {
    source.resolve('changed')
    controller.abort()
    await reading
    await reader.cancel()
    vi.useRealTimers()
  }
})

async function* delayedEvent(event: Promise<string>) {
  yield await event
}
