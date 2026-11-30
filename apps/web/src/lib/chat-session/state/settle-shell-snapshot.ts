import type { EnvironmentId } from '@workspace/contracts'

import { useChatProjectionStore } from '@/lib/chat-session/state/chat-projection-store'
import { fetchOrchestrationShellSnapshotHttp } from '@/lib/chat-session/transport/orchestration-http-snapshots'
import { environmentClientFor } from '@/lib/environments/client'
import { confirmedEnvironmentOrigin } from '@/lib/environments/state/domain'

export async function settleShellSnapshot(environmentId: EnvironmentId) {
  const client = environmentClientFor(confirmedEnvironmentOrigin(environmentId))
  const snapshot = await fetchOrchestrationShellSnapshotHttp(client)
  useChatProjectionStore.getState().syncShellSnapshot(environmentId, snapshot)
}
