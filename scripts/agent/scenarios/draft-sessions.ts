import type { Page } from 'playwright'
import * as v from 'valibot'
import {
  orchestrationWsClientMessageSchema,
  orchestrationWsServerMessageSchema,
  type OrchestrationWsError,
  type SessionId,
  type SessionTurnStartCommand,
} from '../../../packages/contracts/src/index'

import { createGitFixture, fixtureGit, releaseFixture } from '../fixture-workspace'
import { selectors } from '../selectors'
import { dispatch, readShell } from './chat-verification'

export async function routeDraftStarts(
  page: Page,
  intercept: (
    command: SessionTurnStartCommand,
  ) => 'forward' | 'hold-request' | 'hold-reply' | { refuse: string } | { failAfterCommit: string },
  blockSessionRead?: (sessionId: string | null | undefined) => boolean,
) {
  await page.routeWebSocket(/\/orchestration\/rpc/, (socket) => {
    const server = socket.connectToServer()
    const replacedReplies = new Map<string, OrchestrationWsError | null>()
    const sessions = new Map<string, SessionId>()
    const fail = (requestId: string, error: OrchestrationWsError) =>
      socket.send(JSON.stringify({ kind: 'response', requestId, ok: false, error }))
    socket.onMessage((message) => {
      const request = parseRpcMessage(message)
      if (request?.kind === 'subscribe' && request.method === 'subscribeSession')
        sessions.set(request.subscriptionId, request.sessionId)
      if (request?.kind !== 'request') return server.send(message)
      if (request.method === 'replayEvents' && blockSessionRead?.(request.input.sessionId))
        return fail(request.requestId, { message: 'Fixture paused replay.', status: 503 })
      if (request.method !== 'dispatchCommand' || request.command.type !== 'session.turn.start')
        return server.send(message)
      const route = intercept(request.command)
      if (route === 'hold-request') return
      if (typeof route === 'object' && 'refuse' in route)
        return fail(request.requestId, {
          message: route.refuse,
          status: 409,
          commandReceipt: 'rejected',
        })
      if (route === 'hold-reply') replacedReplies.set(request.requestId, null)
      if (typeof route === 'object' && 'failAfterCommit' in route)
        replacedReplies.set(request.requestId, { message: route.failAfterCommit, status: 500 })
      server.send(message)
    })
    server.onMessage((message) => {
      const response = v.safeParse(orchestrationWsServerMessageSchema, JSON.parse(String(message)))
      if (
        response.success &&
        response.output.kind === 'subscription.next' &&
        blockSessionRead?.(sessions.get(response.output.subscriptionId))
      )
        return
      if (!response.success || response.output.kind !== 'response') return socket.send(message)
      const { requestId } = response.output
      const replaced = replacedReplies.get(requestId)
      if (replaced === undefined) return socket.send(message)
      replacedReplies.delete(requestId)
      if (replaced && response.output.ok) fail(requestId, replaced)
      else if (replaced) socket.send(message)
    })
  })
}

function parseRpcMessage(message: string | Buffer) {
  const request = v.safeParse(orchestrationWsClientMessageSchema, JSON.parse(String(message)))
  return request.success ? request.output : null
}

export function routeSessionSnapshots(page: Page, blocked: (sessionId: string | null) => boolean) {
  return page.route(/\/orchestration\/session-detail(?:\?|$)/, (route) => {
    const sessionId = new URL(route.request().url()).searchParams.get('sessionId')
    return blocked(sessionId) ? route.abort('connectionreset') : route.continue()
  })
}

/**
 * A vacated main chat is a draft: `t/new` until the composer claims an id, then `t/draft-<uuid>`
 * (`chatReferenceForToken` maps both to `{ kind: 'draft' }`), so a wait or assertion for the draft
 * URL accepts either form.
 */
export function isDraftChatUrl(url: URL) {
  const path = decodeURIComponent(url.href)
  return /\/t\/new(?:[/?]|$)/.test(path) || /\/t\/draft-[^/?]+/.test(path)
}

/** A committed fixture repository with the given extra branches, for new-worktree drafts. */
export async function draftFixture(name: string, branches: readonly string[] = []) {
  const fixture = await createGitFixture(name)
  await fixtureGit(fixture, ['commit', '--quiet', '--allow-empty', '-m', 'initial'])
  for (const branch of branches) await fixtureGit(fixture, ['branch', branch])
  return { path: fixture, release: () => releaseFixture(fixture) }
}

/** Pins the project to the isolated provider, so no draft spends real tokens, and opens a new draft. */
export async function openIsolatedDraft(
  page: Page,
  context: {
    readonly orchestration: string
    readonly projectId: string
    readonly providerInstanceId: string
  },
) {
  await dispatch(page, context.orchestration, {
    type: 'project.meta.update',
    projectId: context.projectId,
    defaultModelSelection: { providerInstanceId: context.providerInstanceId, model: 'gpt-5.5' },
  })
  const landed = page.url()
  await selectors.chatNewSession(page).click()
  await page.waitForURL((url) => url.href !== landed, { timeout: 20_000 })
}

/** Sessions started from a draft, each on a linked worktree the server made for it. */
export async function startedSessions(
  page: Page,
  orchestration: string,
  context: { readonly count: number; readonly projectId: string; readonly sessionId: string },
) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const shell = await readShell(page, orchestration)
    const linked = shell.sessions.filter((session) => {
      if (session.id === context.sessionId) return false
      const tree = shell.worktrees.find((entry) => entry.id === session.worktreeId)
      return tree?.projectId === context.projectId && tree.kind === 'linked'
    })
    if (linked.length >= context.count) return linked
    await Bun.sleep(200)
  }
  return []
}

/** The fixture project can only be deleted once no managed worktree is left under it. */
export async function releaseStartedSessions(
  page: Page,
  orchestration: string,
  sessions: readonly { readonly id: string; readonly worktreeId: string }[],
) {
  for (const session of sessions) {
    await dispatch(page, orchestration, { type: 'session.runtime.stop', sessionId: session.id })
    await dispatch(page, orchestration, { type: 'session.delete', sessionId: session.id })
    await dispatch(page, orchestration, {
      type: 'worktree.release',
      worktreeId: session.worktreeId,
    })
  }
}
