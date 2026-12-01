import { getClient } from '@/lib/environments/client'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { expect, test } from '../../../../test/fixtures'
import { createTestQueryClient } from '../../../../test/providers'
import { renderWithLoadedDialogs } from '../../../../test/render'
import { createTestApplicationRuntime } from '../../../../test/factories/application-runtime'
import { TestEditorStateProvider } from '../../../../test/factories/editor-state-provider'
import { wallpaperPng } from '../../../../test/factories/wallpaper'
import { CommandPalette } from '@/features/command-palette/components/dialog'
import { fetchSettings } from '@/lib/settings-owner/state/transport'
import { useWallpaperPreviewStore } from '@/lib/appearance/wallpapers/state/preview-store'
import { settingsDocumentKey } from '@/lib/settings-owner/state/owner-registry'

test('the highlighted wallpaper previews, Escape drops it unsaved, and a pick is written', async ({
  client,
  controlledClient,
}) => {
  const asset = (await client.themes.wallpapers.post({ file: new File([wallpaperPng()], 'x.png') }))
    .data!
  const before = await fetchSettings(undefined, getClient())
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(settingsDocumentKey(queryClient), before)
  const options = {
    application: createTestApplicationRuntime(),
    command: { paletteOpen: true, paletteSearch: 'wallpaper x' },
    queryClient,
  }
  const first = await renderWithLoadedDialogs(
    <TestEditorStateProvider>
      <CommandPalette />
    </TestEditorStateProvider>,
    options,
  )
  const user = userEvent.setup()
  await screen.findByPlaceholderText(/Select a wallpaper/)
  await waitFor(() =>
    expect(useWallpaperPreviewStore.getState().source).toEqual({
      kind: 'library',
      asset: asset.id,
    }),
  )

  await user.keyboard('{Escape}')
  await waitFor(() => expect(useWallpaperPreviewStore.getState().source).toBeNull())
  expect(controlledClient.controller.settingsWriteCount).toBe(0)
  first.unmount()

  await renderWithLoadedDialogs(
    <TestEditorStateProvider>
      <CommandPalette />
    </TestEditorStateProvider>,
    options,
  )
  await user.click(await screen.findByText('x'))
  await waitFor(async () => {
    const { enabled, source } = (await fetchSettings(undefined, getClient())).values[
      'workbench.wallpaper'
    ]
    expect(enabled).toBe(true)
    expect(source).toEqual({ kind: 'library', asset: asset.id })
  })
  expect(controlledClient.controller.settingsWriteCount).toBe(1)
})
