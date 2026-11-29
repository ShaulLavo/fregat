import { nowMs, roundMs } from '@workspace/utils/timing'
import type { Intent, IntentQueue, SubmitIntentOptions } from './queue'
import { acknowledgementTimeoutError } from './structured-errors'

/**
 * Where the acknowledgement comes from when the response alone does not prove
 * the change landed: a stream, a projection store, a query cache. `satisfied`
 * is polled once synchronously and again on every notification.
 */
export type AcknowledgementSource = {
  readonly subscribe: (listener: () => void) => () => void
  readonly satisfied: () => boolean
  readonly timeoutMs?: number
  readonly useResponseOnTimeout?: boolean
}

export type IntentRetryPolicy = {
  readonly shouldRetry: (failureCount: number, error: unknown) => boolean
  readonly delayMs: (attempt: number) => number
}

type IntentReconciliation = {
  readonly canRecover: (error: unknown) => boolean
  /** Stronger proof when normal cache settlement can accept incomplete data. */
  readonly satisfied?: () => boolean
}

export type RunIntentOptions<TPatch, TResult> = SubmitIntentOptions & {
  readonly perform: (intent: Intent<TPatch>, signal: AbortSignal) => Promise<TResult>
  readonly until?: AcknowledgementSource
  readonly reconcile?: IntentReconciliation
  readonly retry?: IntentRetryPolicy
  readonly signal?: AbortSignal
  /** One wide event per run. Runtime-neutral: the host decides where it goes. */
  readonly record?: (event: IntentRunEvent) => void
}

export type IntentRunEvent = {
  readonly intentId: string
  readonly resources: readonly string[]
  readonly outcome: 'acknowledged' | 'aborted' | 'failed' | 'timed-out'
  readonly transportMs: number
  readonly acknowledgementMs: number
  readonly attempts: number
  readonly error?: unknown
}

export type IntentOutcome<TResult> =
  | {
      readonly ok: true
      readonly intentId: string
      readonly confirmedBy: 'response'
      readonly result: TResult
      readonly settlement: 'confirmed' | 'timed-out'
    }
  | {
      readonly ok: true
      readonly intentId: string
      readonly confirmedBy: 'acknowledgement'
      readonly result?: never
    }
  | {
      readonly ok: false
      readonly intentId: string
      readonly reason: 'aborted' | 'timed-out' | 'transport'
      readonly error: unknown
    }

/**
 * The whole optimistic lifecycle in one place: submit, perform with the
 * domain's retry policy, settle the transport, wait for the acknowledgement
 * if the response does not carry it, then acknowledge or fail. Never rejects.
 */
export async function runIntent<TPatch, TResult>(
  queue: IntentQueue<TPatch>,
  patch: TPatch,
  options: RunIntentOptions<TPatch, TResult>,
): Promise<IntentOutcome<TResult>> {
  const { intent } = queue.submit(patch, options)
  const { intentId, resources } = intent
  const startedAt = nowMs()
  let attempts = 0
  let transportEndedAt = startedAt
  const owner = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, owner.signal]) : owner.signal
  const current = () => queue.getState().active.find((entry) => entry.settled === intent.settled)
  const acknowledged = () => current()?.status === 'acknowledged'
  const checkOwnership = () => {
    if (!current()) owner.abort()
  }
  const stopOwner = queue.subscribe(checkOwnership)
  checkOwnership()
  const acknowledgement = observeReconciliation(options.until, options.reconcile)

  let outcome: IntentOutcome<TResult>
  try {
    const transport = await performWithRetry(intent, options, signal, {
      acknowledged,
      attempt: (count) => {
        attempts = count
      },
    })
    transportEndedAt = nowMs()
    outcome = await confirmIntent(intent, options, transport, signal, {
      acknowledged,
      reconciled: acknowledgement.satisfied,
      subscribe: queue.subscribe,
    })
  } finally {
    acknowledgement.stop()
    stopOwner()
  }

  if (signal.aborted || !current()) outcome = aborted(intentId, signal)
  if (current()) finishIntent(queue, outcome, current)
  options.record?.({
    intentId,
    resources,
    outcome: recordedOutcome(outcome),
    transportMs: roundMs(transportEndedAt - startedAt),
    acknowledgementMs: roundMs(nowMs() - transportEndedAt),
    attempts,
    error: outcome.ok ? undefined : outcome.error,
  })
  return outcome
}

function finishIntent<TPatch>(
  queue: IntentQueue<TPatch>,
  outcome: IntentOutcome<unknown>,
  current: () => Intent<TPatch> | undefined,
) {
  const { intentId } = outcome
  if (outcome.ok && outcome.confirmedBy === 'response' && outcome.settlement === 'timed-out') {
    queue.discard(intentId)
    return
  }
  if (outcome.ok) {
    queue.acknowledge(intentId)
    if (current()) queue.settleTransport(intentId)
    return
  }
  if (outcome.reason === 'aborted') {
    queue.discard(intentId)
    return
  }
  queue.fail(intentId, outcome.error)
}

function recordedOutcome(outcome: IntentOutcome<unknown>): IntentRunEvent['outcome'] {
  if (outcome.ok) {
    if (outcome.confirmedBy === 'response' && outcome.settlement === 'timed-out') return 'timed-out'
    return 'acknowledged'
  }
  return outcome.reason === 'transport' ? 'failed' : outcome.reason
}

function aborted(intentId: string, signal: AbortSignal) {
  return { ok: false, intentId, reason: 'aborted', error: signal.reason } as const
}

function observeReconciliation(
  until: AcknowledgementSource | undefined,
  reconcile: IntentReconciliation | undefined,
) {
  let confirmed = false
  const check = reconcile && (reconcile.satisfied ?? until?.satisfied)
  const capture = () => {
    confirmed ||= check?.() === true
  }
  const stop = check && until?.subscribe(capture)
  capture()
  return { satisfied: () => confirmed, stop: () => stop?.() }
}

type IntentTransportOutcome<TResult> = { ok: true; result: TResult } | { ok: false; error: unknown }

async function confirmIntent<TPatch, TResult>(
  intent: Intent<TPatch>,
  options: RunIntentOptions<TPatch, TResult>,
  transport: IntentTransportOutcome<TResult>,
  signal: AbortSignal,
  lifecycle: {
    acknowledged: () => boolean
    reconciled: () => boolean
    subscribe: AcknowledgementSource['subscribe']
  },
): Promise<IntentOutcome<TResult>> {
  const { intentId, resources } = intent
  const { until, reconcile } = options
  if (signal.aborted) return aborted(intentId, signal)

  const success = transport.ok
    ? ({
        ok: true,
        intentId,
        confirmedBy: 'response',
        result: transport.result,
        settlement: 'confirmed',
      } as const)
    : ({ ok: true, intentId, confirmedBy: 'acknowledgement' } as const)
  if (lifecycle.acknowledged() || (transport.ok && !until)) return success

  const recoverable = !transport.ok && reconcile?.canRecover(transport.error)
  if (until && (transport.ok || recoverable)) {
    const acknowledgement = await waitUntil(
      {
        timeoutMs: until.timeoutMs,
        satisfied: () =>
          lifecycle.acknowledged() || (transport.ok ? until.satisfied() : lifecycle.reconciled()),
        subscribe: (listener) => {
          const stopSource = until.subscribe(listener)
          const stopQueue = lifecycle.subscribe(listener)
          return () => {
            stopSource()
            stopQueue()
          }
        },
      },
      signal,
    )
    if (acknowledgement === 'satisfied') return success
    if (acknowledgement === 'aborted') return aborted(intentId, signal)
  }

  if (!transport.ok) return { ok: false, intentId, reason: 'transport', error: transport.error }
  if (until?.useResponseOnTimeout) {
    return {
      ok: true,
      intentId,
      confirmedBy: 'response',
      result: transport.result,
      settlement: 'timed-out',
    }
  }
  const error = acknowledgementTimeoutError({
    intentId,
    resources,
    timeoutMs: until?.timeoutMs ?? DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS,
  })
  return { ok: false, intentId, reason: 'timed-out', error }
}

export const DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS = 10_000

/**
 * Resolves as soon as `satisfied()` is true, checking once up front and again
 * on every notification, or gives up after the timeout.
 */
export function waitUntil(
  source: AcknowledgementSource,
  signal?: AbortSignal,
): Promise<'aborted' | 'satisfied' | 'timed-out'> {
  if (signal?.aborted) return Promise.resolve('aborted')
  if (source.satisfied()) return Promise.resolve('satisfied')

  return new Promise((resolve) => {
    const timeoutMs = source.timeoutMs ?? DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS
    let unsubscribe: (() => void) | undefined
    let finished = false
    const timer = globalThis.setTimeout(() => finish('timed-out'), timeoutMs)

    function finish(outcome: 'aborted' | 'satisfied' | 'timed-out') {
      if (finished) return
      finished = true
      globalThis.clearTimeout(timer)
      unsubscribe?.()
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    function onAbort() {
      finish('aborted')
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    unsubscribe = source.subscribe(() => {
      if (source.satisfied()) finish('satisfied')
    })
    if (finished) unsubscribe()
    if (source.satisfied()) finish('satisfied')
  })
}

async function performWithRetry<TPatch, TResult>(
  intent: Intent<TPatch>,
  options: RunIntentOptions<TPatch, TResult>,
  signal: AbortSignal,
  lifecycle: { acknowledged: () => boolean; attempt: (count: number) => void },
): Promise<IntentTransportOutcome<TResult>> {
  let failureCount = 0
  for (;;) {
    lifecycle.attempt(failureCount + 1)
    try {
      signal.throwIfAborted()
      return { ok: true, result: await options.perform(intent, signal) }
    } catch (error) {
      if (
        signal.aborted ||
        lifecycle.acknowledged() ||
        !options.retry?.shouldRetry(failureCount, error)
      )
        return { ok: false, error }
      await delay(options.retry.delayMs(failureCount), signal)
      if (signal.aborted || lifecycle.acknowledged()) return { ok: false, error }
      failureCount += 1
    }
  }
}

function delay(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      globalThis.clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
