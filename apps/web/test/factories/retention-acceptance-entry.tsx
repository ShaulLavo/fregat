import '@workspace/ui/globals.css'
import { useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { createMemoryHistory } from '@tanstack/react-router'
import { createApplicationRouter } from '@/state/router'
import { createNavigation } from '@/state/navigation'
import { createBootstrap } from '@/state/bootstrap'
import { parseAddressIntent } from '@/features/address/utils/intent'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'
import { NavigationProvider } from '@/providers/navigation-provider'
import { ApplicationBootstrap } from '@/app/application-bootstrap'
import { App } from '@/app/app'
import { useApplicationRuntime } from '@/hooks/use-application-runtime'
import { useEditorCommands } from '@/features/editor/hooks/use-editor-commands'
import { useEditorDocumentStoreApi } from '@/features/editor/state/document/document-state'
import { useEditorWorkspaceStoreApi } from '@/lib/workbench-layout/workspace-store'
import { useEditorUiStoreApi } from '@/features/editor/state/ui-state'
import { useEditorColorTheme } from '@/lib/appearance/editor-theme/hooks/use-editor-color-theme'
import {
  beginReloadBudget,
  prepareWithinReloadBudget,
} from '@/lib/environments/state/reload-budget'
import { applyAppearance } from '@/features/settings/utils/apply-appearance'
import { readSettingsMirror } from '@/lib/application/settings-boot-mirror'
import { systemColorMode } from '@/lib/settings-owner/state/system-color-mode'
import { applyPaletteStylesheet, bootPaletteStylesheet } from '@/lib/appearance/utils/palette-style'
import { loadEditorThemeForSelection } from '@/features/editor/state/color-theme-store'
import { canPlaceEditorTab } from '@/features/workbench/state/group-geometry'
import { captureRetentionAcceptanceEntry } from './retention-acceptance-entry-observation'
import { activeEnvironmentId } from '@/lib/environments/state/domain'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { mutationOptions } from '@tanstack/react-query'
import { useSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import { getClient } from '@/lib/environments/client'
import { saveSettings } from '@/lib/settings-owner/state/transport'
import { settingsMutationKeys } from '@workspace/client-core/settings/mutation-keys'
import { settingsKeys } from '@workspace/client-core/settings/query-keys'
import { runMutation } from '@/lib/requests/mutations/run'
import { createClientInvariantError } from '@/lib/errors/structured-errors'

const addressKey = 'retention-acceptance-test-address'
const initial = localStorage.getItem(addressKey) ?? '/'
const history = createMemoryHistory({ initialEntries: [initial] })
const navigation = createNavigation(
  createApplicationRouter({ history, resources: resourceQueryClient }),
  parseAddressIntent(initial),
  { canPlaceTab: canPlaceEditorTab },
)
beginReloadBudget()
const bootstrap = prepareWithinReloadBudget(() => createBootstrap(navigation))
const boot = readSettingsMirror()
applyAppearance(boot, document.documentElement, systemColorMode() === 'dark')
applyPaletteStylesheet(document, bootPaletteStylesheet(boot['workbench.palette']))
void loadEditorThemeForSelection(
  document.documentElement.classList.contains('dark') ? 'dark' : 'light',
)
const stopHistory = history.subscribe(() => localStorage.setItem(addressKey, history.location.href))
window.addEventListener(
  'pagehide',
  () => {
    history.flush()
    localStorage.setItem(addressKey, history.location.href)
    stopHistory()
  },
  { once: true },
)
Object.defineProperty(window, '__retentionAcceptanceBootstrap', {
  configurable: true,
  value: () => {
    const state = bootstrap.getState()
    return {
      error: state.error,
      unpaired: state.unpaired,
      mounted: Boolean(state.application),
      origin: state.application?.getSnapshot().origin ?? null,
    }
  },
})
const element = document.getElementById('root')
if (element)
  createRoot(element).render(
    <NavigationProvider navigation={navigation}>
      <ApplicationBootstrap bootstrap={bootstrap}>
        <App />
        <RetentionAcceptanceEntryObserver />
      </ApplicationBootstrap>
    </NavigationProvider>,
  )

function RetentionAcceptanceEntryObserver() {
  const application = useApplicationRuntime()
  const commands = useEditorCommands()
  const documents = useEditorDocumentStoreApi()
  const workspace = useEditorWorkspaceStoreApi()
  const ui = useEditorUiStoreApi()
  const theme = useEditorColorTheme()
  const settingsOwner = useSettingsOwner()
  useLayoutEffect(() => {
    const observation = {
      application,
      navigation,
      commands,
      documents,
      workspace,
      ui,
      theme,
      capture: captureRetentionAcceptanceEntry,
      openFixture: () => openRetentionFixture(application),
      setSyntaxEnabled: (enabled: boolean) =>
        runMutation(
          settingsOwner,
          mutationOptions({
            mutationKey: settingsMutationKeys.all,
            scope: { id: 'retention-acceptance-setting' },
            mutationFn: () =>
              saveSettings(
                {
                  mutationId: crypto.randomUUID(),
                  target: 'user',
                  operations: [
                    { kind: 'set', key: 'editor.syntaxHighlighting.enabled', value: enabled },
                    { kind: 'set', key: 'editor.codeTheme.dark', value: 'dark-plus' },
                  ],
                },
                getClient(),
              ),
            onSuccess: () => settingsOwner.invalidateQueries({ queryKey: settingsKeys.all }),
          }),
          undefined,
        ),
    }
    Object.defineProperty(window, '__retentionAcceptanceEntry', {
      configurable: true,
      value: observation,
    })
    return () => {
      delete window.__retentionAcceptanceEntry
    }
  }, [application, commands, documents, workspace, ui, theme, settingsOwner])
  return null
}

async function openRetentionFixture(application: ReturnType<typeof useApplicationRuntime>) {
  const result = await navigation.openWorkspace({
    environmentId: activeEnvironmentId(),
    path: filesystemPath('repo'),
  })
  if (result.status !== 'applied')
    throw createClientInvariantError('Retention fixture workspace navigation did not apply', {
      status: result.status,
    })
  return navigation
    .editorCommands(application.getSnapshot().editor.workspaceStore)
    .openFileSurface(filesystemPath('repo/src/editor-tab-a.ts'))
}

declare global {
  interface Window {
    __retentionAcceptanceBootstrap?: () => {
      readonly error: string | null
      readonly unpaired: boolean
      readonly mounted: boolean
      readonly origin: string | null
    }
    __retentionAcceptanceEntry?: {
      readonly application: ReturnType<typeof useApplicationRuntime>
      readonly navigation: typeof navigation
      readonly commands: ReturnType<typeof useEditorCommands>
      readonly documents: ReturnType<typeof useEditorDocumentStoreApi>
      readonly workspace: ReturnType<typeof useEditorWorkspaceStoreApi>
      readonly ui: ReturnType<typeof useEditorUiStoreApi>
      readonly theme: ReturnType<typeof useEditorColorTheme>
      readonly capture: typeof captureRetentionAcceptanceEntry
      readonly openFixture: () => Promise<
        Awaited<ReturnType<ReturnType<typeof useEditorCommands>['openFileSurface']>>
      >
      readonly setSyntaxEnabled: (
        enabled: boolean,
      ) => Promise<Awaited<ReturnType<typeof saveSettings>>>
    }
  }
}
