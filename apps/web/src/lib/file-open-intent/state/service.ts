import { QueryObserver, type QueryClient } from '@tanstack/react-query'
import type { EnvironmentId } from '@workspace/contracts'

import { isPdfFile } from '@/lib/content/pdf-format'
import { filesystemPath } from '@/lib/documents/utils/identity'
import type { FilesystemPath, TabId } from '@/lib/documents/utils/types'
import { createClientInvariantError } from '@/lib/errors/structured-errors'
import type { FileSnapshot } from '@/lib/files/file-snapshot'
import {
  fileSnapshotQueryOptions,
  freshCachedFileSnapshot,
} from '@/lib/files/file-snapshot-query-cache'
import {
  hasPrefetchRoom,
  prefetchSurfaceEnabled,
  SPECULATIVE_PREFETCH_LIMIT,
} from '@/lib/intent-prefetch/state/scheduler'
import { fileSnapshotReads } from '@/lib/requests/query-keys'

const MAX_SPECULATIVE_FILE_BYTES = 1024 * 1024

let nextOwnerSequence = 0

export type FileOpenIntentInterest = { release(): void }

export type FileOpenIntentSource =
  | 'file-tree'
  | 'tab'
  | 'definition'
  | 'quick-open'
  | 'search'
  | 'problems'
  | 'references'
  | 'chat-link'

/** What raised the guess: a pointer path or hover, keyboard focus, a list's active row, a tab switch. */
export type FileOpenIntentTrigger = 'trajectory' | 'hover' | 'focus' | 'active-row' | 'adjacent-tab'

export type FileOpenIntent = {
  readonly knownSize?: number
  readonly path: FilesystemPath
  /** The root the guess was made in; omitted, the editor's current root. */
  readonly rootPath?: FilesystemPath
  readonly source: FileOpenIntentSource
  readonly tabId?: TabId
  readonly trigger?: FileOpenIntentTrigger
}

export type FileOpenIntentService = {
  prepare(intent: FileOpenIntent): FileOpenIntentInterest
}

export type FileOpenIntentServiceOwner = {
  readonly ownerId: string
  readonly service: FileOpenIntentService
  connect(): void
  disposeNow(): void
  scheduleDisconnect(): void
  setRelatedPrefetch(
    prefetchRelated: (rootPath: FilesystemPath, path: FilesystemPath) => Promise<unknown> | void,
  ): void
  setRoot(rootPath: FilesystemPath | null): void
}

export type FileOpenIntentServiceOwnerDependencies = {
  readonly environmentId?: EnvironmentId | null
  readonly hasLiveDocument: (path: FilesystemPath) => boolean
  readonly isActive: (path: FilesystemPath) => boolean
  /** The `prefetch.files` switch; read per intent. */
  readonly isEnabled?: () => boolean
  readonly isMounted: (path: FilesystemPath) => boolean
  readonly now?: () => number
  readonly ownerId?: string
  readonly prefetchRelated?: (
    rootPath: FilesystemPath,
    path: FilesystemPath,
  ) => Promise<unknown> | void
  readonly queryClient: QueryClient
}

const inertInterest: FileOpenIntentInterest = { release: () => undefined }

type SpeculativeReadEntry = {
  readonly key: string
  readonly observer: QueryObserver<FileSnapshot>
  readonly path: FilesystemPath
  readonly tokens: Set<object>
  unsubscribe: () => void
}

export function createFileOpenIntentServiceOwner(
  dependencies: FileOpenIntentServiceOwnerDependencies,
): FileOpenIntentServiceOwner {
  return new FileOpenIntentOwner(dependencies)
}

class FileOpenIntentOwner implements FileOpenIntentServiceOwner {
  readonly ownerId: string
  readonly service: FileOpenIntentService
  private readonly entries = new Map<string, SpeculativeReadEntry>()
  private readonly environmentKey: string
  private readonly isEnabled: () => boolean
  private readonly now: () => number
  private prefetchRelated:
    | ((rootPath: FilesystemPath, path: FilesystemPath) => Promise<unknown> | void)
    | null
  private connected = false
  private connectionGeneration = 0
  private disposed = false
  private rootPath: FilesystemPath | null = null

  constructor(private readonly dependencies: FileOpenIntentServiceOwnerDependencies) {
    this.ownerId = dependencies.ownerId ?? `file-open-intent:${++nextOwnerSequence}`
    this.environmentKey = dependencies.environmentId ?? 'default'
    this.isEnabled = dependencies.isEnabled ?? (() => prefetchSurfaceEnabled('files'))
    this.now = dependencies.now ?? (() => Date.now())
    this.prefetchRelated = dependencies.prefetchRelated ?? null
    this.service = {
      prepare: (intent) => this.prepare(intent),
    }
  }

  connect(): void {
    this.assertUsable('connect')
    this.connectionGeneration += 1
    this.connected = true
  }

  scheduleDisconnect(): void {
    this.assertUsable('scheduleDisconnect')
    if (!this.connected) return

    const generation = ++this.connectionGeneration
    queueMicrotask(() => {
      if (generation !== this.connectionGeneration || !this.connected) return
      this.disconnect()
    })
  }

  disposeNow(): void {
    if (this.disposed) return

    this.disposed = true
    this.connectionGeneration += 1
    this.disconnect()
  }

  setRoot(rootPath: FilesystemPath | null): void {
    this.assertUsable('setRoot')
    const canonicalRoot = rootPath ? canonicalPath(rootPath) : null
    if (canonicalRoot === this.rootPath) return

    this.rootPath = canonicalRoot
    this.clearEntries()
  }

  setRelatedPrefetch(
    prefetchRelated: (rootPath: FilesystemPath, path: FilesystemPath) => Promise<unknown> | void,
  ): void {
    this.assertUsable('setRelatedPrefetch')
    this.prefetchRelated = prefetchRelated
  }

  private prepare(intent: FileOpenIntent): FileOpenIntentInterest {
    if (!this.connected || this.disposed) return inertInterest
    if (!this.isEnabled()) return inertInterest

    const canonicalRoot = intent.rootPath ? canonicalPath(intent.rootPath) : this.rootPath
    if (!canonicalRoot || canonicalRoot !== this.rootPath) return inertInterest

    const canonical = canonicalPath(intent.path)
    if (!pathBelongsToRoot(canonical, canonicalRoot)) return inertInterest
    if (isPdfFile(canonical)) return inertInterest
    if (intent.knownSize !== undefined && intent.knownSize > MAX_SPECULATIVE_FILE_BYTES) {
      return inertInterest
    }
    if (this.dependencies.isActive(canonical)) return inertInterest
    if (this.dependencies.isMounted(canonical)) return inertInterest
    if (this.dependencies.hasLiveDocument(canonical)) return inertInterest

    const key = this.entryKey(canonicalRoot, canonical)
    const existing = this.entries.get(key)
    if (existing) return this.attachToken(existing)

    this.runRelatedPrefetch(canonicalRoot, canonical)
    if (freshCachedFileSnapshot(this.dependencies.queryClient, canonical, this.now())) {
      return inertInterest
    }

    return this.startSpeculativeRead(key, canonical)
  }

  private startSpeculativeRead(key: string, canonical: FilesystemPath): FileOpenIntentInterest {
    const queryOptions = fileSnapshotQueryOptions(canonical)
    const queryState = this.dependencies.queryClient.getQueryState<FileSnapshot>(
      queryOptions.queryKey,
    )
    const alreadyFetching = queryState?.fetchStatus === 'fetching'
    if (!alreadyFetching) {
      this.evictToMakeRoom()
      if (!hasPrefetchRoom('files', this.dependencies.queryClient, fileSnapshotReads, true)) {
        return inertInterest
      }
    }

    const token = {}
    const observer = new QueryObserver<FileSnapshot>(this.dependencies.queryClient, {
      ...queryOptions,
      refetchOnMount: true,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
      retry: false,
    })
    const entry: SpeculativeReadEntry = {
      key,
      observer,
      path: canonical,
      tokens: new Set([token]),
      unsubscribe: () => undefined,
    }
    this.entries.set(key, entry)

    let attached = false
    entry.unsubscribe = observer.subscribe((result) => {
      if (!attached || result.fetchStatus !== 'idle') return
      this.dropEntry(entry)
    })
    attached = true

    if (observer.getCurrentResult().fetchStatus === 'idle') {
      this.dropEntry(entry)
      return inertInterest
    }

    return { release: () => this.releaseToken(entry, token) }
  }

  private attachToken(entry: SpeculativeReadEntry): FileOpenIntentInterest {
    const token = {}
    entry.tokens.add(token)
    // Refresh insertion order so eviction always drops the stalest untouched interest first.
    this.entries.delete(entry.key)
    this.entries.set(entry.key, entry)
    return { release: () => this.releaseToken(entry, token) }
  }

  private releaseToken(entry: SpeculativeReadEntry, token: object): void {
    if (!entry.tokens.delete(token)) return
    if (entry.tokens.size > 0) return
    this.dropEntry(entry)
  }

  private evictToMakeRoom(): void {
    while (
      this.entries.size >= SPECULATIVE_PREFETCH_LIMIT ||
      (this.entries.size > 0 &&
        this.dependencies.queryClient.isFetching(fileSnapshotReads) >= SPECULATIVE_PREFETCH_LIMIT)
    ) {
      const oldest = this.entries.values().next().value
      if (!oldest) return
      this.dropEntry(oldest)
    }
  }

  private dropEntry(entry: SpeculativeReadEntry): void {
    if (this.entries.get(entry.key) !== entry) return
    this.entries.delete(entry.key)
    entry.tokens.clear()
    entry.unsubscribe()
    entry.observer.destroy()
  }

  private clearEntries(): void {
    for (const entry of Array.from(this.entries.values())) {
      this.dropEntry(entry)
    }
  }

  private disconnect(): void {
    this.connected = false
    this.clearEntries()
  }

  private entryKey(rootPath: FilesystemPath, path: FilesystemPath): string {
    return `${this.environmentKey}\0${this.ownerId}\0${rootPath}\0${path}`
  }

  private runRelatedPrefetch(rootPath: FilesystemPath, path: FilesystemPath): void {
    if (!this.prefetchRelated) return
    try {
      void Promise.resolve(this.prefetchRelated(rootPath, path)).catch(() => undefined)
    } catch {
      return
    }
  }

  private assertUsable(operation: string): void {
    if (!this.disposed) return
    throw createClientInvariantError(`Cannot ${operation} a disposed file-open intent owner`)
  }
}

function canonicalPath(value: FilesystemPath): FilesystemPath {
  const slashNormalized = value.replaceAll('\\', '/')
  const absolute = slashNormalized.startsWith('/')
  const segments: string[] = []
  for (const segment of slashNormalized.split('/')) {
    pushCanonicalSegment(segments, segment, absolute)
  }
  if (absolute) return filesystemPath(`/${segments.join('/')}`)
  return filesystemPath(segments.join('/'))
}

function pushCanonicalSegment(segments: string[], segment: string, absolute: boolean): void {
  if (!segment || segment === '.') return
  if (segment !== '..') {
    segments.push(segment)
    return
  }
  if (segments.length > 0 && segments[segments.length - 1] !== '..') {
    segments.pop()
    return
  }
  if (!absolute) segments.push('..')
}

function pathBelongsToRoot(path: FilesystemPath, root: FilesystemPath): boolean {
  if (path === root) return true
  if (root === '/') return path.startsWith('/')
  return path.startsWith(`${root}/`)
}
