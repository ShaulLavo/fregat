import { useQueryClient } from '@tanstack/react-query'
import { useWorkspaceFileOperationOwner } from '@/lib/workspace-edits/providers/host-context'
import { useEditorConflictStoreApi } from '@/features/editor/state/conflict-state'
import { useEditorDocumentStoreApi } from '@/features/editor/state/document/document-state'
import { useEffect, useMemo } from 'react'

import { ConflictEditorResolutionCoordinator } from '@/features/workspace/state/conflict-editor-resolution'
import { useEditorCommands } from '@/features/editor/hooks/use-editor-commands'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'

export function useConflictEditorResolution() {
  const queryClient = useQueryClient()
  const conflictStore = useEditorConflictStoreApi()
  const documentStore = useEditorDocumentStoreApi()
  const { getRoot, issueWriteId } = useWorkspaceFileOperationOwner()
  const commands = useEditorCommands()
  // Required stable identity: the coordinator owns debounce state and in-flight writes across
  // editor renders, so rebuilding it would drop them.
  const coordinator = useMemo(
    () =>
      new ConflictEditorResolutionCoordinator({
        client: clientForQueryClient(queryClient),
        conflictStore,
        documentStore,
        queryClient,
        getOperationRoot: getRoot,
        issueWriteId,
        discardLiveEditorDocument: commands.discardLiveEditorDocument,
        renameLiveEditorDocument: commands.renameLiveEditorDocument,
      }),
    [commands, conflictStore, documentStore, getRoot, issueWriteId, queryClient],
  )
  useEffect(() => coordinator.connect(), [coordinator])
  return coordinator.schedule
}
