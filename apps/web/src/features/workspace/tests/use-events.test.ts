import { describe, expect, it } from 'vitest'
import {
  affectedDirectoryPaths,
  affectedOpenFileRefreshPaths,
  mayTrustCachedSnapshot,
  planFetchedOpenFileRefresh,
  planWorkspaceFilesystemEvents,
  planWorkspaceReady,
} from '@/features/workspace/utils/event-model'

describe('affectedOpenFileRefreshPaths', () => {
  const root = 'repo'
  const openFiles = ['repo/a.ts', 'repo/b.ts', 'repo/src/c.ts']

  it('refreshes the exact open file for changed events', () => {
    const paths = affectedOpenFileRefreshPaths(
      [{ type: 'changed', path: 'repo/a.ts' }],
      openFiles,
      new Set(),
      root,
    )

    expect(paths).toEqual(['repo/a.ts'])
  })

  it('does not refresh sibling tabs for ordinary non-open changes', () => {
    const paths = affectedOpenFileRefreshPaths(
      [{ type: 'changed', path: 'repo/package.json' }],
      openFiles,
      new Set(),
      root,
    )

    expect(paths).toEqual([])
  })

  it('uses directory fallback for temporary save paths', () => {
    const paths = affectedOpenFileRefreshPaths(
      [{ type: 'changed', path: 'repo/.a.ts.tmp' }],
      openFiles,
      new Set(),
      root,
    )

    expect(paths).toEqual(['repo/a.ts', 'repo/b.ts'])
  })
})

describe('planWorkspaceFilesystemEvents', () => {
  const rootPath = 'repo'

  it('plans tree and open-file refresh operations for changed files', () => {
    const entry = treeEntry('repo/a.ts')
    const plan = planWorkspaceFilesystemEvents({
      events: [{ entry, path: 'repo/a.ts', type: 'changed' }],
      openFiles: [{ hasLiveDocument: true, isDirty: false, path: 'repo/a.ts' }],
      rootPath,
    })

    expect(plan).toEqual({
      openFileOperations: [{ path: 'repo/a.ts', reason: 'changed', type: 'refresh-open-file' }],
      shouldInvalidateGitState: true,
      treeOperations: [{ entries: [entry], type: 'patch-changed-tree-entries' }],
    })
  })

  it('retains clean and dirty editors when files are deleted externally', () => {
    const plan = planWorkspaceFilesystemEvents({
      events: [{ path: 'repo/src', type: 'deleted' }],
      openFiles: [
        { hasLiveDocument: false, isDirty: false, path: 'repo/src/a.ts' },
        { hasLiveDocument: true, isDirty: true, path: 'repo/src/b.ts' },
      ],
      rootPath,
    })

    expect(plan.openFileOperations).toEqual([
      { path: 'repo/src/a.ts', reason: 'deleted', type: 'refresh-open-file' },
      { path: 'repo/src/b.ts', reason: 'deleted', type: 'refresh-open-file' },
    ])
  })

  it('plans a refresh instead of discard when a deleted file is recreated', () => {
    const plan = planWorkspaceFilesystemEvents({
      events: [
        { path: 'repo/a.ts', type: 'deleted' },
        { path: 'repo/a.ts', type: 'created' },
      ],
      openFiles: [{ hasLiveDocument: true, isDirty: false, path: 'repo/a.ts' }],
      rootPath,
    })

    expect(plan.openFileOperations).toEqual([
      { path: 'repo/a.ts', reason: 'changed', type: 'refresh-open-file' },
    ])
  })

  it('plans rename and conflict operations for renamed open files', () => {
    const plan = planWorkspaceFilesystemEvents({
      events: [{ oldPath: 'repo/old', path: 'repo/new', type: 'renamed' }],
      openFiles: [
        { hasLiveDocument: false, isDirty: false, path: 'repo/old/a.ts' },
        { hasLiveDocument: true, isDirty: true, path: 'repo/old/b.ts' },
      ],
      rootPath,
    })

    expect(plan.openFileOperations).toEqual([
      { from: 'repo/old/a.ts', to: 'repo/new/a.ts', type: 'rename-open-file' },
      {
        localPath: 'repo/old/b.ts',
        remotePath: 'repo/new/b.ts',
        type: 'renamed-conflict',
      },
    ])
  })

  it('refuses to overwrite an occupied destination open file on incoming rename', () => {
    const plan = planWorkspaceFilesystemEvents({
      events: [{ oldPath: 'repo/b.ts', path: 'repo/a.ts', type: 'renamed', version: 'v2' }],
      openFiles: [
        { hasLiveDocument: true, isDirty: false, path: 'repo/b.ts' },
        { hasLiveDocument: true, isDirty: true, path: 'repo/a.ts' },
      ],
      rootPath,
    })

    expect(plan.openFileOperations).toEqual([
      { path: 'repo/b.ts', reason: 'deleted', type: 'refresh-open-file' },
      { path: 'repo/a.ts', reason: 'changed', type: 'refresh-open-file', version: 'v2' },
    ])
  })

  it('uses the last reported version when a rename destination changes again in the same batch', () => {
    const withNewerVersion = planWorkspaceFilesystemEvents({
      events: [
        { oldPath: 'repo/b.ts', path: 'repo/a.ts', type: 'renamed', version: 'v1' },
        { path: 'repo/a.ts', type: 'changed', version: 'v2' },
      ],
      openFiles: [{ hasLiveDocument: true, isDirty: true, path: 'repo/a.ts' }],
      rootPath,
    })

    expect(withNewerVersion.openFileOperations).toEqual([
      { path: 'repo/a.ts', reason: 'changed', type: 'refresh-open-file', version: 'v2' },
    ])

    const withUnversionedChange = planWorkspaceFilesystemEvents({
      events: [
        { oldPath: 'repo/b.ts', path: 'repo/a.ts', type: 'renamed', version: 'v1' },
        { path: 'repo/a.ts', type: 'changed' },
      ],
      openFiles: [{ hasLiveDocument: true, isDirty: true, path: 'repo/a.ts' }],
      rootPath,
    })

    expect(withUnversionedChange.openFileOperations).toEqual([
      { path: 'repo/a.ts', reason: 'changed', type: 'refresh-open-file' },
    ])
  })

  it('does not refresh changed open files without a live document', () => {
    const plan = planWorkspaceFilesystemEvents({
      events: [{ path: 'repo/a.ts', type: 'changed' }],
      openFiles: [{ hasLiveDocument: false, isDirty: false, path: 'repo/a.ts' }],
      rootPath,
    })

    expect(plan.openFileOperations).toEqual([])
  })
})

describe('workspace transaction event reconciliation', () => {
  const openFiles = [{ hasLiveDocument: true, isDirty: true, path: 'repo/a.ts' }]
  const isOwnEvent = (event: { readonly writeId?: string }) => event.writeId === 'operation-1'

  it('treats matching own batch-edit events as idempotent invalidation hints', () => {
    const entry = treeEntry('repo/a.ts')
    const plan = planWorkspaceFilesystemEvents({
      events: [{ entry, path: 'repo/a.ts', type: 'changed', writeId: 'operation-1' }],
      isOwnEvent,
      openFiles,
      rootPath: 'repo',
    })

    expect(plan).toEqual({
      openFileOperations: [],
      shouldInvalidateGitState: true,
      treeOperations: [{ entries: [entry], type: 'patch-changed-tree-entries' }],
    })
  })

  it('does not conflict or remap a dirty buffer on its own delete and rename replay', () => {
    const plan = planWorkspaceFilesystemEvents({
      events: [
        { oldPath: 'repo/a.ts', path: 'repo/b.ts', type: 'renamed', writeId: 'operation-1' },
        { path: 'repo/a.ts', type: 'deleted', writeId: 'operation-1' },
      ],
      isOwnEvent,
      openFiles,
      rootPath: 'repo',
    })

    expect(plan.openFileOperations).toEqual([])
    expect(plan.treeOperations).toEqual([{ path: 'repo', type: 'refresh-tree-directory' }])
  })

  it('treats the editor save echo as own', () => {
    const plan = planWorkspaceFilesystemEvents({
      events: [{ path: 'repo/a.ts', type: 'changed', writeId: 'operation-1' }],
      isOwnEvent,
      openFiles,
      rootPath: 'repo',
    })

    expect(plan.openFileOperations).toEqual([])
    expect(plan.shouldInvalidateGitState).toBe(true)
  })

  it('carries the reported disk version into an external change refresh', () => {
    const plan = planWorkspaceFilesystemEvents({
      events: [{ path: 'repo/a.ts', type: 'changed', version: 'sha256:v2', writeId: 'other' }],
      isOwnEvent,
      openFiles,
      rootPath: 'repo',
    })

    expect(plan.openFileOperations).toEqual([
      { path: 'repo/a.ts', reason: 'changed', type: 'refresh-open-file', version: 'sha256:v2' },
    ])
  })

  it('reconciles a later genuine external event by identity rather than timing', () => {
    const plan = planWorkspaceFilesystemEvents({
      events: [{ path: 'repo/a.ts', type: 'changed', writeId: 'other-operation' }],
      isOwnEvent,
      openFiles,
      rootPath: 'repo',
    })

    expect(plan.openFileOperations).toEqual([
      { path: 'repo/a.ts', reason: 'changed', type: 'refresh-open-file' },
    ])
  })
})

describe('mayTrustCachedSnapshot', () => {
  it('rereads disk after watch registration even when the snapshot is fresh', () => {
    expect(
      mayTrustCachedSnapshot({ path: 'a', reason: 'ready', type: 'refresh-open-file' }, 'v1'),
    ).toBe(false)
  })

  it('reads disk for a change whose version the snapshot does not hold', () => {
    const refresh = {
      path: 'a',
      reason: 'changed',
      type: 'refresh-open-file',
      version: 'v2',
    } as const
    expect(mayTrustCachedSnapshot(refresh, 'v1')).toBe(false)
    expect(mayTrustCachedSnapshot(refresh, undefined)).toBe(false)
    expect(mayTrustCachedSnapshot(refresh, 'v2')).toBe(true)
  })

  it('reads disk for a change with no reported version', () => {
    expect(
      mayTrustCachedSnapshot({ path: 'a', reason: 'changed', type: 'refresh-open-file' }, 'v1'),
    ).toBe(false)
  })
})

describe('planWorkspaceReady', () => {
  it('re-reads every open file with a live document, dirty ones included', () => {
    const plan = planWorkspaceReady({
      openFiles: [
        { hasLiveDocument: true, isDirty: false, path: 'repo/a.ts' },
        { hasLiveDocument: true, isDirty: true, path: 'repo/b.ts' },
        { hasLiveDocument: false, isDirty: false, path: 'repo/c.ts' },
      ],
      rootPath: 'repo',
    })

    expect(plan).toEqual({
      openFileOperations: [
        { path: 'repo/a.ts', reason: 'ready', type: 'refresh-open-file' },
        { path: 'repo/b.ts', reason: 'ready', type: 'refresh-open-file' },
      ],
      shouldInvalidateGitState: true,
      treeOperations: [{ path: 'repo', type: 'refresh-ready-tree' }],
    })
  })
})

describe('planFetchedOpenFileRefresh', () => {
  it('replaces matching text even when the buffer is dirty', () => {
    const operation = planFetchedOpenFileRefresh({
      baseVersion: 'v1',
      liveText: 'same',
      isDirty: true,
      path: 'repo/a.ts',
      remoteText: 'same',
      remoteVersion: 'v2',
    })

    expect(operation).toEqual({
      path: 'repo/a.ts',
      type: 'replace-open-file',
    })
  })

  it('leaves a dirty document alone while the disk still holds its base', () => {
    const operation = planFetchedOpenFileRefresh({
      baseVersion: 'v1',
      liveText: 'local',
      isDirty: true,
      path: 'repo/a.ts',
      remoteText: 'remote',
      remoteVersion: 'v1',
    })

    expect(operation).toEqual({ path: 'repo/a.ts', type: 'unchanged-open-file' })
  })

  it('plans a conflict for dirty documents whose disk version moved', () => {
    const operation = planFetchedOpenFileRefresh({
      baseVersion: 'v1',
      liveText: 'local',
      isDirty: true,
      path: 'repo/a.ts',
      remoteText: 'remote',
      remoteVersion: 'v2',
    })

    expect(operation).toEqual({
      path: 'repo/a.ts',
      type: 'changed-conflict',
    })
  })

  it('replaces clean documents with the remote text', () => {
    const operation = planFetchedOpenFileRefresh({
      baseVersion: 'v1',
      liveText: 'local',
      isDirty: false,
      path: 'repo/a.ts',
      remoteText: 'remote',
      remoteVersion: 'v2',
    })

    expect(operation).toEqual({
      path: 'repo/a.ts',
      type: 'replace-open-file',
    })
  })
})

describe('affectedDirectoryPaths', () => {
  it('does not refresh tree directories for temporary save files', () => {
    const paths = affectedDirectoryPaths(
      [
        { type: 'created', path: 'repo/.a.ts.ulid.tmp' },
        { type: 'deleted', path: 'repo/.a.ts.ulid.tmp' },
      ],
      'repo',
    )

    expect(Array.from(paths)).toEqual([])
  })

  it('refreshes tree directories for real created files', () => {
    const paths = affectedDirectoryPaths([{ type: 'created', path: 'repo/src/new.ts' }], 'repo')

    expect(Array.from(paths)).toEqual(['repo/src'])
  })
})

function treeEntry(path: string) {
  return {
    birthtimeMs: 1,
    mtimeMs: 2,
    name: path.split('/').at(-1) ?? path,
    path,
    size: 3,
    type: 'file' as const,
    version: `test:2:${path}`,
  }
}

describe('conflict resolution event reconciliation', () => {
  const openFiles = [{ hasLiveDocument: true, isDirty: true, path: 'repo/a.ts' }]
  const isOwnEvent = (event: { readonly writeId?: string }) => event.writeId === 'resolution-1'

  it.each(['created', 'changed'] as const)(
    'keeps tree and Git effects for its own %s event',
    (type) => {
      const event = {
        entry: treeEntry('repo/a.ts'),
        type,
        path: 'repo/a.ts',
        origin: 'conflict-editor-resolution',
        writeId: 'resolution-1',
      }
      const plan = planWorkspaceFilesystemEvents({
        events: [event],
        isOwnEvent,
        openFiles,
        rootPath: 'repo',
      })
      expect(plan.openFileOperations).toEqual([])
      expect(plan.treeOperations.length).toBeGreaterThan(0)
      expect(plan.shouldInvalidateGitState).toBe(true)
    },
  )

  it.each([undefined, 'another-resolution'])('keeps external writes with ID %s', (writeId) => {
    const plan = planWorkspaceFilesystemEvents({
      events: [{ type: 'changed', path: 'repo/a.ts', writeId }],
      isOwnEvent,
      openFiles,
      rootPath: 'repo',
    })
    expect(plan.openFileOperations).toEqual([
      { path: 'repo/a.ts', reason: 'changed', type: 'refresh-open-file' },
    ])
  })

  it('preserves an external change batched with an owned resolution event', () => {
    const plan = planWorkspaceFilesystemEvents({
      events: [
        { type: 'changed', path: 'repo/a.ts', writeId: 'resolution-1' },
        { type: 'deleted', path: 'repo/a.ts' },
      ],
      isOwnEvent,
      openFiles,
      rootPath: 'repo',
    })
    expect(plan.openFileOperations).toEqual([
      { type: 'refresh-open-file', reason: 'deleted', path: 'repo/a.ts' },
    ])
  })
})
