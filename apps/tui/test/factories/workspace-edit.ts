import path from 'node:path'
import { defaultBatchEditDriver, type BatchEditDriver } from 'server/testing'
import { createTuiError } from '@/host/utils/structured-errors'
import { createInProcessFetcher } from '../client'
import type { TestServer } from '../server'

export function createWorkspaceEditFaults() {
  const failures = new Set<string>()
  const driver: BatchEditDriver = {
    ...defaultBatchEditDriver,
    async rename(from, to) {
      if (failures.delete(path.basename(String(to))))
        throw createTuiError(
          'Injected filesystem rename failure.',
          'Retry after the injected failure.',
        )
      await defaultBatchEditDriver.rename(from, to)
    },
  }
  return { driver, failNextWrite: (filename: string) => failures.add(filename) }
}

export function loseNextBatchEditResponse(server: TestServer, pathname = '/fs/batch-edit') {
  const fetcher = createInProcessFetcher(server)
  let pending = true
  let requests = 0
  return Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(new Request(input, init).url)
      if (url.pathname === pathname) requests += 1
      const response = await fetcher(input, init)
      if (!pending || url.pathname !== pathname) return response
      pending = false
      return new Response('The response was lost.', { status: 503 })
    },
    {
      preconnect: () => undefined,
      requestCount: () => requests,
    },
  )
}
