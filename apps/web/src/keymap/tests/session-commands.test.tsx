import { vi } from 'vitest'
import {
  jumpToSession,
  selectAdjacentSession,
  startScopedSessionDraft,
} from '@/features/chat-mode/state/session-commands'
import { useSessionRailStore } from '@/features/chat-mode/state/session-rail-store'
import { useSessionSelectionStore } from '@/features/chat-mode/state/session-selection-store'
import { defaultPlatformKeyBindings } from '@/keymap/default-bindings'
import {
  ITEM_POSITIONS,
  selectItemCommandId,
  sidebarPanelCommandId,
  type PlatformCommandId,
} from '@/keymap/types'
import { createRailHarness } from '../../../test/factories/rail-harness'
import { createWorktreeLifecycleHarness } from '../../../test/factories/worktree-lifecycle'
import { newWorktreeTarget } from '@/features/chat/utils/drafts/worktree-target'
import { createDraftSessionSubmission } from '@workspace/client-core/chat/commands'
import { createProjectRegistrationCommand } from '@workspace/client-core/chat/registration'
import { expect, test } from '../../../test/fixtures'
import { renderWithProviders } from '../../../test/render'
import { waitForNavigation } from '../../../test/address'
import { createTestNavigation } from '../../../test/factories/navigation'
import { currentRailEnvironments } from '@/features/chat-mode/state/rail-environments'
import { sessionRailModel } from '@workspace/client-core/chat/rail/model'
import type { ProjectId } from '@workspace/contracts'
import { runGit } from 'server/testing'
import { FocusService } from '@/lib/focus/state/service'
import { createTestCommandRuntime } from '../../../test/factories/command-runtime'
import { createTestQueryClient } from '../../../test/providers'

test('ours preserves the approved workspace sidebar and document navigation shortcuts', () => {
  const bound = boundCommands('linux', 'ours')
  expect(bound.get('workspace.toggleSidebarVisibility')).toContain('Mod+B')
  expect(bound.get('workspace.navigateBack')).toContain('Mod+[')
})

test.each([
  ['mac', 'Control', ['Mod+Alt+[', 'Mod+Alt+ArrowLeft'], ['Mod+Alt+]', 'Mod+Alt+ArrowRight']],
  ['linux', 'Alt', ['Mod+Alt+[', 'Mod+PageUp'], ['Mod+Alt+]', 'Mod+PageDown']],
] as const)(
  'VS Code mode on %s keeps VS Code editor keys and the Mod+Alt item keys',
  (platform, indexModifier, previous, next) => {
    const bound = boundCommands(platform, 'vscode')

    expect(bound.get('workspace.previousItem')).toEqual(previous)
    expect(bound.get('workspace.nextItem')).toEqual(next)
    expect(ITEM_POSITIONS.map((position) => bound.get(selectItemCommandId(position)))).toEqual(
      ITEM_POSITIONS.map((position) => [`${indexModifier}+${position}`, `Mod+Alt+${position}`]),
    )
    expect(ITEM_POSITIONS.some((position) => bound.has(sidebarPanelCommandId(position)))).toBe(
      false,
    )
    expect(
      [
        'workspace.focusFirstEditorGroup',
        'workspace.focusSecondEditorGroup',
        'workspace.focusThirdEditorGroup',
      ].map((command) => bound.get(command as PlatformCommandId)),
    ).toEqual([['Mod+1'], ['Mod+2'], ['Mod+3']])
  },
)

test('jumping selects the requested scoped row only after its real root opens', async ({
  client,
  server,
}) => {
  const h = await createRailHarness(client, server, ['First', 'Second', 'Third'])
  const navigation = createTestNavigation({ application: h.application })
  renderWithProviders(<></>, { application: h.application, navigation })
  await waitForNavigation(navigation)
  expect(await jumpToSession(navigation, 2)).toBe(true)
  expect(selectedSessionId()).toBe(h.sessionIds[1])
  expect(h.application.getSnapshot().editor.workspaceStore.getState().rootFolder?.path).toBe(
    h.context.worktree!.path,
  )
})
test('the ninth position opens the last session, as it selects the last tab', async ({
  client,
  server,
}) => {
  const h = await createRailHarness(client, server, ['First', 'Second', 'Third'])
  const navigation = createTestNavigation({ application: h.application })
  renderWithProviders(<></>, { application: h.application, navigation })
  await waitForNavigation(navigation)
  expect(await jumpToSession(navigation, 3)).toBe(true)
  const last = selectedSessionId()
  expect(await jumpToSession(navigation, 1)).toBe(true)
  expect(await jumpToSession(navigation, 9)).toBe(true)
  expect(selectedSessionId()).toBe(last)
})
test('session navigation and new drafts accept the workspace root empty relative path', async ({
  client,
  server,
}) => {
  const h = await createRailHarness(client, server, [])
  const navigation = createTestNavigation({ application: h.application })
  renderWithProviders(<></>, { application: h.application, navigation })
  await waitForNavigation(navigation)
  const registration = await h.dispatch(
    createProjectRegistrationCommand({ workspaceRoot: '', title: 'Workspace root' }),
  )
  const owner = registration.result!
  const submission = createDraftSessionSubmission({
    createdAt: '2026-09-06T10:00:00.000Z',
    worktreeTarget: { kind: 'current', worktreeId: owner.worktreeId },
    modelSelection: { model: 'mock-model', providerInstanceId: server.providerAdapter.adapterKey },
    text: 'Work at the workspace root',
  })
  await h.dispatch(submission.command)
  const snapshot = await h.refresh()
  expect(snapshot.worktrees.find((worktree) => worktree.id === owner.worktreeId)?.path).toBe('')
  scopeRailTo(owner.projectId)
  const opened = await jumpToSession(navigation, 1)
  const selected = selectedSessionId()
  const drafted = await startScopedSessionDraft(navigation)
  expect({ opened, drafted }).toEqual({ opened: true, drafted: true })
  expect(selected).toBe(submission.command.sessionId)
  expect(useSessionSelectionStore.getState().draftWorktreeId).toBe(owner.worktreeId)
  expect(h.application.getSnapshot().editor.workspaceStore.getState().rootFolder?.path).toBe('')
})
test.for([false, true])(
  'a keyboard chat switch focuses the new composer unless another chat is picked first (picked=%s)',
  async (picked, { client, server }) => {
    const h = await createRailHarness(client, server, ['First', 'Second', 'Third'])
    const navigation = createTestNavigation({ application: h.application })
    renderWithProviders(<></>, { application: h.application, navigation })
    await waitForNavigation(navigation)
    const focus = new FocusService()
    const { bus } = createTestCommandRuntime({
      application: h.application,
      navigation,
      focus,
      queryClient: createTestQueryClient(),
    })
    const command = bus.dispatch('workspace.selectItem2', {
      source: { kind: 'programmatic', caller: 'test' },
    })
    await vi.waitFor(() => expect(selectedSessionId()).toBe(h.sessionIds[1]))
    if (picked) expect(await jumpToSession(navigation, 3)).toBe(true)
    const root = h.application.getSnapshot().editor.workspaceStore.getState().rootFolder!.path
    const layout = document.createElement('div')
    layout.dataset.chatMode = ''
    const composer = document.createElement('div')
    layout.append(composer)
    document.body.append(layout)
    const intents: string[] = []
    const registration = focus.register({
      area: 'chat',
      element: composer,
      id: { kind: 'chat-composer', key: root },
      onIntent: (intent) => {
        intents.push(intent)
        return true
      },
    })
    try {
      if (picked) await command.completion
      else await vi.waitFor(() => expect(intents).toEqual(['focus']))
      expect(intents).toEqual(picked ? [] : ['focus'])
    } finally {
      registration.unregister()
      layout.remove()
    }
  },
)
test('jumping past the end preserves selection', async ({ client, server }) => {
  const h = await createRailHarness(client, server)
  const navigation = createTestNavigation({ application: h.application })
  renderWithProviders(<></>, { application: h.application, navigation })
  await waitForNavigation(navigation)
  await jumpToSession(navigation, 1)
  const selected = selectedSessionId()
  expect(await jumpToSession(navigation, 3)).toBe(false)
  expect(selectedSessionId()).toBe(selected)
  expect(h.sessionIds).toContain(selected)
})
test('next and previous traverse the visible order and wrap', async ({ client, server }) => {
  const h = await createRailHarness(client, server, ['First', 'Second', 'Third'])
  const navigation = createTestNavigation({ application: h.application })
  renderWithProviders(<></>, { application: h.application, navigation })
  await waitForNavigation(navigation)
  await jumpToSession(navigation, 1)
  const first = selectedSessionId()
  await selectAdjacentSession(navigation, 'next')
  const second = selectedSessionId()
  expect(second).not.toBe(first)
  await selectAdjacentSession(navigation, 'previous')
  expect(selectedSessionId()).toBe(first)
  await selectAdjacentSession(navigation, 'previous')
  expect(selectedSessionId()).not.toBe(first)
  await selectAdjacentSession(navigation, 'next')
  expect(selectedSessionId()).toBe(first)
})
test('traversal uses the same filtered rows as the rail', async ({ client, server }) => {
  const h = await createRailHarness(client, server)
  const navigation = createTestNavigation({ application: h.application })
  renderWithProviders(<></>, { application: h.application, navigation })
  await waitForNavigation(navigation)
  useSessionRailStore.getState().setQuery('Second')
  expect(await jumpToSession(navigation, 1)).toBe(true)
  expect(selectedSessionId()).toBe(h.sessionIds[1])
  await selectAdjacentSession(navigation, 'next')
  expect(selectedSessionId()).toBe(h.sessionIds[1])
})
test('new session uses the scoped project and leaves the archive view', async ({
  client,
  server,
}) => {
  const h = await createRailHarness(client, server)
  const navigation = createTestNavigation({ application: h.application })
  renderWithProviders(<></>, { application: h.application, navigation })
  await waitForNavigation(navigation)
  scopeRailTo(h.projectId)
  useSessionRailStore.getState().setView('archived')
  expect(await startScopedSessionDraft(navigation)).toBe(true)
  expect(useSessionSelectionStore.getState().selection).toEqual({
    kind: 'draft',
    draftId: expect.any(String),
    environmentId: h.environmentId,
    projectId: h.projectId,
  })
  expect(useSessionRailStore.getState().view).toBe('active')
})

test('an active-session draft preserves its missing checkout identity while opening the protected root', async ({
  client,
  server,
}) => {
  const h = await createWorktreeLifecycleHarness(client, server)
  const navigation = createTestNavigation({ application: h.application })
  renderWithProviders(<></>, { application: h.application, navigation })
  await waitForNavigation(navigation)
  const target = newWorktreeTarget(h.worktreeId)
  const sessionId = await h.create(target)
  const worktree = await h.worktree(target.worktreeId)
  await runGit(h.repository, ['worktree', 'remove', worktree.canonicalPath], { cwdMode: 'option' })
  await server.restart()
  await h.refresh()
  expect((await h.worktree(target.worktreeId)).lifecycle.state).toBe('missing')
  useSessionSelectionStore.getState().selectSession(h.environmentId, h.projectId, sessionId)
  scopeRailTo(h.projectId)
  expect(await startScopedSessionDraft(navigation)).toBe(true)
  expect(useSessionSelectionStore.getState().draftWorktreeId).toBe(target.worktreeId)
  expect(h.application.getSnapshot().editor.workspaceStore.getState().rootFolder?.path).toBe(
    (await h.worktree()).path,
  )
  const draftGeneration = useSessionSelectionStore.getState().draftGeneration
  expect(await navigation.setRail('archived')).toEqual({ status: 'applied' })
  expect(useSessionSelectionStore.getState().draftWorktreeId).toBe(target.worktreeId)
  expect(useSessionSelectionStore.getState().draftGeneration).toBe(draftGeneration)
})

test('new session uses the linked checkout of the session selected automatically by the stage', async ({
  client,
  server,
}) => {
  const h = await createWorktreeLifecycleHarness(client, server)
  const navigation = createTestNavigation({ application: h.application })
  renderWithProviders(<></>, { application: h.application, navigation })
  await waitForNavigation(navigation)
  const target = newWorktreeTarget(h.worktreeId)
  await h.create(target)
  scopeRailTo(h.projectId)
  expect(useSessionSelectionStore.getState().selection).toEqual({ kind: 'auto' })
  expect(await startScopedSessionDraft(navigation)).toBe(true)
  expect(useSessionSelectionStore.getState().draftWorktreeId).toBe(target.worktreeId)
  expect(h.application.getSnapshot().editor.workspaceStore.getState().rootFolder?.path).toBe(
    (await h.worktree(target.worktreeId)).path,
  )
  expect(await startScopedSessionDraft(navigation)).toBe(true)
  expect(useSessionSelectionStore.getState().draftWorktreeId).toBe(target.worktreeId)
})
/** Scopes the rail the way the project menu does: by the group key, not the project id. */
function scopeRailTo(projectId: ProjectId) {
  const project = sessionRailModel({ environments: currentRailEnvironments() }).projects.find(
    (candidate) => candidate.members.some((member) => member.ref.projectId === projectId),
  )
  expect(project).toBeDefined()
  useSessionRailStore.getState().setScope(project!.groupKey)
}
function selectedSessionId() {
  const { selection } = useSessionSelectionStore.getState()
  return selection.kind === 'session' ? selection.sessionId : null
}
function boundCommands(platform: 'linux' | 'mac', preset: 'ours' | 'vscode') {
  const commands = new Map<PlatformCommandId, string[]>()
  for (const binding of defaultPlatformKeyBindings(platform, preset)) {
    if (!binding.command) continue
    const keys = commands.get(binding.command) ?? []
    keys.push(binding.keys)
    commands.set(binding.command, keys)
  }
  return commands
}
