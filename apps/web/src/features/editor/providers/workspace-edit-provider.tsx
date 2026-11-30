import { WorkspaceFileMutationsContext } from '@/lib/workspace-edits/providers/file-mutations'
import { WorkspaceTextChangesContext } from '@/lib/workspace-edits/providers/context'
import type { ReactNode } from 'react'

import {
  WorkspaceEditHostContext,
  type WorkspaceEditHost,
} from '@/lib/workspace-edits/providers/host-context'
import { WorkspaceEditServiceContext } from '@/features/editor/state/edit/workspace-edit-context'
import type { WorkspaceEditService } from '@/features/editor/state/edit/workspace-edit-service'

export function WorkspaceEditProvider({
  children,
  host,
  service,
}: {
  readonly children: ReactNode
  readonly host: WorkspaceEditHost
  readonly service: WorkspaceEditService
}) {
  return (
    <WorkspaceEditServiceContext value={service}>
      <WorkspaceTextChangesContext value={service}>
        <WorkspaceEditHostContext value={host}>
          <WorkspaceFileMutationsContext value={service}>{children}</WorkspaceFileMutationsContext>
        </WorkspaceEditHostContext>
      </WorkspaceTextChangesContext>
    </WorkspaceEditServiceContext>
  )
}
