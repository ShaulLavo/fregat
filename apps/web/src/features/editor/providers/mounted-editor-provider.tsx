import type { ReactNode } from 'react'

import { MountedEditorContext } from '@/features/editor/state/document/mounted-editor-context'
import type { MountedEditorRegistry } from '@/features/editor/state/document/mounted-editor-registry'

export function MountedEditorProvider({
  children,
  registry,
}: {
  readonly children: ReactNode
  readonly registry: MountedEditorRegistry
}) {
  return <MountedEditorContext value={registry}>{children}</MountedEditorContext>
}
