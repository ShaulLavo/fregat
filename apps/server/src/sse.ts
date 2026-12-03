import { sse } from 'elysia'

import { captureRequestLogger, runWithRequestLogger } from './observability/logging'
import { createInternalError } from './observability/structured-errors'

export const SSE_HEARTBEAT_EVENT = 'heartbeat'
const SSE_HEARTBEAT_MS = 15_000
const DEFAULT_MAX_STALLED_HEARTBEATS = 1

// Omit `transfer-encoding: chunked`: Bun chunks any ReadableStream response on the wire,
// whereas setting the header routes the Response through Elysia's `handleStream` wrapper,
// which blocks headers on the first chunk and drops `cancel()` before reaching our stream.
const SSE_HEADERS = {
  'cache-control': 'no-cache',
  connection: 'keep-alive',
  'content-type': 'text/event-stream',
} as const

const ENCODER = new TextEncoder()

// `sse()` attaches the serializer Elysia's own writer calls but does not declare it.
type SseFrame = { toSSE?: () => string }

function frameText(frame: unknown): string {
  const serialize = (frame as SseFrame | null)?.toSSE
  if (typeof serialize !== 'function') {
    throw createInternalError('SSE stream yielded a value that was not wrapped with sse()')
  }

  return serialize.call(frame)
}

const HEARTBEAT_FRAME = ENCODER.encode(frameText(sse({ data: null, event: SSE_HEARTBEAT_EVENT })))

export type SseEventOptions<T> = {
  data?: (event: T) => unknown
  event: (event: T) => string
  heartbeatMs?: number
}

export type ErrorSseEventOptions<T> = SseEventOptions<T> & {
  errorData: (error: unknown) => unknown
}

export type SseResponseOptions = {
  readonly heartbeatMs?: number
  /** Consecutive stalled heartbeat ticks before tearing down an unreading client. */
  readonly maxStalledHeartbeats?: number
}

/**
 * Builds the response Elysia would have built from the generator, one lifecycle step
 * earlier. Returning the generator instead means the observability plugin inspects the
 * response before Elysia has made one, reads a non-stream, and closes the wide event
 * at the headers — before the stream it is supposed to describe has produced a chunk.
 *
 * Heartbeats run on an independent interval rather than inside `pull()`, so a client
 * that stops reading is detected via backpressure (`desiredSize <= 0`) and torn down.
 */
export function sseResponse(
  createEvents: (signal: AbortSignal) => AsyncGenerator<unknown>,
  requestSignal?: AbortSignal,
  options: SseResponseOptions = {},
): Response {
  const logger = captureRequestLogger()
  const streamAbort = new AbortController()
  const events = createEvents(streamAbort.signal)
  const heartbeatMs = normalizeHeartbeatMs(options.heartbeatMs, SSE_HEARTBEAT_MS)
  const maxStalledHeartbeats = Math.max(
    1,
    Math.floor(options.maxStalledHeartbeats ?? DEFAULT_MAX_STALLED_HEARTBEATS),
  )
  let ended = false
  let pulling = false
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let pulledSinceLastTick = false
  let stalledTicks = 0

  // Abort the stream-owned signal before calling `events.return()`, so an upstream
  // `AsyncQueue` or subprocess unblocks synchronously instead of staying parked.
  const finish = (closeController: boolean) => {
    if (ended) return
    ended = true
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    requestSignal?.removeEventListener('abort', onAbort)
    if (!streamAbort.signal.aborted) streamAbort.abort()
    if (closeController && streamController) closeQuietly(streamController)
    void runWithRequestLogger(logger, () => events.return?.(undefined))
  }

  const onAbort = () => finish(true)
  requestSignal?.addEventListener('abort', onAbort, { once: true })

  const onHeartbeatTick = () => {
    if (ended || !streamController) return
    if (streamController.desiredSize !== null && streamController.desiredSize <= 0) {
      if (pulledSinceLastTick) {
        pulledSinceLastTick = false
        stalledTicks = 0
        return
      }
      stalledTicks += 1
      if (stalledTicks >= maxStalledHeartbeats) finish(true)
      return
    }

    stalledTicks = 0
    pulledSinceLastTick = false
    if (!enqueueQuietly(streamController, HEARTBEAT_FRAME)) finish(false)
  }

  const handleNextFrame = (result: IteratorResult<unknown>) => {
    pulling = false
    if (ended || !streamController) return
    if (result.done) {
      finish(true)
      return
    }
    if (!enqueueQuietly(streamController, ENCODER.encode(frameText(result.value)))) {
      finish(false)
      return
    }
    if (streamController.desiredSize !== null && streamController.desiredSize > 0) pump()
  }

  const handleNextError = (error: unknown) => {
    pulling = false
    if (ended) return
    finish(false)
    streamController?.error(error)
  }

  const pump = () => {
    if (ended || pulling || !streamController) return
    pulling = true
    void runWithRequestLogger(logger, () => events.next()).then(handleNextFrame, handleNextError)
  }

  return new Response(
    new ReadableStream<Uint8Array>(
      {
        start(controller) {
          streamController = controller
          if (requestSignal?.aborted) {
            finish(true)
            return
          }
          if (heartbeatMs === undefined) return
          heartbeatTimer = setInterval(onHeartbeatTick, heartbeatMs)
          heartbeatTimer.unref?.()
        },
        cancel() {
          finish(false)
        },
        // Non-blocking: WHATWG Streams defers `cancel()` until an in-flight `pull()` promise
        // settles, which would deadlock cancellation on an idle stream waiting for its next event.
        pull() {
          if (ended) return
          pulledSinceLastTick = true
          stalledTicks = 0
          pump()
        },
      },
      { highWaterMark: 1 },
    ),
    { headers: SSE_HEADERS },
  )
}

export async function* toSse<T>(events: AsyncIterable<T>, options: SseEventOptions<T>) {
  const iterator = events[Symbol.asyncIterator]()
  const heartbeatMs = normalizeHeartbeatMs(options.heartbeatMs, undefined)
  let nextEvent = iterator.next().then(nextSseEventResult)

  try {
    while (true) {
      const result = await nextSseResult(nextEvent, heartbeatMs)
      if (result.kind === 'heartbeat') {
        yield sse({ data: null, event: SSE_HEARTBEAT_EVENT })
        continue
      }

      if (result.event.done) return

      yield sse({
        data: options.data?.(result.event.value) ?? result.event.value,
        event: options.event(result.event.value),
      })
      nextEvent = iterator.next().then(nextSseEventResult)
    }
  } finally {
    await iterator.return?.()
  }
}

export async function* toErrorYieldingSse<T>(
  events: AsyncIterable<T>,
  options: ErrorSseEventOptions<T>,
) {
  try {
    yield* toSse(events, options)
  } catch (error) {
    yield sse({
      data: options.errorData(error),
      event: 'error',
    })
  }
}

type NextSseResult<T> =
  | NextSseEventResult<T>
  | {
      kind: 'heartbeat'
    }

type NextSseEventResult<T> = {
  event: IteratorResult<T>
  kind: 'event'
}

function closeQuietly(controller: ReadableStreamDefaultController<Uint8Array>) {
  try {
    controller.close()
  } catch {
    // Stream was already closed or errored by the consumer.
  }
}

function enqueueQuietly(
  controller: ReadableStreamDefaultController<Uint8Array>,
  chunk: Uint8Array,
) {
  try {
    controller.enqueue(chunk)
    return true
  } catch {
    return false
  }
}

async function nextSseResult<T>(
  nextEvent: Promise<NextSseEventResult<T>>,
  heartbeatMs: number | undefined,
): Promise<NextSseResult<T>> {
  if (heartbeatMs === undefined) return nextEvent

  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      nextEvent,
      new Promise<NextSseResult<T>>((resolve) => {
        timeout = setTimeout(() => resolve({ kind: 'heartbeat' }), heartbeatMs)
      }),
    ])
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
  }
}

function nextSseEventResult<T>(event: IteratorResult<T>): NextSseEventResult<T> {
  return { event, kind: 'event' }
}

function normalizeHeartbeatMs(heartbeatMs: number | undefined, fallback: number | undefined) {
  if (heartbeatMs === undefined) return fallback
  if (!Number.isFinite(heartbeatMs)) return undefined
  if (heartbeatMs <= 0) return undefined

  return heartbeatMs
}
