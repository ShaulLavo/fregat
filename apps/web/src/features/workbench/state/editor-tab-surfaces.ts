import { createContext, use, type ComponentType } from 'react'
import type { EditorRenderDocument } from '@/lib/editor-documents/render-document'
import type { FilesystemPath, TabId } from '@/lib/documents/utils/types'
import { requireContext } from '@/lib/errors/require-context'

export type SettingsTabSurfaceProps = {
  readonly active: boolean
  readonly liveDocument: EditorRenderDocument | null
  readonly tabId: TabId
  readonly workspaceScope: FilesystemPath | null
}

type EditorTabSurfaces = {
  readonly Settings: ComponentType<SettingsTabSurfaceProps>
  readonly Search: ComponentType<{ readonly compact?: boolean; readonly rootPath: FilesystemPath }>
}

export const EditorTabSurfacesContext = createContext<EditorTabSurfaces | null>(null)

export function useEditorTabSurfaces() {
  const surfaces = use(EditorTabSurfacesContext)
  requireContext(surfaces, 'This tab needs a workspace surface.')
  return surfaces
}
