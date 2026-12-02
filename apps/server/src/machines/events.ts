import type { MachineEvent } from '@workspace/contracts'
import { AsyncQueue } from '../async-queue'
import { recordProcessWarning } from '../observability'

type Listener = { client: string; queue: AsyncQueue<MachineEvent> }

export class MachineEvents {
  private readonly listeners = new Set<Listener>()
  private closed = false

  publish(event: MachineEvent, client?: string) {
    for (const listener of Array.from(this.listeners)) {
      if (client && listener.client !== client) continue
      listener.queue.push(event)
    }
  }

  hasClient(client: string) {
    return [...this.listeners].some((listener) => listener.client === client)
  }

  async *subscribe(client: string, initial: readonly MachineEvent[], signal: AbortSignal) {
    if (this.closed) return

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      this.listeners.delete(listener)
      listener.queue.close()
    }
    const listener: Listener = {
      client,
      queue: new AsyncQueue({
        initial,
        signal,
        onOverflow: () => {
          recordProcessWarning('machines.events.queue_overflow', { area: 'machines', client })
          cleanup()
        },
      }),
    }
    if (listener.queue.closed) return

    this.listeners.add(listener)
    try {
      yield* listener.queue
    } finally {
      cleanup()
    }
  }

  close() {
    this.closed = true
    for (const listener of Array.from(this.listeners)) listener.queue.close()
  }
}
