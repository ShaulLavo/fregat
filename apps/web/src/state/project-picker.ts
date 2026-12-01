import type { EnvironmentId, WorktreeId } from '@workspace/contracts'
import { readChatShell } from '@workspace/client-core/chat/snapshots'
import { transportFor } from '@/lib/chat-session/state/active-transports'
import {
  selectChatProjectionSlice,
  useChatProjectionStore,
} from '@/lib/chat-session/state/chat-projection-store'
import { createWorkspaceProjectCommand } from '@workspace/client-core/chat/commands'
import { dispatchChatCommand } from '@/lib/chat-session/utils/command-dispatch'
import { environmentClientFor } from '@/lib/environments/client'
import { confirmedEnvironmentOrigin } from '@/lib/environments/state/domain'
import { toClientError } from '@/lib/errors/client-error-taxonomy'
import type { ConfirmedMachine } from '@/lib/environments/utils/machines'
import { createClientInvariantError } from '@/lib/errors/structured-errors'
import type { NavigationResult } from '@/lib/navigation/result'

/**
 * Registers the folder as a project on its machine, then opens it; throws when the machine
 * refuses. Resolves with the chat projection already holding the project, so a draft can open
 * in `project` at once.
 */
export async function openMachineProject(
  openWorkspace: (target: {
    environmentId: EnvironmentId
    path: string
  }) => Promise<NavigationResult>,
  machine: ConfirmedMachine,
  path: string,
) {
  const transport = transportFor(machine.environmentId)
  const outcome = await dispatchChatCommand({
    action: 'workspace.machine_project_selected',
    command: createWorkspaceProjectCommand({ rootPath: path }),
    context: { environmentId: machine.environmentId, machine: machine.name, path },
    dispatchCommand: (command) => {
      if (!transport || transport.closed)
        throw createClientInvariantError(
          `Reconnect ${machine.label ?? machine.name} before adding a project.`,
        )
      return transport.dispatchCommand(command)
    },
  })
  if (!outcome.ok) throw toClientError(outcome.error)
  const project = outcome.result.result
  if (project && !projected(machine.environmentId, project.worktreeId)) {
    const snapshot = await readChatShell(
      environmentClientFor(confirmedEnvironmentOrigin(machine.environmentId)),
    )
    useChatProjectionStore.getState().syncShellSnapshot(machine.environmentId, snapshot)
  }
  const opened = await openWorkspace({ environmentId: machine.environmentId, path })
  return { opened, project }
}

function projected(environmentId: EnvironmentId, worktreeId: WorktreeId) {
  const slice = selectChatProjectionSlice(useChatProjectionStore.getState(), environmentId)
  return Boolean(slice.worktreeById[worktreeId])
}
