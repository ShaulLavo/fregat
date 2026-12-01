import { SettingsPage } from '@/features/settings/components/page'
import { useOpenProjectSettings } from '@/features/chat-mode/hooks/use-open-project-settings'
import { selectSettingsProject, type SettingsProject } from '@/lib/project-settings/state/selection'
import { selectSettingsScope, settingsScope } from '@/features/settings/state/scope-store'
import { tabId } from '@/lib/documents/utils/identity'
import { settingsView } from '@/features/settings/state/view-store'
import type { ReactNode } from 'react'
import type { ProjectId } from '@workspace/contracts'
import { settingsPageQueryOptions } from '@/features/settings/utils/page-query'
import { primaryQueryClient } from '@/lib/environments/state/query-clients'
import { BUNDLED_THEMES, resolveThemeSettings } from '@workspace/contracts'
import { wallpaperPng } from '../../../test/factories/wallpaper'
import { installHtmlBootstrap } from '../../../test/factories/html-bootstrap'
import { getClient } from '@/lib/environments/client'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { selectSettingsSearch } from '@/features/settings/state/search-store'
import { setRouteSettingsCategory } from '@/lib/navigation/route-selection'
import { selectSettingsView } from '@/features/settings/state/view-store'
import { testScopedStorage } from '../../../test/factories/scoped-storage'
import { useEffect } from 'react'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SettingsMutationRequest, SettingsValues } from '@workspace/contracts'
import { createTestEnvironmentConnections } from '../../../test/factories/environment-connections'
import type { EnvironmentConnections } from '@/state/environment-connections'

import { EditorTabActionsProvider } from '@/features/editor/providers/tab-actions-provider'
import { TestEditorStateProvider as EditorStateProvider } from '../../../test/factories/editor-state-provider'
import { useSettingsIntentStore } from '@/features/settings/state/intent-store'
import { resetSettingsIntentStore } from '@workspace/client-core/settings/intent-store'
import { fetchSettings } from '@/lib/settings-owner/state/transport'
import {
  disposeSettingsOwner,
  settingsDocumentKey,
} from '@/lib/settings-owner/state/owner-registry'
import { writeRootFolderCache } from '@/features/workspace/state/cache'
import { useCommand } from '@/keymap/hooks/use-command'
import { CommandProvider } from '@/app/commands/command-provider'
import type { PlatformCommandBus } from '@/keymap/providers/bus-context'
import { installTestEnvironment } from '../../../test/factories/client-binding'
import { createFolderPath } from '@/lib/files/file-server'
import { createInProcessClient } from '../../../test/client'
import { expect, test } from '../../../test/fixtures'
import { createTestQueryClient } from '../../../test/providers'
import { renderWithProviders } from '../../../test/render'
import { makeTestServer } from '../../../test/server'
import { createTestApplicationRuntime } from '../../../test/factories/application-runtime'
import { activeEnvironmentId } from '@/lib/environments/state/domain'

let capturedBus: PlatformCommandBus | null = null
let openProjectSettings: ((project: SettingsProject) => void) | null = null

test.beforeEach(() => {
  capturedBus = null
  openProjectSettings = null
  selectSettingsProject(null)
  selectSettingsScope('user')
  selectSettingsSearch('')
  setRouteSettingsCategory(null)
  selectSettingsView('form')
  resetSettingsIntentStore()
  writeRootFolderCache(testScopedStorage, null)
})

test.afterEach(() => {
  capturedBus = null
  openProjectSettings = null
  selectSettingsProject(null)
  selectSettingsScope('user')
  selectSettingsSearch('')
  setRouteSettingsCategory(null)
  selectSettingsView('form')
  resetSettingsIntentStore()
  writeRootFolderCache(testScopedStorage, null)
})

test.each([
  ['workspace.showUnicodeSettings', 'unicode'],
  ['workspace.showFontSettings', 'font'],
  ['workspace.showWatchSettings', 'files.watchDirectoryLimit'],
  ['workspace.showUsage', 'usage'],
  ['workspace.showMcpServers', 'mcp'],
  ['workspace.showTransparencySettings', 'workbench.surface'],
] as const)('%s opens the settings controls matching its search', async (command, query) => {
  await primaryQueryClient().query(settingsPageQueryOptions)
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    await fetchSettings(undefined, getClient()),
  )
  setRouteSettingsCategory('Machines')
  selectSettingsView('json')
  const view = renderCommandProvider(queryClient)
  await waitFor(() => expect(capturedBus).not.toBeNull())

  act(() => {
    capturedBus!.dispatch(command, invocation())
  })

  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'Search settings' })).toHaveValue(query),
  )
  expect(screen.queryByText('Clear category filter')).toBeNull()
  view.unmount()
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test('consecutive toggles project landed settings intents before React renders', async ({
  controlledClient,
}) => {
  const queryClient = createTestQueryClient()
  const before = await fetchSettings(undefined, getClient())
  queryClient.setQueryData(settingsDocumentKey(queryClient), before)
  const view = renderWithProviders(
    <EditorStateProvider>
      <EditorTabActionsProvider requestCloseTab={rejectCloseTab} requestCloseTabs={rejectCloseTabs}>
        <CommandProvider>
          <BusCapture />
        </CommandProvider>
      </EditorTabActionsProvider>
    </EditorStateProvider>,
    { command: false, queryClient },
  )
  await waitFor(() => expect(capturedBus).not.toBeNull())
  if (!capturedBus) return

  let first!: ReturnType<PlatformCommandBus['dispatch']>
  let second!: ReturnType<PlatformCommandBus['dispatch']>
  act(() => {
    first = capturedBus!.dispatch('workspace.toggleWallpaper', invocation())
    second = capturedBus!.dispatch('workspace.toggleWallpaper', invocation())
  })

  expect(first.claimed).toBe(true)
  expect(second.claimed).toBe(true)
  expect(
    useSettingsIntentStore.getState().active.map((entry) => entry.patch.request.operations),
  ).toEqual([
    [
      {
        key: 'workbench.wallpaper',
        kind: 'set',
        value: { enabled: false, source: { kind: 'desktop' } },
      },
    ],
    [
      {
        key: 'workbench.wallpaper',
        kind: 'set',
        value: { enabled: true, source: { kind: 'desktop' } },
      },
    ],
  ])

  await controlledClient.controller.waitForSettingsWriteRequest(2)
  const requests =
    (await controlledClient.controller.settingsWriteRequests()) as SettingsMutationRequest[]
  expect(requests.map((request) => request.operations)).toEqual([
    [
      {
        key: 'workbench.wallpaper',
        kind: 'set',
        value: { enabled: false, source: { kind: 'desktop' } },
      },
    ],
    [
      {
        key: 'workbench.wallpaper',
        kind: 'set',
        value: { enabled: true, source: { kind: 'desktop' } },
      },
    ],
  ])
  await expect(first.completion).resolves.toEqual({ status: 'handled' })
  await expect(second.completion).resolves.toEqual({ status: 'handled' })

  view.unmount()
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test('consecutive toggles replay intents before the confirmed settings query lands', async ({
  controlledClient,
}) => {
  installHtmlBootstrap({
    'workbench.theme': null,
    'workbench.wallpaper': { enabled: true, source: { kind: 'desktop' } },
  })
  const queryClient = createTestQueryClient()
  const view = renderCommandProvider(queryClient)
  await waitFor(() => expect(capturedBus).not.toBeNull())
  queryClient.removeQueries({ queryKey: settingsDocumentKey(queryClient) })
  expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toBeUndefined()
  if (!capturedBus) return

  let first!: ReturnType<PlatformCommandBus['dispatch']>
  let second!: ReturnType<PlatformCommandBus['dispatch']>
  act(() => {
    first = capturedBus!.dispatch('workspace.toggleWallpaper', invocation())
    second = capturedBus!.dispatch('workspace.toggleWallpaper', invocation())
  })

  expect(
    useSettingsIntentStore.getState().active.map((entry) => entry.patch.request.operations),
  ).toEqual([
    [
      {
        key: 'workbench.wallpaper',
        kind: 'set',
        value: { enabled: false, source: { kind: 'desktop' } },
      },
    ],
    [
      {
        key: 'workbench.wallpaper',
        kind: 'set',
        value: { enabled: true, source: { kind: 'desktop' } },
      },
    ],
  ])
  await controlledClient.controller.waitForSettingsWriteRequest(2)
  await expect(first.completion).resolves.toEqual({ status: 'handled' })
  await expect(second.completion).resolves.toEqual({ status: 'handled' })

  view.unmount()
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test('consecutive color-mode commands read intents before React renders', async ({
  controlledClient,
}) => {
  const queryClient = createTestQueryClient()
  const confirmed = await fetchSettings(undefined, getClient())
  queryClient.setQueryData(settingsDocumentKey(queryClient), confirmed)
  const view = renderCommandProvider(queryClient)
  await waitFor(() => expect(capturedBus).not.toBeNull())
  if (!capturedBus) return

  const confirmedTheme = confirmed.values['workbench.colorTheme']
  const firstTheme = confirmedTheme === 'dark' ? 'light' : 'dark'
  let first!: ReturnType<PlatformCommandBus['dispatch']>
  let second!: ReturnType<PlatformCommandBus['dispatch']>
  act(() => {
    first = capturedBus!.dispatch(themeCommand(firstTheme), invocation())
    second = capturedBus!.dispatch(themeCommand(confirmedTheme), invocation())
  })

  expect(first.claimed).toBe(true)
  expect(second.claimed).toBe(true)
  expect(
    useSettingsIntentStore.getState().active.map((entry) => entry.patch.request.operations),
  ).toEqual([
    [{ key: 'workbench.colorTheme', kind: 'set', value: firstTheme }],
    [{ key: 'workbench.colorTheme', kind: 'set', value: confirmedTheme }],
  ])

  await controlledClient.controller.waitForSettingsWriteRequest(2)
  await expect(first.completion).resolves.toEqual({ status: 'handled' })
  await expect(second.completion).resolves.toEqual({ status: 'handled' })

  view.unmount()
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test.for([
  {
    command: 'workspace.toggleWallpaper',
    key: 'workbench.wallpaper',
    toggled: { enabled: false, source: { kind: 'desktop' } },
  },
  {
    command: 'workspace.toggleDiffViewMode',
    key: 'editor.diff.viewMode',
    toggled: 'split',
  },
] as const)(
  '$command reads and writes the primary settings while the remote editor is active',
  async ({ command, key, toggled }, { client }) => {
    const primary = createTestQueryClient()
    const primaryBefore = await fetchSettings(undefined, client)
    primary.setQueryData(settingsDocumentKey(primary), primaryBefore)
    const remoteServer = await makeTestServer({ filesystemWatch: false })
    const remoteClient = createInProcessClient(remoteServer)
    const restoreEnvironment = await installTestEnvironment('http://localhost:3521', remoteClient)
    const editor = createTestQueryClient()
    let view: ReturnType<typeof renderCommandProvider> | null = null

    try {
      const remoteBefore = await fetchSettings(undefined, remoteClient)
      editor.setQueryData(settingsDocumentKey(editor), remoteBefore)
      const root = await createFolderPath(filesystemPath('remote-project'), remoteClient)
      const application = createTestApplicationRuntime()
      await application.openEnvironmentWorkspaceRoot(activeEnvironmentId(), root.path)
      view = renderCommandProvider(editor, primary, application)
      await waitFor(() => expect(capturedBus).not.toBeNull())

      await act(async () => {
        const ticket = capturedBus!.dispatch(command, invocation())
        await expect(ticket.completion).resolves.toEqual({ status: 'handled' })
      })
      expect((await fetchSettings(undefined, client)).values[key]).toEqual(toggled)

      await act(async () => {
        const ticket = capturedBus!.dispatch(command, invocation())
        await expect(ticket.completion).resolves.toEqual({ status: 'handled' })
      })
      expect((await fetchSettings(undefined, client)).values[key]).toEqual(
        primaryBefore.values[key],
      )
      expect((await fetchSettings(undefined, remoteClient)).values).toEqual(remoteBefore.values)
    } finally {
      view?.unmount()
      disposeSettingsOwner(primary)
      disposeSettingsOwner(editor)
      primary.clear()
      editor.clear()
      restoreEnvironment()
      await remoteServer.cleanup()
    }
  },
)

function BusCapture() {
  const { bus } = useCommand()
  const openProject = useOpenProjectSettings()
  useEffect(() => captureBus(bus, openProject), [bus, openProject])
  return null
}

function captureBus(bus: PlatformCommandBus, openProject: (project: SettingsProject) => void) {
  capturedBus = bus
  openProjectSettings = openProject
}

function renderCommandProvider(
  queryClient: ReturnType<typeof createTestQueryClient>,
  settingsOwner = queryClient,
  application?: ReturnType<typeof createTestApplicationRuntime>,
  children?: ReactNode,
) {
  return renderWithProviders(
    <EditorStateProvider>
      <EditorTabActionsProvider requestCloseTab={rejectCloseTab} requestCloseTabs={rejectCloseTabs}>
        <CommandProvider>
          <BusCapture />
          {children}
        </CommandProvider>
      </EditorTabActionsProvider>
    </EditorStateProvider>,
    { command: false, queryClient, settingsOwner, application },
  )
}

function invocation() {
  return { source: { caller: 'command-provider-test', kind: 'programmatic' } } as const
}

function themeCommand(theme: SettingsValues['workbench.colorTheme']) {
  if (theme === 'dark') return 'workspace.setDarkTheme' as const
  if (theme === 'light') return 'workspace.setLightTheme' as const

  return 'workspace.setSystemTheme' as const
}

function rejectCloseTab() {
  return { reason: 'not-found', status: 'rejected' } as const
}

function rejectCloseTabs() {
  return { reason: 'not-found', status: 'rejected' } as const
}

test('wallpaper toggles preserve the chosen image across color modes and remounts', async ({
  client,
}) => {
  const asset = (
    await client.themes.wallpapers.post({ file: new File([wallpaperPng()], 'retained.png') })
  ).data!
  const source = { kind: 'library', asset: asset.id } as const
  await client.settings.write.post({
    mutationId: 'selected-wallpaper',
    target: 'user',
    operations: [{ kind: 'set', key: 'workbench.wallpaper', value: { enabled: true, source } }],
  })
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    await fetchSettings(undefined, getClient()),
  )
  const view = renderCommandProvider(queryClient)
  await waitFor(() => expect(capturedBus).not.toBeNull())
  for (const command of [
    'workspace.toggleWallpaper',
    'workspace.setLightTheme',
    'workspace.setDarkTheme',
  ] as const) {
    await act(async () => {
      await capturedBus!.dispatch(command, invocation()).completion
    })
    expect((await fetchSettings(undefined, getClient())).values['workbench.wallpaper']).toEqual({
      enabled: false,
      source,
    })
  }
  view.unmount()
  disposeSettingsOwner(queryClient)
  queryClient.clear()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    await fetchSettings(undefined, getClient()),
  )
  const remounted = renderCommandProvider(queryClient)
  await act(async () => {
    await capturedBus!.dispatch('workspace.toggleWallpaper', invocation()).completion
  })
  expect((await fetchSettings(undefined, getClient())).values['workbench.wallpaper']).toEqual({
    enabled: true,
    source,
  })
  remounted.unmount()
})

test('bundle wallpaper toggle retains the active variant image', async ({ client }) => {
  const asset = (
    await client.themes.wallpapers.post({ file: new File([wallpaperPng()], 'bundle.png') })
  ).data!
  const source = { kind: 'library', asset: asset.id } as const
  const base = BUNDLED_THEMES[0]!
  const bundle = {
    ...base,
    variants: {
      ...base.variants,
      light: { ...base.variants.light, wallpaper: { enabled: true, source } },
    },
  }
  await client.settings.write.post({
    mutationId: 'bundle-wallpaper-toggle',
    target: 'user',
    operations: [
      { kind: 'set', key: 'workbench.theme', value: bundle },
      { kind: 'set', key: 'workbench.colorTheme', value: 'light' },
    ],
  })
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    await fetchSettings(undefined, getClient()),
  )
  const view = renderCommandProvider(queryClient)
  await waitFor(() => expect(capturedBus).not.toBeNull())
  for (const enabled of [false, true]) {
    await act(async () => {
      await capturedBus!.dispatch('workspace.toggleWallpaper', invocation()).completion
    })
    const snapshot = await fetchSettings(undefined, getClient())
    expect(resolveThemeSettings(snapshot.values, 'light')['workbench.wallpaper']).toEqual({
      enabled,
      source,
    })
  }
  view.unmount()
})

test('start from pull request explains the missing checkout when no folder is open', async () => {
  const queryClient = createTestQueryClient()
  const view = renderCommandProvider(queryClient)
  await waitFor(() => expect(capturedBus).not.toBeNull())
  act(() => {
    capturedBus!.dispatch('workspace.startPullRequestSession', invocation())
  })
  expect(await screen.findByRole('dialog', { name: 'Start from pull request' })).toBeVisible()
  expect(screen.getByText('Open a project checkout to start from its pull requests.')).toBeVisible()
  view.unmount()
})

test.for(['json', 'default'] as const)(
  'project navigation opens writable controls after the remembered %s view',
  async (remembered, { client }) => {
    const root = await createFolderPath(filesystemPath('project-navigation'), client)
    const application = createTestApplicationRuntime()
    await application.openEnvironmentWorkspaceRoot(activeEnvironmentId(), root.path)
    const queryClient = application.getSnapshot().queryClient
    queryClient.setQueryData(
      settingsDocumentKey(queryClient),
      await fetchSettings(undefined, client),
    )
    const view = renderCommandProvider(
      queryClient,
      queryClient,
      application,
      <SettingsPage tabId={tabId('project-settings')} />,
    )
    try {
      await waitFor(() => expect(openProjectSettings).not.toBeNull())
      act(() => {
        selectSettingsView('json')
        selectSettingsScope(remembered === 'default' ? 'default' : 'workspace')
        openProjectSettings!({
          ref: {
            environmentId: activeEnvironmentId(),
            projectId: 'navigation-project' as ProjectId,
          },
          title: 'Navigation project',
        })
      })
      expect(settingsView()).toBe('form')
      expect(settingsScope()).toBe('user')
      expect(
        await screen.findByRole('combobox', { name: 'Keep the default branch current' }),
      ).toBeVisible()
    } finally {
      view.unmount()
      application.dispose()
    }
  },
)

test.for([
  ['workspace.showUsage', 'Usage'],
  ['workspace.showFontSettings', 'Editor'],
] as const)(
  'project navigation permits %s to replace the project controls',
  async ([command, heading], { client }) => {
    const queryClient = createTestQueryClient()
    queryClient.setQueryData(
      settingsDocumentKey(queryClient),
      await fetchSettings(undefined, client),
    )
    const view = renderCommandProvider(queryClient)
    try {
      await waitFor(() => expect(openProjectSettings).not.toBeNull())
      act(() =>
        openProjectSettings!({
          ref: {
            environmentId: activeEnvironmentId(),
            projectId: 'navigation-project' as ProjectId,
          },
          title: 'Navigation project',
        }),
      )
      expect(
        await screen.findByRole('combobox', { name: 'Keep the default branch current' }),
      ).toBeVisible()
      act(() => {
        capturedBus!.dispatch(command, invocation())
      })
      expect(await screen.findByRole('heading', { name: heading })).toBeVisible()
      expect(screen.queryByRole('combobox', { name: 'Keep the default branch current' })).toBeNull()
    } finally {
      view.unmount()
      queryClient.clear()
    }
  },
)

test('a slow machine picker connection finishing after dismissal does not close a newer dialog', async () => {
  const pendingConnect = Promise.withResolvers<'connected'>()
  const baseConnections = createTestEnvironmentConnections({
    remote: { kind: 'origin', url: 'http://localhost:37902' },
  })
  const connections: EnvironmentConnections = {
    ...baseConnections,
    connectMachine: () => pendingConnect.promise,
  }
  const queryClient = createTestQueryClient()
  const view = renderWithProviders(
    <EditorStateProvider>
      <EditorTabActionsProvider requestCloseTab={rejectCloseTab} requestCloseTabs={rejectCloseTabs}>
        <CommandProvider>
          <BusCapture />
        </CommandProvider>
      </EditorTabActionsProvider>
    </EditorStateProvider>,
    { command: false, queryClient, connections },
  )
  try {
    await waitFor(() => expect(capturedBus).not.toBeNull())
    act(() => {
      capturedBus!.dispatch('environment.connect', invocation())
    })
    const remoteButton = await screen.findByRole('button', { name: /remote/ })
    await userEvent.click(remoteButton)

    // Dismiss the machine picker while connectMachine is still pending, then open Clone repository.
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Connect machine' })).toBeNull(),
    )
    act(() => {
      capturedBus!.dispatch('workspace.cloneRepository', invocation())
    })
    expect(await screen.findByRole('heading', { name: 'Clone repository' })).toBeVisible()

    // Completing the stale machine picker connection must leave Clone repository open.
    await act(async () => {
      pendingConnect.resolve('connected')
      await pendingConnect.promise
    })
    expect(screen.getByRole('heading', { name: 'Clone repository' })).toBeVisible()
  } finally {
    pendingConnect.resolve('connected')
    view.unmount()
    queryClient.clear()
  }
})
