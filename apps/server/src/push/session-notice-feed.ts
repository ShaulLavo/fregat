import {
  sessionNotice,
  sessionNotificationTransition,
  type EnvironmentId,
  type NotificationCursor,
  type OrchestrationShellScopeFrame,
  type SessionId,
  type SessionNotice,
  type WorktreeId,
} from '@workspace/contracts'

export type FedNotice = { readonly notice: SessionNotice; readonly worktreeId: WorktreeId }

/**
 * Reads one shell stream the way the tab does: the snapshot and any catch-up before
 * `synchronized` set the baseline silently, and only live changes announce.
 */
export function createSessionNoticeFeed(environmentId: EnvironmentId) {
  const cursors = new Map<SessionId, NotificationCursor>()
  let live = false

  return {
    accept(frame: OrchestrationShellScopeFrame): FedNotice[] {
      if (frame.kind === 'synchronized') {
        live = true
        return []
      }
      if (frame.kind === 'snapshot') {
        cursors.clear()
        for (const session of frame.snapshot.sessions) {
          cursors.set(session.id, sessionNotificationTransition(session).cursor)
        }
        return []
      }
      if (frame.kind !== 'delta') return []

      for (const sessionId of frame.delta.removedSessionIds) {
        cursors.delete(sessionId)
      }
      const notices: FedNotice[] = []
      for (const session of frame.delta.upsertedSessions) {
        const transition = sessionNotificationTransition(session, cursors.get(session.id))
        cursors.set(session.id, transition.cursor)
        const notice = live ? sessionNotice(environmentId, session, transition) : null
        if (notice) notices.push({ notice, worktreeId: session.worktreeId })
      }
      return notices
    },
  }
}
