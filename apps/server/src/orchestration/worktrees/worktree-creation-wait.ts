import type { CommandId, OrchestrationEvent, WorktreeId } from '@workspace/contracts'
import type { OrchestrationEventStore } from '../event-store'

type Transition = { state: 'ready' } | { state: 'creation-failed'; errorCode: string }
type WaitResult = Transition | { state: 'cancelled' | 'timed-out' }
type Listener = (result: Transition) => void

const WORKTREE_WAIT_CAP_MS = 35 * 60_000

export class WorktreeCreationWait {
  readonly name = 'worktree-creation-wait'
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly shutdown = new AbortController()
  private readonly events: OrchestrationEventStore

  constructor(events: OrchestrationEventStore) {
    this.events = events
  }

  async wait(
    worktreeId: WorktreeId,
    operationId: CommandId,
    request?: AbortSignal,
  ): Promise<WaitResult> {
    const recorded = this.events.worktreeCreationTransition(worktreeId, operationId)
    const result = recorded && transition(recorded)
    if (result) return result
    const signal = request ? AbortSignal.any([request, this.shutdown.signal]) : this.shutdown.signal
    if (signal.aborted) return { state: 'cancelled' }

    const key = transitionKey(worktreeId, operationId)
    const listeners = this.listeners.get(key) ?? new Set<Listener>()
    const { promise, resolve } = Promise.withResolvers<WaitResult>()
    const abort = () => resolve({ state: 'cancelled' })
    const timer = setTimeout(() => resolve({ state: 'timed-out' }), WORKTREE_WAIT_CAP_MS)
    this.listeners.set(key, listeners)
    listeners.add(resolve)
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await promise
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      listeners.delete(resolve)
      if (!listeners.size) this.listeners.delete(key)
    }
  }

  handleEvents(events: OrchestrationEvent[]) {
    if (!this.listeners.size) return
    for (const event of events) {
      if (event.type !== 'worktree.created' && event.type !== 'worktree.creation-failed') continue
      const { worktreeId, operationId } = event.payload
      const listeners = this.listeners.get(transitionKey(worktreeId, operationId))
      if (!listeners) continue
      const result = transition(event)
      for (const resolve of listeners) resolve(result)
    }
  }

  close() {
    this.shutdown.abort()
  }
}

function transitionKey(worktreeId: WorktreeId, operationId: CommandId) {
  return `${worktreeId}:${operationId}`
}

function transition(
  event: Extract<OrchestrationEvent, { type: 'worktree.created' | 'worktree.creation-failed' }>,
): Transition {
  if (event.type === 'worktree.created') return { state: 'ready' }
  return { state: 'creation-failed', errorCode: event.payload.errorCode }
}
