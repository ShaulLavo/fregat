import type { QueryClient } from '@tanstack/react-query'
import type { ScopedStorage } from '@/lib/environments/state/scoped-storage'
import { createEditorRuntime } from '@/features/editor/state/runtime'
import { createEditorWorkspaceStore } from '@/lib/workbench-layout/workspace-store'
import type { EditorPreparedEnvironment } from '@/features/editor/state/document/prepared-document'
import { createSearchBufferStore } from '@/features/search/state/buffer-state'
import { SettingsSyncService } from '@/features/settings/state/sync-service'
import type { CachedWorkspaceState } from '@/features/workspace/state/cache'

export type WorkspaceEditorRuntime = ReturnType<typeof createWorkspaceEditorRuntime>

export function createWorkspaceEditorRuntime({
  queryClient,
  workspaceCache,
  storage,
  preparation,
}: {
  readonly queryClient: QueryClient
  readonly storage: ScopedStorage
  readonly workspaceCache: CachedWorkspaceState
  readonly preparation: EditorPreparedEnvironment
}) {
  const workspaceStore = createEditorWorkspaceStore(workspaceCache)
  const searchBufferStore = createSearchBufferStore({
    cachedByRootPath: workspaceCache.searchBuffers,
    rootPath: workspaceCache.rootFolder?.path ?? null,
  })
  return createEditorRuntime({
    queryClient,
    storage,
    preparation,
    workspaceStore,
    searchBufferStore,
    onHistorySettled: (rootPath) => searchBufferStore.getState().requestSearchRefresh(rootPath),
    settingsPersistence: (documents) => new SettingsSyncService(documents, queryClient),
  })
}
