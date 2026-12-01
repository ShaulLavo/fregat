import { act, screen, waitFor } from '@testing-library/react'
import { createError } from 'evlog'

import { LogsPanel } from '@/features/logs/components/panel'
import { logsKeys } from '@/features/logs/utils/query-keys'
import { TestEditorStateProvider as EditorStateProvider } from '../../../../test/factories/editor-state-provider'
import { expect, test } from '../../../../test/fixtures'
import { renderWithProviders } from '../../../../test/render'

// The identity row's context menu reads the workspace store, like every pane header.
function renderLogsPanel() {
  return renderWithProviders(
    <EditorStateProvider>
      <LogsPanel active={false} />
    </EditorStateProvider>,
  )
}

test('renders one error banner when log history fails', async () => {
  const { queryClient } = renderLogsPanel()
  const queries = queryClient.getQueryCache().findAll({ queryKey: logsKeys.all })
  expect(queries.map((query) => query.queryKey[1])).toEqual(['history'])
  act(() => {
    queries[0]?.setState({ error: createError('Logs unavailable'), status: 'error' })
  })

  await waitFor(() => {
    expect(screen.getAllByText('Could not read local logs.')).toHaveLength(1)
  })
})

test('shows loading before declaring an empty log result', async () => {
  const { queryClient } = renderLogsPanel()
  expect(screen.getByRole('status', { name: 'Loading logs' })).toBeVisible()
  expect(screen.queryByText('No logs match the current filters.')).toBeNull()

  act(() => {
    queryClient.setQueriesData(
      { queryKey: [...logsKeys.all, 'history'] as const },
      { detailsById: {}, events: [], nextCursor: null, total: 0 },
    )
  })

  await waitFor(() => {
    expect(screen.queryByRole('status', { name: 'Loading logs' })).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('No logs match the current filters.')
  })
})
