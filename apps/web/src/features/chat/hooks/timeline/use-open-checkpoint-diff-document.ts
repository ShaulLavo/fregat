import { useEnvironmentId } from '@/lib/environments/hooks/use-environment-id'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import { useQueryClient } from '@tanstack/react-query'

import { useEditorCommands } from '@/features/editor/hooks/use-editor-commands'
import { documentTab } from '@/lib/documents/utils/tabs'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { checkpointRequest } from '@/lib/documents/utils/comparisons'
import { useEditorWorkspaceStoreApi } from '@/lib/workbench-layout/workspace-store'
import { checkpointAvailability } from '@/lib/comparisons/checkpoint-availability'
import {
  cachedCountedTurnDiff,
  checkpointFileDocument,
  checkpointDiffRetry,
  checkpointDiffRetryDelay,
  checkpointSessionDocument,
  checkpointFullSessionDiffInputForSummary,
  checkpointDiffInputForSummary,
  checkpointDiffQueryKey,
  checkpointTurnDocument,
  fetchCheckpointDiff,
  matchingCheckpointDiff,
} from '@/lib/comparisons/checkpoint-diff-query'
import type { ChatTurnDiffSummary } from '@workspace/client-core/chat/types'
import { useNavigation } from '@/hooks/use-navigation'
import { claimDiffIntent } from '@/lib/intent-prefetch/state/query-intent'

export function useOpenCheckpointDiffDocument() {
  const queryClient = useQueryClient()
  const environmentId = useEnvironmentId()
  const { selectContent } = useEditorCommands()
  const navigation = useNavigation()
  const workspaceStore = useEditorWorkspaceStoreApi()

  async function openCheckpointDiff(
    summary: ChatTurnDiffSummary,
    path?: string,
    replace?: boolean,
  ) {
    if (checkpointAvailability(summary).kind !== 'available') return false

    const rootPath = workspaceStore.getState().rootFolder?.path ?? null
    if (rootPath === null) return false
    const owner = filesystemPath(rootPath)
    const operation = navigation.getSnapshot()
    const displayInput = checkpointDiffInputForSummary(summary)
    const counted = cachedCountedTurnDiff(queryClient, displayInput)
    const ignoreWhitespace = counted === undefined
    const rangeInput = { ...displayInput, ignoreWhitespace }
    claimDiffIntent(queryClient, checkpointDiffQueryKey(rangeInput))
    const diffs = counted ?? (await rangeDiffs(rangeInput))
    if (navigation.getSnapshot() !== operation) return false
    if (!path) {
      const documentInput = checkpointTurnDocument(summary, owner, ignoreWhitespace)
      queryClient.setQueryData(
        checkpointDiffQueryKey(checkpointRequest(documentInput.source)),
        diffs,
      )
      const opened = await selectContent(documentTab(documentInput))
      if (opened.status !== 'applied') return false
      await rememberTurnScope(summary, null)

      return true
    }

    const diff = matchingCheckpointDiff(diffs, path) ?? diffs[0] ?? null
    const documentPath = diff?.path ?? path ?? summary.files[0]?.path
    if (!documentPath) return false

    const documentInput = checkpointFileDocument(
      summary,
      filesystemPath(documentPath),
      diff,
      owner,
      ignoreWhitespace,
    )
    // Seed only a diff we actually have: the viewer reads this key and treats a
    // seeded entry as final, so seeding an empty list for a file the range fetch
    // missed would pin the tab to "no changes" instead of letting it ask again.
    if (diff)
      queryClient.setQueryData(checkpointDiffQueryKey(checkpointRequest(documentInput.source)), [
        diff,
      ])
    const opened = await selectContent(documentTab(documentInput), replace)
    if (opened.status !== 'applied') return false
    await rememberTurnScope(summary, documentPath)

    return true
  }

  function rangeDiffs(input: ReturnType<typeof checkpointDiffInputForSummary>) {
    return queryClient.query({
      queryFn: ({ signal, client }) =>
        fetchCheckpointDiff(input, signal, clientForQueryClient(client)),
      queryKey: checkpointDiffQueryKey(input),
      retry: checkpointDiffRetry,
      retryDelay: checkpointDiffRetryDelay,
      staleTime: Infinity,
    })
  }

  async function openFullSessionCheckpointDiff(summary: ChatTurnDiffSummary) {
    if (checkpointAvailability(summary).kind !== 'available') return false

    const rootPath = workspaceStore.getState().rootFolder?.path ?? null
    if (rootPath === null) return false
    const owner = filesystemPath(rootPath)
    const operation = navigation.getSnapshot()
    const input = checkpointFullSessionDiffInputForSummary(summary)
    claimDiffIntent(queryClient, checkpointDiffQueryKey(input))
    const diffs = await queryClient.query({
      queryFn: ({ signal, client }) =>
        fetchCheckpointDiff(input, signal, clientForQueryClient(client)),
      queryKey: checkpointDiffQueryKey(input),
      retry: checkpointDiffRetry,
      retryDelay: checkpointDiffRetryDelay,
      staleTime: Infinity,
    })
    if (navigation.getSnapshot() !== operation) return false
    const documentInput = checkpointSessionDocument(summary, owner, true)
    queryClient.setQueryData(checkpointDiffQueryKey(checkpointRequest(documentInput.source)), diffs)
    return (await selectContent(documentTab(documentInput))).status === 'applied'
  }

  async function rememberTurnScope(summary: ChatTurnDiffSummary, filePath: string | null) {
    await navigation.setDiffScope(
      { filePath, kind: 'turn', turnId: summary.turnId },
      { environmentId, sessionId: summary.sessionId },
    )
  }

  return { openCheckpointDiff, openFullSessionCheckpointDiff }
}
