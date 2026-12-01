import type { ScenarioApi } from '../scenario-cleanup'
import { checkoutRoot } from '../paths'
import { ok } from 'node:assert/strict'
import {
  orchestrationSessionDetailSnapshotSchema,
  orchestrationShellSnapshotSchema,
} from '../../../packages/contracts/src/index'
import * as v from 'valibot'
import type { Page } from 'playwright'
import { releaseFixture } from '../fixture-workspace'
import { selectors } from '../selectors'

export async function readShell(page: ScenarioApi, base: string) {
  const response = await page.request.get(`${base}/shell-snapshot`, {
    headers: { Origin: new URL(page.url()).origin },
  })
  ok(response.ok(), 'Shell snapshot is reachable')
  return v.parse(orchestrationShellSnapshotSchema, await response.json())
}

/** The session's projected detail over HTTP, as the page's own snapshot read gets it. */
export async function readSessionDetail(page: Page, base: string, sessionId: string) {
  const response = await page.request.get(`${base}/session-detail`, {
    headers: { Origin: new URL(page.url()).origin },
    params: { sessionId },
  })
  ok(response.ok(), 'Session detail is reachable')
  const snapshot = v.parse(orchestrationSessionDetailSnapshotSchema, await response.json())
  return {
    ...snapshot.head.session,
    head: snapshot.head,
    page: snapshot.page,
    activities: snapshot.page.rows
      .filter((row) => row.kind === 'activity')
      .map((row) => row.activity),
    messages: snapshot.page.rows.filter((row) => row.kind === 'message').map((row) => row.message),
  }
}

export async function dispatch(page: ScenarioApi, base: string, command: Record<string, unknown>) {
  const response = await page.request.post(`${base}/commands`, {
    headers: { Origin: new URL(page.url()).origin },
    data: { ...command, commandId: `chat-verification-${crypto.randomUUID()}` },
  })
  ok(response.ok(), `Verification command failed: ${await response.text()}`)
}

/** Switches the page to chat mode and returns the orchestration HTTP base its socket connected to. */
export async function openChat(page: Page) {
  // The socket URL carries `?instance=`, so match on the path alone.
  const connected = page.waitForEvent('websocket', {
    predicate: (socket) => new URL(socket.url()).pathname.endsWith('/orchestration/rpc'),
  })
  await page.goto(page.url().replace(/\/workbench(?:\?.*)?$/, '/chat'))
  const socket = new URL((await connected).url())
  return `${socket.origin.replace(/^ws/, 'http')}${socket.pathname.replace(/\/rpc$/, '')}`
}

/**
 * Opens chat mode on the connected owner and returns the shell every session scenario drives:
 * the orchestration base URL, the platform worktree and the project that owns it.
 */
export async function openChatShell(page: Page) {
  const workspace = await openChatWorkspace(page)
  ok(workspace.project?.defaultModelSelection, 'Project must have a default model')
  return { ...workspace, project: workspace.project }
}

/** Chat mode on the platform worktree, for scenarios that never run a turn and need no model. */
export async function openChatWorkspace(page: Page) {
  const base = await openChat(page)
  const { snapshot, worktree } = await platformWorktree(page, base)
  const project = snapshot.projects.find((item) => item.id === worktree.projectId)
  return { base, project, snapshot, worktree }
}

/**
 * Sessions that never run a turn, titled `${prefix} 1…count`, on the platform worktree. A
 * throwaway server has no provider, so the project may have no default model to borrow.
 */
export async function createIdleSessions(
  page: Page,
  workspace: Awaited<ReturnType<typeof openChatWorkspace>>,
  prefix: string,
  count: number,
) {
  const modelSelection = idleModelSelection(workspace.project)
  const ids = Array.from({ length: count }, () => crypto.randomUUID())
  for (const [index, sessionId] of ids.entries())
    await dispatch(page, workspace.base, {
      type: 'session.create',
      sessionId,
      title: `${prefix} ${index + 1}`,
      modelSelection,
      worktreeTarget: { kind: 'current', worktreeId: workspace.worktree.id },
    })
  return ids
}

// A fresh server registers the workspace while the page boots, so the first snapshot can miss it.
async function platformWorktree(page: Page, base: string) {
  const deadline = Date.now() + 10_000
  for (;;) {
    const snapshot = await readShell(page, base)
    const worktree = snapshot.worktrees.find((item) => item.canonicalPath === checkoutRoot)
    if (worktree) return { snapshot, worktree }
    ok(
      Date.now() < deadline,
      `Platform worktree must be registered: expected ${checkoutRoot}, observed ${snapshot.worktrees.map((item) => item.path).join(', ')}`,
    )
    await page.waitForTimeout(200)
  }
}

export type ChatShell = Awaited<ReturnType<typeof openChatShell>>

type ChatWorkspace = Awaited<ReturnType<typeof openChatWorkspace>>

/** A session that never runs a turn still names a model; a throwaway server's project may have none. */
function idleModelSelection(project: ChatWorkspace['project']) {
  return (
    project?.defaultModelSelection ?? { providerInstanceId: 'claude', model: 'claude-sonnet-5' }
  )
}

/** Creates one disposable session on the workspace's worktree with the project's default model. */
export async function createSession(
  page: Page,
  workspace: Pick<ChatWorkspace, 'base' | 'project' | 'worktree'>,
  sessionId: string,
  title: string,
  modelSelection = idleModelSelection(workspace.project),
) {
  await dispatch(page, workspace.base, {
    type: 'session.create',
    sessionId,
    title,
    worktreeTarget: { kind: 'current', worktreeId: workspace.worktree.id },
    modelSelection,
  })
}

/**
 * Every orchestration owner the page connects to while the scenario runs, as HTTP bases.
 * Registered before the navigation that opens the sockets.
 */
export function collectOrchestrationBases(page: Page) {
  const bases = new Set<string>()
  page.on('websocket', (socket) => {
    const url = new URL(socket.url())
    if (!url.pathname.endsWith('/orchestration/rpc')) return
    bases.add(`${url.origin.replace(/^ws/, 'http')}${url.pathname.replace(/\/rpc$/, '')}`)
  })
  return bases
}

/** A new session's composer with the model picker open; returns the picker panel. */
export async function openModelPickerInNewSession(page: Page) {
  await selectors.chatNewSession(page).click()
  const trigger = selectors.modelPickerTrigger(page)
  await trigger.waitFor({ timeout: 20_000 })
  await trigger.click()
  const panel = selectors.modelPickerPanel(page)
  await panel.waitFor({ timeout: 10_000 })
  return panel
}

/** Waits for the agent's reply marker. The prompt names it too, so the reply is the second match. */
export async function waitForReply(page: Page, marker: string) {
  const matches = selectors.chatMessages(page).getByText(marker)
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if ((await matches.count()) >= 2) return
    await Bun.sleep(250)
  }
  ok(false, `The agent never replied ${marker}`)
}

/** Waits until the session's latest turn is a completed one other than `previous`; returns its id. */
export async function waitForCompletedTurn(
  page: Page,
  orchestration: string,
  sessionId: string,
  previous: string | null = null,
) {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    const turn = (await readShell(page, orchestration)).sessions.find(
      (session) => session.id === sessionId,
    )?.latestTurn
    if (turn && turn.turnId !== previous && turn.state === 'completed') return turn.turnId
    await Bun.sleep(250)
  }
  return ok(false, 'The turn never completed') as never
}

/** The composer re-mounts once the session loads, which drops text typed before it. */
export async function typePrompt(page: Page, prompt: string) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await selectors.chatMessage(page).fill(prompt)
    await Bun.sleep(300)
    if (await selectors.chatSend(page).isEnabled()) return
  }
  ok(false, 'The composer never accepted the prompt')
}

/** Stops and deletes every session but one — a second session a drive opened for itself. */
export async function removeOtherSessions(page: Page, orchestration: string, keep: string) {
  const shell = await readShell(page, orchestration)
  for (const other of shell.sessions.filter((entry) => entry.id !== keep)) {
    await dispatch(page, orchestration, { type: 'session.runtime.stop', sessionId: other.id })
    await dispatch(page, orchestration, { type: 'session.delete', sessionId: other.id })
  }
}

/** Stops and deletes a real-provider scenario's sessions, then its project and fixture. */
export async function removeScenarioSessions(
  page: Page,
  orchestration: string,
  input: { fixture: string; projectId: string | null; sessions: readonly string[] },
) {
  for (const sessionId of input.sessions) {
    await dispatch(page, orchestration, { type: 'session.runtime.stop', sessionId })
    await dispatch(page, orchestration, { type: 'session.delete', sessionId })
  }
  if (input.projectId)
    await dispatch(page, orchestration, {
      type: 'project.delete',
      projectId: input.projectId,
      force: true,
    })
  await releaseFixture(input.fixture)
}

/** Creates a full-access session on a fixture worktree and opens it in the rail. */
export async function openScenarioSession(
  page: Page,
  orchestration: string,
  input: {
    model: { providerInstanceId: string; model: string }
    sessionId: string
    title: string
    worktreeId: string
  },
) {
  await dispatch(page, orchestration, {
    type: 'session.create',
    sessionId: input.sessionId,
    title: input.title,
    worktreeTarget: { kind: 'current', worktreeId: input.worktreeId },
    modelSelection: input.model,
    runtimeMode: 'full-access',
  })
  await selectors.sessionSearch(page).fill(input.title)
  await selectors.sessionByTitle(page, input.title).click()
  await page.waitForURL((url) => url.href.includes(input.sessionId))
}
