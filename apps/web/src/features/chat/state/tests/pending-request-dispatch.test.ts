import { MutationObserver } from '@tanstack/react-query'
import { approvalRequestIdSchema } from '@workspace/contracts'
import { createApprovalRespondCommand } from '@workspace/client-core/chat/commands'
import * as v from 'valibot'
import { test, expect } from '../../../../../test/fixtures'
import { createTestQueryClient } from '../../../../../test/providers'
import { sessionShell } from '../../../../../test/factories/chat'
import { unsupportedChatTransport } from '../../../../../test/factories/chat-transport'
import { pendingRequestMutationOptions } from '../pending-request-dispatch'

const session = sessionShell()
const requestId = v.parse(approvalRequestIdSchema, 'req-sync')
const input = {
  command: createApprovalRespondCommand({ requestId, sessionId: session.id, decision: 'accept' }),
  context: {},
  requestId,
}

test('response mutation stays pending until transport dispatch and its publication fence resolve', async () => {
  const dispatched = Promise.withResolvers<{ deduped: boolean; sequence: number; result: null }>()
  const transport = unsupportedChatTransport({
    dispatchCommand: () => dispatched.promise,
  })
  const client = createTestQueryClient()
  const observer = new MutationObserver(
    client,
    pendingRequestMutationOptions(transport, session.id),
  )
  const unsubscribe = observer.subscribe(() => {})
  let finished = false
  const result = observer.mutate(input).then(() => {
    finished = true
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  try {
    expect(finished).toBe(false)
    expect(observer.getCurrentResult().status).toBe('pending')
  } finally {
    dispatched.resolve({ deduped: false, sequence: 2, result: null })
    await result
    unsubscribe()
  }
  expect(observer.getCurrentResult().status).toBe('success')
  client.clear()
})

test('a rejected response remains a dispatch failure', async () => {
  const error = new Error('Approval rejected')
  const transport = unsupportedChatTransport({
    dispatchCommand: async () => {
      throw error
    },
  })
  const client = createTestQueryClient()
  const observer = new MutationObserver(
    client,
    pendingRequestMutationOptions(transport, session.id),
  )
  await expect(observer.mutate(input)).rejects.toBe(error)
  expect(observer.getCurrentResult().status).toBe('error')
  client.clear()
})
