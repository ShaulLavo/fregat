import type { CommandId, EnvironmentId, ModelSelection, WorktreeId } from '@workspace/contracts'
import { environmentClientFor } from '@/lib/environments/client'
import { confirmedEnvironmentOrigin } from '@/lib/environments/state/domain'
import { unwrapEdenResponse } from '@/lib/environments/eden-events'

export type StartPullRequestSessionInput = {
  commandId: CommandId
  environmentId: EnvironmentId
  worktreeId: WorktreeId
  reference: string
  modelSelection: ModelSelection
  signal: AbortSignal
}

export async function startPullRequestSession(input: StartPullRequestSessionInput) {
  const client = environmentClientFor(confirmedEnvironmentOrigin(input.environmentId))
  const response = await client.orchestration['pull-request-session'].post(
    {
      commandId: input.commandId,
      worktreeId: input.worktreeId,
      reference: input.reference,
      modelSelection: input.modelSelection,
      waitForCheckout: true,
    },
    { fetch: { signal: input.signal } },
  )
  return unwrapEdenResponse(response, {
    requireData: true,
    emptyMessage: 'The server did not say which session it started.',
  })
}
