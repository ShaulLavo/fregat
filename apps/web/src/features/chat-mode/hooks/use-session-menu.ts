import { useNavigation } from '@/hooks/use-navigation'
import type { SessionRailItem } from '@workspace/client-core/chat/rail/model'

import type { SessionActionsMenuContext } from '@/keymap/menus/utils/session-actions-menu'
import { openSessionRow, startSessionDraft } from '@/features/chat-mode/state/session-commands'
import { useSessionRailStore } from '@/features/chat-mode/state/session-rail-store'
import { sessionMenu } from '@/features/chat-mode/utils/session-menu'
import { useOpenProjectSettings } from '@/features/chat-mode/hooks/use-open-project-settings'

/** The rail row's menu: the shared session actions plus open, draft and project filter. */
export function useSessionMenuBuilder(session: SessionRailItem) {
  const navigation = useNavigation()
  const scope = useSessionRailStore((state) => state.scope)
  const setScope = useSessionRailStore((state) => state.setScope)
  const openProjectSettings = useOpenProjectSettings()

  const pullRequest = session.worktree.pullRequest
  return (actions: SessionActionsMenuContext) =>
    sessionMenu({
      ...actions,
      pullRequest:
        pullRequest?.status === 'found'
          ? {
              number: pullRequest.number,
              open: () => {
                window.open(pullRequest.url, '_blank', 'noopener,noreferrer')
              },
            }
          : undefined,
      newSession: () =>
        void startSessionDraft(
          navigation,
          { environmentId: session.environmentId, projectId: session.projectId },
          {
            baseWorktree: { environmentId: session.environmentId, worktreeId: session.worktree.id },
          },
        ),
      open: () => void openSessionRow(navigation, session),
      openProjectSettings: () =>
        openProjectSettings({
          ref: { environmentId: session.environmentId, projectId: session.projectId },
          title: session.projectTitle,
        }),
      scopedToProject: scope === session.projectGroupKey,
      scopeToProject: () => setScope(session.projectGroupKey),
    })
}
