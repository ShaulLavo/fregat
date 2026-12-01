import { act, screen, waitFor } from '@testing-library/react'
import { createError } from 'evlog'
import type { LogHistoryPage } from '@workspace/contracts'

import { LogsPanel } from '@/features/logs/components/panel'
import { logsKeys } from '@/features/logs/utils/query-keys'
import { TestEditorStateProvider as EditorStateProvider } from '../../../../test/factories/editor-state-provider'
import { expect, test } from '../../../../test/fixtures'
import { renderWithProviders } from '../../../../test/render'

function emptyHistoryPage(): LogHistoryPage {
  return {
    kind: 'history',
    token: 'empty-view',
    nextCursor: null,
    events: [],
    detailsById: {},
    facets: { areas: [], sources: [] },
    summary: {
      actions: [],
      areas: [],
      durationP95Ms: null,
      errorCount: 0,
      firstTimestamp: null,
      generatedAt: '2026-05-25T10:00:00.000Z',
      lastTimestamp: null,
      levels: [],
      slowCount: 0,
      sources: [],
      timeline: [],
      total: 0,
      warnCount: 0,
    },
  }
}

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
      emptyHistoryPage(),
    )
  })

  await waitFor(() => {
    expect(screen.queryByRole('status', { name: 'Loading logs' })).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('No logs match the current filters.')
  })
})
