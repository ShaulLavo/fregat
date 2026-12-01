import type { BatchEditOperation, BatchEditResult } from '@workspace/contracts'
import type { Client } from '../transport/client'
import { createRpcError } from '../transport/rpc-error'

export async function commitWorkspaceEdits({
  client,
  rootPath,
  operations,
  signal,
  writeId = crypto.randomUUID(),
}: {
  client: Client
  rootPath: string
  operations: readonly BatchEditOperation[]
  signal: AbortSignal
  writeId?: string
}): Promise<BatchEditResult> {
  const response = await client.fs['batch-edit'].post(
    {
      operations,
      workspace: rootPath,
      writeId,
    },
    { fetch: { signal } },
  )
  if (response.error) throw createRpcError(response.error)
  return response.data
}
