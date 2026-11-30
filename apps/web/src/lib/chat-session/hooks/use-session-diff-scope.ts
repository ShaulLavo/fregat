import { useChatProjection } from '@/lib/chat-session/hooks/use-chat-projection'
import {
  scopedSessionKey,
  type EnvironmentId,
  type ScopedSessionRef,
  type SessionId,
  type TurnId,
} from '@workspace/contracts'
import type { ChatTurnDiffSummary } from '@workspace/client-core/chat/types'
import { useEffect } from 'react'

import { useSessionDiffScopeStore } from '@/lib/chat-session/state/session-diff-scope-store'
import {
  DEFAULT_SESSION_DIFF_SCOPE,
  reconcileSessionDiffScope,
  type SessionDiffScope,
} from '@/lib/chat-session/utils/session-diff-scope-storage'

const NO_TURN_IDS: readonly TurnId[] = []

/**
 * The active session's remembered diff pick, already reconciled against the turns
 * that still exist. Reconciliation happens twice on purpose: purely during
 * render, so the first paint after a revert never shows a turn that is gone, and
 * once through the store so the persisted pick stops naming a dead turn.
 */
export function useSessionDiffScope({
  environmentId,
  sessionId,
  navigationPending,
  openCheckpointDiff,
  setDiffScope,
}: {
  readonly environmentId: EnvironmentId
  readonly sessionId: SessionId | null
  readonly navigationPending: boolean
  readonly openCheckpointDiff: (
    summary: ChatTurnDiffSummary,
    path: string,
    replace?: boolean,
  ) => Promise<boolean>
  readonly setDiffScope: (scope: SessionDiffScope, ref: ScopedSessionRef) => void
}) {
  const turnIds = useChatProjection(environmentId, (state) =>
    sessionId ? (state.turnDiffIdsBySessionId[sessionId] ?? NO_TURN_IDS) : NO_TURN_IDS,
  )
  const summaryByTurnId = useChatProjection(environmentId, (state) =>
    sessionId ? state.turnDiffSummaryBySessionId[sessionId] : undefined,
  )
  const key = sessionId ? scopedSessionKey({ environmentId, sessionId }) : null
  const storedScope = useSessionDiffScopeStore(
    (state) =>
      (key ? state.scopeBySessionKey[key]?.scope : undefined) ?? DEFAULT_SESSION_DIFF_SCOPE,
  )
  const scope = reconcileSessionDiffScope(storedScope, turnIds) ?? storedScope
  const turnSummary = scope.kind === 'turn' ? (summaryByTurnId?.[scope.turnId] ?? null) : null
  const latestTurnId = turnIds.at(-1) ?? null

  useEffect(() => {
    if (!sessionId || navigationPending) return

    const reconciled = reconcileSessionDiffScope(storedScope, turnIds)
    if (reconciled)
      setDiffScope(reconciled, {
        environmentId,
        sessionId,
      })
  }, [setDiffScope, navigationPending, sessionId, storedScope, turnIds, environmentId])

  function selectScope(next: SessionDiffScope) {
    if (!sessionId) return

    setDiffScope(next, { environmentId, sessionId })
  }

  return {
    latestTurnId,
    scope,
    /** Switching to turn scope shows the turn; opening a file in it is a separate act. */
    selectTurnScope: (turnId: TurnId) => selectScope({ filePath: null, kind: 'turn', turnId }),
    selectWorkingTreeScope: () => selectScope({ kind: 'working-tree' }),
    /** Opens one file of the scoped turn; the open records the pick on its own. */
    openTurnFile: (path: string, replace?: boolean) => {
      if (!turnSummary) return

      void openCheckpointDiff(turnSummary, path, replace)
    },
    turnSummary,
  }
}

export type SessionDiffScopeState = ReturnType<typeof useSessionDiffScope>
