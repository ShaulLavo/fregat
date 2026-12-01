import type { EnvironmentId } from '@workspace/contracts'
import type { ScopedStorage } from '@/lib/environments/state/scoped-storage'
import { hydrateChatInputDraftStoreFromStorage } from '@/features/chat/state/chat-input-draft-store'
import { hydrateChatChangedFilesExpansionStoreFromStorage } from '@/features/chat/state/chat-changed-files-expansion-store'
import { hydrateSessionDiffScopeStoreFromStorage } from '@/lib/chat-session/state/session-diff-scope-store'
import { initializePromptStashStore } from '@/features/chat/state/prompt-stash-store'
import { hydrateSessionReadStore } from '@/lib/session-history/state/read-store'
import { hydrateSessionRailCollapse } from '@/features/chat-mode/state/session-rail-store'
import {
  readSessionSelectionCache,
  writeSessionSelectionCache,
} from '@/features/workspace/state/cache'
import { registerMainChatPersistence } from '@/lib/navigation/route-selection'

const initialized = new Set<EnvironmentId>()

export function initializeEnvironmentPersistence(storage: ScopedStorage) {
  if (initialized.has(storage.environmentId)) return
  hydrateChatInputDraftStoreFromStorage(storage)
  hydrateChatChangedFilesExpansionStoreFromStorage(storage)
  hydrateSessionDiffScopeStoreFromStorage(storage)
  initializePromptStashStore(storage)
  hydrateSessionReadStore(storage)
  hydrateSessionRailCollapse(storage)
  registerMainChatPersistence(storage.environmentId, {
    read: () => readSessionSelectionCache(storage),
    write: (selection) => writeSessionSelectionCache(storage, selection),
  })
  initialized.add(storage.environmentId)
}
