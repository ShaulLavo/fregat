export type LogOrderKey = readonly [timestamp: number, generation: string, offset: number]

export function compareLogOrder(left: LogOrderKey, right: LogOrderKey) {
  return left[0] - right[0] || lexical(left[1], right[1]) || left[2] - right[2]
}

export function encodeLogPosition(position: readonly unknown[]) {
  return Buffer.from(JSON.stringify(position)).toString('base64url')
}

export function decodeLogOrder(cursor: string): LogOrderKey | null {
  const value = decodePosition(cursor)
  if (!value || value.length !== 3 || typeof value[0] !== 'number' || !Number.isFinite(value[0]))
    return null
  const [timestamp, generation, offset] = value
  if (typeof generation !== 'string' || typeof offset !== 'number') return null
  if (!Number.isSafeInteger(offset) || offset < 0) return null
  return [timestamp, generation, offset]
}

export function logRecordId(generation: string, offset: number) {
  return `${generation}!${offset.toString(16).padStart(14, '0')}`
}

export function decodeLogRecord(id: string): readonly [generation: string, offset: number] | null {
  const split = id.lastIndexOf('!')
  if (split <= 0) return null
  const position = id.slice(split + 1)
  if (!/^[0-9a-f]{14}$/u.test(position)) return null
  const offset = Number.parseInt(position, 16)
  if (!Number.isSafeInteger(offset) || offset < 0) return null
  return [id.slice(0, split), offset]
}

function decodePosition(token: string): readonly unknown[] | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
    return Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

function lexical(left: string, right: string) {
  if (left < right) return -1
  return left === right ? 0 : 1
}

export class LogPageWinners<T extends { order: LogOrderKey }> {
  private readonly items: T[] = []
  private readonly capacity: number

  constructor(capacity: number) {
    this.capacity = capacity
  }

  add(event: T) {
    if (this.items.length < this.capacity) {
      this.items.push(event)
      this.raise(this.items.length - 1)
      return
    }
    if (compareLogOrder(event.order, this.items[0]!.order) <= 0) return
    this.items[0] = event
    this.lower()
  }

  newestFirst() {
    return this.items.toSorted((left, right) => compareLogOrder(right.order, left.order))
  }

  private raise(index: number) {
    const event = this.items[index]!
    let next = index
    while (next > 0) {
      const parent = (next - 1) >> 1
      const previous = this.items[parent]!
      if (compareLogOrder(event.order, previous.order) >= 0) break
      this.items[next] = previous
      next = parent
    }
    this.items[next] = event
  }

  private lower() {
    const event = this.items[0]!
    let next = 0
    while (next * 2 + 1 < this.items.length) {
      const child = this.smallerChild(next)
      const previous = this.items[child]!
      if (compareLogOrder(event.order, previous.order) <= 0) break
      this.items[next] = previous
      next = child
    }
    this.items[next] = event
  }

  private smallerChild(parent: number) {
    const left = parent * 2 + 1
    const right = left + 1
    if (right === this.items.length) return left
    return compareLogOrder(this.items[left]!.order, this.items[right]!.order) <= 0 ? left : right
  }
}
