import { useOptionalWorkspaceEditService } from '@/features/editor/state/workspace-edit-context'
import { useMutationAdmission } from '@/lib/workspace-edits/providers/file-mutations'

export function useWorkspaceMutationAllowed(): boolean {
  return useMutationAdmission(useOptionalWorkspaceEditService())
}
