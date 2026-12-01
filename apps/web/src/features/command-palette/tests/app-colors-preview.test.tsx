import { getClient } from '@/lib/environments/client'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { expect, test } from '../../../../test/fixtures'
import { createTestQueryClient } from '../../../../test/providers'
import { renderWithLoadedDialogs } from '../../../../test/render'
import { createTestApplicationRuntime } from '../../../../test/factories/application-runtime'
import { TestEditorStateProvider } from '../../../../test/factories/editor-state-provider'
import { CommandPalette } from '@/features/command-palette/components/dialog'
import { fetchSettings } from '@/lib/settings-owner/state/transport'
import { settingsDocumentKey } from '@/lib/settings-owner/state/owner-registry'

test('app colors preview cancels without saving and selection updates the shared settings value', async ({
  controlledClient,
}) => {
  const before = await fetchSettings(undefined, getClient())
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(settingsDocumentKey(queryClient), before)
  const application = createTestApplicationRuntime()
  const options = {
    application,
    command: { paletteOpen: true, paletteSearch: 'colors sage' },
    queryClient,
  }
  const first = await renderWithLoadedDialogs(
    <TestEditorStateProvider>
      <CommandPalette />
    </TestEditorStateProvider>,
    options,
  )
  const user = userEvent.setup()
  await screen.findByPlaceholderText(/Select app colors/)
  await waitFor(() => expect(paletteStyle()).toContain(SAGE_LIGHT_BACKGROUND))
  expect(controlledClient.controller.settingsWriteCount).toBe(0)

  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByPlaceholderText(/Select app colors/)).toBeNull())
  expect(before.values['workbench.palette']).toBe('graphite')
  expect(paletteStyle()).toContain(GRAPHITE_LIGHT_BACKGROUND)
  expect(controlledClient.controller.settingsWriteCount).toBe(0)
  first.unmount()

  await renderWithLoadedDialogs(
    <TestEditorStateProvider>
      <CommandPalette />
    </TestEditorStateProvider>,
    options,
  )
  await user.click(await screen.findByText('Sage'))
  await waitFor(async () =>
    expect((await fetchSettings(undefined, getClient())).values['workbench.palette']).toBe('sage'),
  )
  expect(controlledClient.controller.settingsWriteCount).toBe(1)
  expect(paletteStyle()).toContain(SAGE_LIGHT_BACKGROUND)
})

const GRAPHITE_LIGHT_BACKGROUND = '--background-solid: oklch(0.97 0.006 70);'
const SAGE_LIGHT_BACKGROUND = '--background-solid: oklch(0.98 0.003 90);'

// The palette is a <style> carrying both modes, not an attribute.
function paletteStyle() {
  return document.getElementById('platform-palette')?.textContent ?? ''
}
