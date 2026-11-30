import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { commandIdSchema } from '@workspace/contracts'
import * as v from 'valibot'
import { StartPullRequestSessionDialog } from '@/features/chat-mode/components/lifecycle/start-pull-request-session-dialog'
import { registerEnvironmentQueryClient } from '@/lib/environments/state/query-clients'
import { activeServerOrigin } from '@/lib/environments/client'
import { providerQueryKeys } from '@/lib/requests/query-keys'
import { expect, test } from '../../../../../test/fixtures'
import { createObservedInProcessClient } from '../../../../../test/client'
import { createRailHarness } from '../../../../../test/factories/rail-harness'
import { installTestClient } from '../../../../../test/factories/client-binding'
import { renderWithProviders } from '../../../../../test/render'

test('provider discovery shows pending before an empty provider verdict', async ({
  client,
  server,
}) => {
  const harness = await createRailHarness(client, server)
  const queryClient = harness.application.getSnapshot().queryClient
  queryClient.removeQueries({ queryKey: providerQueryKeys.all })
  const barrier = Promise.withResolvers<void>()
  const observed = createObservedInProcessClient(server, async (request) => {
    if (new URL(request.url).pathname === '/providers') await barrier.promise
  })
  registerEnvironmentQueryClient(queryClient, activeServerOrigin(), observed)
  const rendered = renderWithProviders(
    <StartPullRequestSessionDialog
      open
      rootPath={harness.context.worktree!.path}
      onOpenChange={() => {}}
    />,
    {
      application: harness.application,
      queryClient,
    },
  )
  try {
    await screen.findByRole('dialog')
    expect(screen.queryByText('No provider is ready to run the session.')).toBeNull()
    expect(screen.getByRole('status')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled()
    await act(async () => barrier.resolve())
    await waitFor(() =>
      expect(queryClient.isFetching({ queryKey: providerQueryKeys.list() })).toBe(0),
    )
  } finally {
    barrier.resolve()
    rendered.unmount()
  }
})

test('the same submission reuses its ID while a different PR gets a new one', async ({
  client,
  server,
}) => {
  const harness = await createRailHarness(client, server)
  const queryClient = harness.application.getSnapshot().queryClient
  const submitted: string[] = []
  const interrupted = createObservedInProcessClient(server, async (request) => {
    if (new URL(request.url).pathname !== '/orchestration/pull-request-session') return
    submitted.push(
      v.parse(v.object({ commandId: commandIdSchema }), await request.json()).commandId,
    )
    throw new TypeError('Connection interrupted')
  })
  const restore = installTestClient(interrupted)
  const rendered = renderWithProviders(
    <StartPullRequestSessionDialog
      open
      rootPath={harness.context.worktree!.path}
      onOpenChange={() => {}}
    />,
    { application: harness.application, queryClient },
  )
  try {
    const field = await screen.findByRole('textbox', { name: 'Pull request' })
    fireEvent.change(field, { target: { value: '#7' } })
    await clickStart(7, submitted, 1)
    await clickStart(7, submitted, 2)
    fireEvent.change(field, { target: { value: '#8' } })
    await clickStart(8, submitted, 3)
    expect(submitted[1]).toBe(submitted[0])
    expect(submitted[2]).not.toBe(submitted[0])
  } finally {
    rendered.unmount()
    restore()
  }
})

async function clickStart(number: number, submitted: readonly string[], attempts: number) {
  const start = screen.getByRole('button', { name: `Start from #${number}` })
  await waitFor(() => expect(start).toBeEnabled())
  fireEvent.click(start)
  await waitFor(() => expect(submitted).toHaveLength(attempts))
  await waitFor(() => expect(start).toBeEnabled())
}
