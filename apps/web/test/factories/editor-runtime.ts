import { testScopedStorage } from './scoped-storage'
import type { QueryClient } from '@tanstack/react-query'

import { addressedWorkspaceCache } from '@/features/address/utils/cache'
import { parseAddress } from '@workspace/client-core/address/grammar'
import { createWorkspaceEditorRuntime } from '@/state/workspace-editor-runtime'
import { readSettingsMirror } from '@/lib/application/settings-boot-mirror'
import { readWorkspaceCache, type CachedWorkspaceState } from '@/features/workspace/state/cache'
import { activeServerOrigin, getClient } from '@/lib/environments/client'
import { registerEnvironmentQueryClient } from '@/lib/environments/state/query-clients'

export function createTestEditorRuntime(
  queryClient: QueryClient,
  workspaceCache: CachedWorkspaceState = addressedWorkspaceCache(
    readWorkspaceCache(testScopedStorage),
    parseAddress(window.location.href),
  ),
) {
  registerEnvironmentQueryClient(queryClient, activeServerOrigin(), getClient())
  return createWorkspaceEditorRuntime({
    storage: testScopedStorage,
    queryClient,
    workspaceCache,
    preparation: {
      appliedThemeContentHash: null,
      appliedThemeId: null,
      selectedThemeId: 'dark',
      syntaxHighlightingEnabled: readSettingsMirror()['editor.syntaxHighlighting.enabled'],
      analysisLimitMiCodeUnits: readSettingsMirror()['editor.largeFile.analysisLimitMiCodeUnits'],
      tabSize: readSettingsMirror()['editor.tabSize'],
    },
  })
}
