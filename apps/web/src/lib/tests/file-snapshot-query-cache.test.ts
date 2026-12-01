import { filesystemPath } from '@/lib/documents/utils/identity'
import { QueryClient } from '@tanstack/react-query'
import { describe } from 'vitest'
import { expect, test as it } from '../../../test/fixtures'

import {
  FILE_SNAPSHOT_QUERY_GC_TIME_MS,
  FILE_SNAPSHOT_STALE_MS,
  activeFileSnapshotFenceCount,
  cancelFileSnapshotPath,
  ensureFileSnapshotQuery,
  evictFileSnapshotPath,
  fileSnapshotQueryOptions,
  freshCachedFileSnapshot,
  invalidateFileSnapshotPath,
  refetchFileSnapshotPath,
  setFileSnapshotQueryData,
} from '@/lib/files/file-snapshot-query-cache'
import { QueryObserver } from '@tanstack/react-query'
import { vi } from 'vitest'
import { pruneFileSnapshotQueryCache } from '@/lib/environments/state/file-snapshot-cache-policy'
import type { FileResult } from '@/lib/files/file-system-types'
import { fileSystemKeys } from '@/lib/requests/query-keys'

describe('file snapshot query cache policy', () => {
  it('applies a shorter gc time to file snapshot queries', () => {
    const client = new QueryClient()

    setFileSnapshotQueryData(client, file('repo/a.ts'))

    const query = client
      .getQueryCache()
      .find({ queryKey: fileSystemKeys.fileSnapshot('repo/a.ts') })
    expect(query?.gcTime).toBe(FILE_SNAPSHOT_QUERY_GC_TIME_MS)
  })

  it('evicts the oldest inactive file snapshot queries above the limit', () => {
    const client = new QueryClient()
    setFileSnapshotQueryData(client, file('repo/a.ts'), { updatedAt: 1 })
    setFileSnapshotQueryData(client, file('repo/b.ts'), { updatedAt: 2 })
    setFileSnapshotQueryData(client, file('repo/c.ts'), { updatedAt: 3 })
    client.setQueryData(fileSystemKeys.quickOpenFiles('repo', 'a'), ['repo/a.ts'])

    expect(pruneFileSnapshotQueryCache(client, 2)).toBe(1)
    expect(client.getQueryData(fileSystemKeys.fileSnapshot('repo/a.ts'))).toBeUndefined()
    expect(client.getQueryData(fileSystemKeys.fileSnapshot('repo/b.ts'))).toEqual(file('repo/b.ts'))
    expect(client.getQueryData(fileSystemKeys.fileSnapshot('repo/c.ts'))).toEqual(file('repo/c.ts'))
    expect(client.getQueryData(fileSystemKeys.quickOpenFiles('repo', 'a'))).toEqual(['repo/a.ts'])
  })

  it('does not re-read a file snapshot that is already fresh in the cache', async () => {
    const client = new QueryClient()
    let fetchCount = 0

    setFileSnapshotQueryData(client, file('repo/a.ts'))
    await ensureFileSnapshotQuery(client, filesystemPath('repo/a.ts'), {
      fetcher: async (path) => {
        fetchCount += 1
        return file(path)
      },
    })

    expect(fetchCount).toBe(0)
  })

  it('joins an in-flight read instead of starting a second one', async () => {
    const client = new QueryClient()
    let fetchCount = 0
    let resolveFetch!: () => void
    const fetchWait = new Promise<void>((resolve) => {
      resolveFetch = resolve
    })

    const firstRead = ensureFileSnapshotQuery(client, filesystemPath('repo/a.ts'), {
      fetcher: async (path) => {
        fetchCount += 1
        await fetchWait
        return file(path)
      },
    })
    const secondRead = ensureFileSnapshotQuery(client, filesystemPath('repo/a.ts'), {
      fetcher: async (path) => {
        fetchCount += 1
        return file(path)
      },
    })

    expect(fetchCount).toBe(1)
    resolveFetch()
    await Promise.all([firstRead, secondRead])
  })

  it('returns cached snapshots only while fresh, valid, and not invalidated', async () => {
    const client = new QueryClient()
    const path = filesystemPath('repo/a.ts')
    setFileSnapshotQueryData(client, file('repo/a.ts'), { updatedAt: 1000 })

    expect(freshCachedFileSnapshot(client, path, 1000 + FILE_SNAPSHOT_STALE_MS - 1)?.path).toBe(
      path,
    )
    expect(freshCachedFileSnapshot(client, path, 1000 + FILE_SNAPSHOT_STALE_MS)).toBeNull()

    await client.invalidateQueries({
      exact: true,
      queryKey: fileSystemKeys.fileSnapshot(path),
      refetchType: 'none',
    })
    expect(freshCachedFileSnapshot(client, path, 1000)).toBeNull()
  })

  it('reverts a late commit when invalidation fires between queryFn return and cache write', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const path = filesystemPath('repo/late-commit.ts')
    const queryKey = fileSystemKeys.fileSnapshot(path)

    const observer = new QueryObserver(client, {
      ...fileSnapshotQueryOptions(path, {
        fetcher: async () => {
          // Two microtasks places invalidation right after queryFn returns and before query.setData runs.
          queueMicrotask(() => {
            queueMicrotask(() => {
              void client.invalidateQueries({ exact: true, queryKey, refetchType: 'none' })
            })
          })
          return file(path)
        },
      }),
      retry: false,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      await vi.waitFor(() => expect(client.getQueryState(queryKey)?.fetchStatus).toBe('idle'))
      expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true)
      expect(client.getQueryData(queryKey)).toBeUndefined()
      expect(freshCachedFileSnapshot(client, path)).toBeNull()
      expect(activeFileSnapshotFenceCount(client)).toBe(0)
    } finally {
      unsubscribe()
      observer.destroy()
      client.clear()
    }
  })

  it('rejects a cancelled forced foreground refresh instead of returning reverted stale cache', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const path = filesystemPath('repo/forced-refresh.ts')
    const queryKey = fileSystemKeys.fileSnapshot(path)
    const stale = { ...file(path), content: 'v1', version: 'v1' }
    setFileSnapshotQueryData(client, stale)

    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const forced = ensureFileSnapshotQuery(client, path, {
      staleTime: 0,
      fetcher: async () => {
        started.resolve()
        await gate.promise
        return { ...file(path), content: 'v2', version: 'v2' }
      },
    })
    await started.promise
    await client.cancelQueries({ exact: true, queryKey })
    gate.resolve()

    await expect(forced).rejects.toMatchObject({ code: 'client.STALE_FILE_SNAPSHOT_READ' })
    expect(activeFileSnapshotFenceCount(client)).toBe(0)
    client.clear()
  })

  it('keeps fence tracking empty across unread-path churn and query removal', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    for (let index = 0; index < 200; index += 1) {
      const path = filesystemPath(`repo/churn-${index}.ts`)
      invalidateFileSnapshotPath(client, path)
      cancelFileSnapshotPath(client, path)
      evictFileSnapshotPath(client, path)
    }
    expect(activeFileSnapshotFenceCount(client)).toBe(0)

    const livePath = filesystemPath('repo/removed-midflight.ts')
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const observer = new QueryObserver(client, {
      ...fileSnapshotQueryOptions(livePath, {
        fetcher: async () => {
          started.resolve()
          await gate.promise
          return file(livePath)
        },
      }),
      retry: false,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      await started.promise
      expect(activeFileSnapshotFenceCount(client)).toBe(1)
      client.removeQueries({ exact: true, queryKey: fileSystemKeys.fileSnapshot(livePath) })
      expect(activeFileSnapshotFenceCount(client)).toBe(0)
    } finally {
      gate.resolve()
      unsubscribe()
      observer.destroy()
      client.clear()
    }
  })

  it('triggers a replacement active refetch when refetchFileSnapshotPath hits between queryFn return and commit', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const path = filesystemPath('repo/first-open-late-commit.ts')
    const queryKey = fileSystemKeys.fileSnapshot(path)

    let reads = 0
    const observer = new QueryObserver(client, {
      ...fileSnapshotQueryOptions(path, {
        fetcher: async () => {
          reads += 1
          if (reads === 1) {
            afterMicrotasks(3, () => {
              refetchFileSnapshotPath(client, path)
            })
            return { ...file(path), content: 'v1', version: 'v1' }
          }
          return { ...file(path), content: 'v2', version: 'v2' }
        },
      }),
      retry: false,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      await vi.waitFor(() => {
        const state = client.getQueryState<FileResult>(queryKey)
        expect(state?.status).toBe('success')
        expect(state?.fetchStatus).toBe('idle')
        expect(state?.data?.content).toBe('v2')
      })
      expect(reads).toBe(2)
      expect(activeFileSnapshotFenceCount(client)).toBe(0)
    } finally {
      unsubscribe()
      observer.destroy()
      client.clear()
    }
  })

  it('honors a caller staleTime longer than the default without throwing a false stale error', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const path = filesystemPath('repo/long-stale-time.ts')
    const cached = { ...file(path), content: 'cached-7s', version: 'v1' }
    setFileSnapshotQueryData(client, cached, { updatedAt: Date.now() - 7_000 })

    let reads = 0
    const result = await ensureFileSnapshotQuery(client, path, {
      staleTime: 10_000,
      fetcher: async () => {
        reads += 1
        return { ...file(path), content: 'network', version: 'v2' }
      },
    })

    expect(reads).toBe(0)
    expect(result).toEqual(cached)
    client.clear()
  })
})

function file(path: string): FileResult {
  return {
    content: path,
    mtimeMs: 1,
    path: filesystemPath(path),
    size: path.length,
    version: `test:1:${path.length}`,
  }
}

function afterMicrotasks(count: number, callback: () => void) {
  if (count <= 0) {
    callback()
    return
  }
  queueMicrotask(() => afterMicrotasks(count - 1, callback))
}
