import { act, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { settingsDocumentKey } from '@/lib/settings-owner/state/owner-registry'

import { useActiveFileChip } from '@/features/chat/hooks/composer/use-active-file-chip'
import { openEditorContentInWorkbenchPanels } from '@/lib/workbench-layout/panels'
import { documentTab } from '@/lib/documents/utils/tabs'
import { fileDocument, fileResource, filesystemPath } from '@/lib/documents/utils/identity'
import { createTestApplicationRuntime } from '../../../../../test/factories/application-runtime'
import { TestEditorStateProvider } from '../../../../../test/factories/editor-state-provider'
import { settingsSnapshot } from '../../../../../test/factories/settings'
import { expect, test } from '../../../../../test/fixtures'
import { createTestQueryClient } from '../../../../../test/providers'
import { renderWithProviders } from '../../../../../test/render'

test('dismissal expires after switching from A to B and back to A', async () => {
  const application = createTestApplicationRuntime()
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    settingsSnapshot({ values: { 'chat.activeFileContext': true } }),
  )
  const workspace = application.getSnapshot().editor.workspaceStore
  function select(path: string) {
    const state = workspace.getState()
    state.setWorkbenchPanels(
      openEditorContentInWorkbenchPanels(
        state.workbenchPanels,
        documentTab(fileDocument(fileResource(filesystemPath(path)))),
      ),
    )
  }
  select('/repo/a.ts')
  renderWithProviders(
    <TestEditorStateProvider>
      <Chip />
    </TestEditorStateProvider>,
    { application, queryClient },
  )
  expect(screen.getByRole('status')).toHaveTextContent('a.ts')
  await userEvent.click(screen.getByRole('button', { name: 'Remove' }))
  expect(screen.getByRole('status')).toBeEmptyDOMElement()
  act(() => select('/repo/b.ts'))
  expect(screen.getByRole('status')).toHaveTextContent('b.ts')
  act(() => select('/repo/a.ts'))
  expect(screen.getByRole('status')).toHaveTextContent('a.ts')
})

function Chip() {
  const chip = useActiveFileChip('/repo')
  return (
    <>
      <output role='status'>{chip.path}</output>
      <button onClick={chip.remove}>Remove</button>
    </>
  )
}
