import { workspaceToken } from '@workspace/client-core/address/workspace'
import { environmentIdSchema, sessionIdSchema } from '@workspace/contracts'
import * as v from 'valibot'

import { parseAddressIntent, resolveIntentEnvironment } from '@/features/address/utils/intent'
import { testWorkspaceAddress } from '../../../../test/factories/workspace-address'
import { expect, test } from '../../../../test/fixtures'

const primaryId = v.parse(environmentIdSchema, '11111111-1111-4111-8111-111111111111')
const remoteId = v.parse(environmentIdSchema, '22222222-2222-4222-8222-222222222222')
const sessionId = v.parse(sessionIdSchema, '33333333-3333-4333-8333-333333333333')
const repoSegment = workspaceToken(testWorkspaceAddress('repo'))

test('parseAddressIntent applies traversal history targets in a single decode/normalize pass', () => {
  const environments = { primaryEnvironmentId: primaryId, knownEnvironmentIds: [primaryId] }
  const intent = parseAddressIntent(
    `/~${repoSegment}/workbench/f/a.ts?tabs=@~f/b.ts&log.find=needle`,
    environments,
    { target: { kind: 'sidebar-chat', chat: { kind: 'session', sessionId } } },
  )

  expect(intent.address.side).toBe('chat')
  expect(intent.address.chat).toBe(`t/${sessionId}`)
  expect(intent.sidebarChat).toEqual({ kind: 'session', sessionId })
  expect(intent.address.logs).toEqual({ find: 'needle' })
  expect(intent.editor).toEqual({ kind: 'file', path: 'a.ts' })

  const nullTarget = parseAddressIntent(
    `/~${repoSegment}/chat/t/${sessionId}?ed=f/a.ts&tool=editor&side=chat&chat=t/${sessionId}&log.find=first`,
    environments,
    { target: null },
  )
  expect(nullTarget.address.tool).toBeNull()
  expect(nullTarget.address.chat).toBeNull()
  expect(nullTarget.sidebarChat).toBeNull()
  expect(nullTarget.address.logs).toEqual({ find: 'first' })
})

test('resolveIntentEnvironment resolves environment identity without re-normalizing document, tabs, search, or logs', () => {
  const unresolved = parseAddressIntent(
    `/@${remoteId}/~${repoSegment}/workbench/f/a.ts?tabs=@~f/b.ts&s.q=hello&log.find=needle`,
    { primaryEnvironmentId: primaryId, knownEnvironmentIds: [primaryId] },
  )
  expect(unresolved.unavailable).toBe('The machine in this link is not available.')
  expect(unresolved.address.rejectedEnvironment).toBe(remoteId)

  const resolvedRemote = resolveIntentEnvironment(unresolved, {
    primaryEnvironmentId: primaryId,
    knownEnvironmentIds: [primaryId, remoteId],
  })
  expect(resolvedRemote.unavailable).toBeNull()
  expect(resolvedRemote.address.environmentId).toBe(remoteId)
  expect(resolvedRemote.address.rejectedEnvironment).toBeNull()
  // Unrelated normalized fields keep exact object references without re-parsing.
  expect(resolvedRemote.editor).toBe(unresolved.editor)
  expect(resolvedRemote.mainChat).toBe(unresolved.mainChat)
  expect(resolvedRemote.sidebarChat).toBe(unresolved.sidebarChat)
  expect(resolvedRemote.tabs).toBe(unresolved.tabs)
  expect(resolvedRemote.address.tabs).toBe(unresolved.address.tabs)
  expect(resolvedRemote.address.search).toBe(unresolved.address.search)
  expect(resolvedRemote.address.logs).toBe(unresolved.address.logs)

  // Normalizing a primary environment ID collapses to the local route cleanly.
  const resolvedPrimary = resolveIntentEnvironment(resolvedRemote, {
    primaryEnvironmentId: remoteId,
    knownEnvironmentIds: [remoteId],
  })
  expect(resolvedPrimary.address.environmentId).toBeNull()
  expect(resolvedPrimary.address.rejectedEnvironment).toBeNull()
  expect(resolvedPrimary.tabs).toBe(resolvedRemote.tabs)
})
