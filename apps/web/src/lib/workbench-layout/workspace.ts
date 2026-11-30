import { readTerminalNamespace } from '@/lib/platform/terminal-namespace'
import { createDefaultWorkbenchPanels, type WorkbenchPanels } from '@/lib/workbench-layout/panels'
import type {
  EditorViewScrollPosition,
  ReopenScrollPosition,
  TabContent,
} from '@/lib/documents/utils/types'

/** Each checkout keeps an independent editor slice. */
export type CachedWorkspaceSlice = {
  editorHistory: readonly TabContent[]
  recentlyClosedTabs: readonly TabContent[]
  reopenScrollPositions: readonly ReopenScrollPosition[]
  viewScrollPositions: readonly EditorViewScrollPosition[]
  workbenchPanels: WorkbenchPanels
}

export function emptyWorkspaceSlice(): CachedWorkspaceSlice {
  return {
    editorHistory: [],
    recentlyClosedTabs: [],
    reopenScrollPositions: [],
    viewScrollPositions: [],
    workbenchPanels: createDefaultWorkbenchPanels(readTerminalNamespace()),
  }
}
