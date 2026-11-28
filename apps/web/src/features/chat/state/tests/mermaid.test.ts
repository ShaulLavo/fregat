import { afterEach, vi } from 'vitest'
import { QueryObserver } from '@tanstack/query-core'
import { expect, test } from '../../../../../test/fixtures'
import {
  loadedMermaid,
  mermaidQueryOptions,
  setMermaidLoader,
} from '@/features/chat/state/markdown/mermaid'
import { resourceQueryClient } from '@/lib/resources/state/query-client'

afterEach(() => setMermaidLoader(null))

const request = () => ({ fontWaitMs: 0, signal: new AbortController().signal })
const mermaidAPI = { getDiagramFromText: async () => ({ parser: { parse() {} } }) }

test('concurrent fences share acquisition and a failed library can be requested again', async () => {
  let attempts = 0
  setMermaidLoader(async () => {
    attempts += 1
    if (attempts === 1) throw new Error('fixture import failure')
    return { mermaidAPI, initialize() {}, render: async () => ({ svg: '<svg />' }) }
  })
  const failed = await Promise.allSettled([
    resourceQueryClient.query(mermaidQueryOptions),
    resourceQueryClient.query(mermaidQueryOptions),
  ])
  expect(failed.map((result) => result.status)).toEqual(['rejected', 'rejected'])
  expect(attempts).toBe(1)
  expect(loadedMermaid()).toBeNull()
  expect(resourceQueryClient.getQueryState(mermaidQueryOptions.queryKey)?.status).toBe('error')
  const renderer = await resourceQueryClient.query(mermaidQueryOptions)
  expect(loadedMermaid()).toBe(renderer)
  expect(attempts).toBe(2)
})

test('renderer configuration remains owned by its diagram until rendering settles', async () => {
  let theme: unknown
  const gate = Promise.withResolvers<void>()
  const render = vi.fn(async (_id: string, text: string) => {
    if (text === 'first') await gate.promise
    return { svg: `${text}:${theme}` }
  })
  setMermaidLoader(async () => ({
    mermaidAPI,
    initialize: (config) => {
      theme = (config.themeVariables as { darkMode: boolean }).darkMode
    },
    render,
  }))
  const renderer = await resourceQueryClient.query(mermaidQueryOptions)
  const first = renderer.render(
    'first',
    { colorMode: 'dark', fontFamily: 'sans-serif', variables: {} },
    request(),
  )
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1))
  const second = renderer.render(
    'second',
    { colorMode: 'light', fontFamily: 'sans-serif', variables: {} },
    request(),
  )
  await Promise.resolve()
  expect(render).toHaveBeenCalledTimes(1)
  gate.resolve()
  expect(await first).toBe('first:true')
  expect(await second).toBe('second:false')
})

test('a diagram abandoned while queued never reaches Mermaid', async () => {
  const gate = Promise.withResolvers<void>()
  const render = vi.fn(async (_id: string, text: string) => {
    if (text === 'first') await gate.promise
    return { svg: text }
  })
  setMermaidLoader(async () => ({ mermaidAPI, initialize() {}, render }))
  const renderer = await resourceQueryClient.query(mermaidQueryOptions)
  const theme = { colorMode: 'dark', fontFamily: 'sans-serif', variables: {} } as const
  const first = renderer.render('first', theme, request())
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1))
  const abandoned = new AbortController()
  const second = renderer.render('abandoned', theme, { fontWaitMs: 0, signal: abandoned.signal })
  const third = renderer.render('third', theme, request())
  abandoned.abort()
  gate.resolve()
  expect(await first).toBe('first')
  expect(await third).toBe('third')
  await expect(second).rejects.toThrow()
  expect(render.mock.calls.map(([, text]) => text)).toEqual(['first', 'third'])
})

test('remounting a diagram does not retry a failed library import', async () => {
  const load = vi.fn(async () => {
    throw new Error('fixture import failure')
  })
  setMermaidLoader(load)
  await expect(resourceQueryClient.query(mermaidQueryOptions)).rejects.toThrow(
    'fixture import failure',
  )
  const observer = new QueryObserver(resourceQueryClient, mermaidQueryOptions)
  const unsubscribe = observer.subscribe(() => {})
  try {
    await vi.waitFor(() => expect(observer.getCurrentResult().fetchStatus).toBe('idle'))
    expect(load).toHaveBeenCalledTimes(1)
    expect(observer.getCurrentResult().status).toBe('error')
  } finally {
    unsubscribe()
    observer.destroy()
  }
})
