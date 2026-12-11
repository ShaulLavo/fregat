import { describe, expect, it } from 'vitest'
import { finallyAsync } from '../promises'

describe('finallyAsync', () => {
  it('settles after the cleanup with the original value', async () => {
    const order: string[] = []
    const value = await finallyAsync(Promise.resolve(1), async () => {
      await Promise.resolve()
      order.push('cleanup')
    })
    order.push('settled')
    expect(value).toBe(1)
    expect(order).toEqual(['cleanup', 'settled'])
  })

  it('keeps the rejection and still cleans up', async () => {
    let cleaned = false
    await expect(
      finallyAsync(Promise.reject(new Error('boom')), async () => {
        cleaned = true
      }),
    ).rejects.toThrow('boom')
    expect(cleaned).toBe(true)
  })

  it('reports a failing cleanup', async () => {
    await expect(
      finallyAsync(Promise.resolve(1), () => Promise.reject(new Error('cleanup'))),
    ).rejects.toThrow('cleanup')
  })
})
