import { editorQueryKeys } from '@/features/editor/utils/query-keys'
import {
  createWorkspaceTextChanges,
  createWorkspaceResourcePreview,
  textChangePreview,
} from '../../../../test/factories/workspace-text-changes'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'
import { DiffEditor } from '@/features/editor/components/diff-editor'
import { operationDiffAttachment } from '@/lib/comparisons/diff-attachment'
import { EditorDocumentStateContext } from '@/features/editor/state/document/document-state'
import { createOperationComparisonFixture } from '../../../../test/factories/operation-comparison'
import { observeDiffEditors } from '../../../../test/factories/diff-attachment'
import { stubEditorViewport } from '../../../../test/env/editor-viewport'
import { stubHighlightApi } from '../../../../test/env/highlight-api'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { vi } from 'vitest'

import { WorkspaceEditPreviewDialog } from '@/features/editor/components/workspace-edit-preview-dialog'
import { WorkspaceEditRecoveryDialog } from '@/features/editor/components/workspace-edit-recovery-dialog'
import { WorkspaceEditServiceContext } from '@/features/editor/state/edit/workspace-edit-context'
import type { WorkspaceEditService } from '@/features/editor/state/edit/workspace-edit-service'
import type {
  WorkspaceEditPreview,
  WorkspaceEditRecovery,
  WorkspaceEditServiceSnapshot,
} from '@/features/editor/state/edit/workspace-edit-types'
import { FocusService } from '@/lib/focus/state/service'
import { expect, test } from '../../../../test/fixtures'
import { renderWithProviders } from '../../../../test/render'

const RECOVERY: WorkspaceEditRecovery = {
  affectedPaths: ['src/already-restored.ts', 'src/remaining.ts', 'package.json'].map(
    filesystemPath,
  ),
  generation: 7,
  operationId: '10000000-0000-4000-8000-000000000063',
  unrecoveredPaths: ['src/remaining.ts', 'package.json'].map(filesystemPath),
}

test('shows ordered text and resource labels', () => {
  const harness = new DialogServiceHarness(awaitingSnapshot())
  renderDialogs(harness)

  const dialog = screen.getByRole('dialog', { name: 'Update project files' })
  const rows = within(within(dialog).getByRole('list')).getAllByRole('listitem')
  const operationLabels = [
    'Edit text',
    'Edit text',
    'Edit text',
    'Create file',
    'Rename file',
    'Delete file',
    'Create file',
  ]
  const targetLabels = [
    'Open, has unsaved edits',
    'Open, left unsaved',
    'Saved to disk',
    'Saved to disk',
    'Saved to disk',
    'Saved to disk',
    'No change',
  ]

  expect(rows).toHaveLength(operationLabels.length)
  for (const [index, label] of operationLabels.entries()) {
    expect(rows[index]).toHaveTextContent(label)
    expect(rows[index]).toHaveTextContent(targetLabels[index]!)
  }
  expect(rows[4]).toHaveTextContent('/repo/src/old.ts → /repo/src/renamed.ts')
  expect(within(dialog).getByText('7 changes')).toHaveClass('tabular-nums')
  expect(dialog).toHaveTextContent(
    'Open files get the change as unsaved edits. Closed files, and files created, renamed or deleted, are saved to disk right away.',
  )
  expect(dialog).toHaveTextContent(
    "To undo it, use Undo multi-file edit or the file's History tab.",
  )
})

test('groups and confirms needsConfirmation annotations', () => {
  const harness = new DialogServiceHarness(
    awaitingSnapshot({
      annotations: [
        {
          description: 'Safe mechanical rewrite',
          id: 'format',
          label: 'Format imports',
          needsConfirmation: false,
        },
        {
          description: 'Updates package metadata',
          id: 'metadata',
          label: 'Security-sensitive edit',
          needsConfirmation: true,
        },
      ],
    }),
  )
  renderDialogs(harness)

  const safe = screen.getByText('Format imports')
  const guarded = screen.getByText('Security-sensitive edit')
  const annotationGroup = guarded.closest('div[class*="bg-warning"]')

  expect(annotationGroup).not.toBeNull()
  expect(annotationGroup).toContainElement(safe)
  expect(safe.parentElement).toHaveTextContent('Format imports — Safe mechanical rewrite')
  expect(safe.parentElement).not.toHaveTextContent('check before applying')
  expect(guarded.parentElement).toHaveTextContent(
    'Security-sensitive edit — Updates package metadata — check before applying',
  )
})

test('offers only all-or-nothing confirmation with no file or hunk selectors', () => {
  const harness = new DialogServiceHarness(awaitingSnapshot())
  renderDialogs(harness)

  const dialog = screen.getByRole('dialog', { name: 'Update project files' })
  const buttons = within(dialog)
    .getAllByRole('button')
    .map((button) => button.textContent?.trim())

  expect(buttons).toEqual(['Cancel', 'Make these changes'])
  expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument()
  expect(within(dialog).queryByRole('radio')).not.toBeInTheDocument()
  expect(dialog.querySelectorAll('input, select')).toHaveLength(0)
})

test('cancel restores focus and settles the producer as cancelled', async () => {
  const user = userEvent.setup()
  const focus = new FocusService()
  const opener = document.createElement('button')
  opener.textContent = 'Request code action'
  document.body.append(opener)
  opener.focus()
  const registration = focus.register({
    area: 'global',
    element: opener,
    id: { kind: 'app-shell' },
    onIntent: (_intent, element) => {
      element.focus()
      return true
    },
  })
  const harness = new DialogServiceHarness(idleSnapshot())

  try {
    renderDialogs(harness, focus)
    act(() => harness.setSnapshot(awaitingSnapshot()))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await expect(harness.producerSettlement).resolves.toEqual({ status: 'cancelled' })
    await waitFor(() => expect(document.activeElement).toBe(opener))
    expect(harness.cancelPreview).toHaveBeenCalledWith('10000000-0000-4000-8000-000000000063')
  } finally {
    registration.unregister()
    opener.remove()
  }
})

test('apply uses Spinner and disables cancel after commit begins', async ({ client, server }) => {
  const fixture = await createWorkspaceResourcePreview(client)
  const rendered = renderWithProviders(
    <WorkspaceEditServiceContext value={fixture.service}>
      <WorkspaceEditPreviewDialog />
    </WorkspaceEditServiceContext>,
  )
  try {
    const apply = screen.getByRole('button', { name: 'Make these changes' })
    expect(apply).toBeEnabled()
    act(() => apply.click())
    expect(fixture.service.getSnapshot().phase).toBe('committing')
    expect(fixture.service.getSnapshot().preview?.operationId).toBe(fixture.operationId)
    expect(apply).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(apply.querySelector('[data-slot="spinner"]')).not.toBeNull()
    expect(screen.getByText('Changing files…')).toBeInTheDocument()
    await expect(fixture.pending).resolves.toEqual({ status: 'applied' })
    expect(await readFile(join(server.root, 'created.ts'), 'utf8')).toBe('')
  } finally {
    fixture.service.cancelPreview(fixture.operationId)
    await fixture.pending
    rendered.unmount()
  }
})

test('a stale preview disables apply and explains rerun', () => {
  const harness = new DialogServiceHarness(
    workspaceSnapshot({ phase: 'stale', preview: workspacePreview() }),
  )
  renderDialogs(harness)

  expect(
    screen.getByText('The files changed after this preview was made. Run the edit again.'),
  ).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Make these changes' })).toBeDisabled()
})

test('partial recovery lists exact relative paths and no undo action', () => {
  const harness = new DialogServiceHarness(recoverySnapshot())
  renderDialogs(harness)

  const dialog = screen.getByRole('dialog', { name: 'Some files could not be put back' })
  const paths = within(dialog)
    .getAllByRole('listitem')
    .map((item) => item.textContent)

  expect(paths).toEqual(['src/remaining.ts', 'package.json'])
  expect(within(dialog).getByText('2 files not put back')).toHaveClass('tabular-nums')
  expect(within(dialog).queryByRole('button', { name: /undo/i })).not.toBeInTheDocument()
  expect(within(dialog).queryByText(/workspace undo/i)).not.toBeInTheDocument()
})

test('restores the recovery surface after reload and retries only remaining compensation', async () => {
  const user = userEvent.setup()
  const harness = new DialogServiceHarness(recoverySnapshot())
  renderDialogs(harness)

  const dialog = screen.getByRole('dialog', { name: 'Some files could not be put back' })
  expect(within(dialog).queryByText('src/already-restored.ts')).not.toBeInTheDocument()
  expect(within(dialog).getByText('src/remaining.ts')).toBeInTheDocument()

  await user.click(within(dialog).getByRole('button', { name: 'Try again' }))

  expect(harness.retryRecovery).toHaveBeenCalledOnce()
  expect(screen.getByText('Putting files back…')).toBeInTheDocument()
})

test('requires separate exact-path confirmation before discarding partial recovery data', async () => {
  const user = userEvent.setup()
  const harness = new DialogServiceHarness(recoverySnapshot())
  renderDialogs(harness)

  await user.click(screen.getByRole('button', { name: 'Delete saved copies' }))
  expect(harness.discardRecoveryData).not.toHaveBeenCalled()

  const confirmation = screen.getByRole('dialog', { name: 'Delete the saved copies?' })
  expect(confirmation).toHaveTextContent(
    'These files may still hold part of the failed edit. Once the copies are gone, they cannot be put back.',
  )
  expect(
    within(confirmation)
      .getAllByRole('listitem')
      .map((item) => item.textContent),
  ).toEqual(['src/remaining.ts', 'package.json'])

  await user.click(within(confirmation).getByRole('button', { name: 'Delete copies' }))
  expect(harness.discardRecoveryData).toHaveBeenCalledWith(['src/remaining.ts', 'package.json'])
})

test('discard warns then leaves affected live buffers in recovery conflict with Save disabled', async () => {
  const user = userEvent.setup()
  const harness = new DialogServiceHarness(recoverySnapshot(), { retainRecoveryAfterDiscard: true })
  renderDialogs(harness)

  await user.click(screen.getByRole('button', { name: 'Delete saved copies' }))
  const confirmation = screen.getByRole('dialog', { name: 'Delete the saved copies?' })
  expect(confirmation).toHaveTextContent('These files may still hold part of the failed edit.')
  await user.click(within(confirmation).getByRole('button', { name: 'Delete copies' }))

  expect(await screen.findByText('Some files may be wrong')).toBeInTheDocument()
  expect(screen.getByText('src/remaining.ts')).toBeInTheDocument()
  expect(screen.getByText(/Saving is off for these files/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Save these files' })).toBeDisabled()

  await user.click(screen.getByRole('button', { name: 'Close' }))

  expect(harness.dismissResult).toHaveBeenCalledOnce()
  expect(screen.queryByRole('dialog', { name: 'Some files may be wrong' })).not.toBeInTheDocument()
})

test('dismissal never releases a partial journal', async () => {
  const user = userEvent.setup()
  const harness = new DialogServiceHarness(recoverySnapshot())
  renderDialogs(harness)

  await user.keyboard('{Escape}')

  expect(
    screen.getByRole('dialog', { name: 'Some files could not be put back' }),
  ).toBeInTheDocument()
  expect(harness.discardRecoveryData).not.toHaveBeenCalled()
  expect(harness.retryRecovery).not.toHaveBeenCalled()
  expect(harness.getSnapshot().recovery).toEqual(RECOVERY)
})

test('uses distinct loading and empty verdict states', () => {
  const harness = new DialogServiceHarness(workspaceSnapshot({ phase: 'preparing' }))
  renderDialogs(harness)

  expect(screen.getByRole('status', { name: 'Preparing the preview' })).toHaveAttribute(
    'data-slot',
    'loading-state',
  )
  expect(screen.queryByText('Nothing to change')).not.toBeInTheDocument()

  act(() => {
    harness.setSnapshot(awaitingSnapshot({ operationCount: 0, rows: [] }))
  })

  expect(screen.queryByRole('status', { name: 'Preparing the preview' })).not.toBeInTheDocument()
  expect(screen.getByText('Nothing to change')).toBeInTheDocument()
})

type DialogHarnessOptions = {
  readonly retainRecoveryAfterDiscard?: boolean
}

class DialogServiceHarness {
  private readonly listeners = new Set<() => void>()
  private resolveProducer!: (result: { readonly status: 'cancelled' }) => void
  private snapshot: WorkspaceEditServiceSnapshot

  readonly producerSettlement = new Promise<{ readonly status: 'cancelled' }>((resolve) => {
    this.resolveProducer = resolve
  })

  readonly cancelPreview = vi.fn(() => {
    this.setSnapshot(workspaceSnapshot({ phase: 'cancelled' }))
    this.resolveProducer({ status: 'cancelled' })
  })

  readonly confirmPreview = vi.fn(() => {
    this.setSnapshot(workspaceSnapshot({ phase: 'committing', preview: this.snapshot.preview }))
  })

  readonly discardRecoveryData = vi.fn(async (_paths: readonly string[]) => {
    this.setSnapshot(
      workspaceSnapshot({
        phase: 'released',
        recovery: this.options.retainRecoveryAfterDiscard ? this.snapshot.recovery : null,
      }),
    )
    return true
  })

  readonly getSnapshot = (): WorkspaceEditServiceSnapshot => this.snapshot

  readonly dismissResult = vi.fn(() => {
    this.setSnapshot(workspaceSnapshot({ phase: 'idle' }))
  })

  readonly retryRecovery = vi.fn(async () => {
    this.setSnapshot(workspaceSnapshot({ phase: 'recovering', recovery: this.snapshot.recovery }))
    return true
  })

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  constructor(
    snapshot: WorkspaceEditServiceSnapshot,
    private readonly options: DialogHarnessOptions = {},
  ) {
    this.snapshot = snapshot
  }

  asService(): WorkspaceEditService {
    return this as unknown as WorkspaceEditService
  }

  setSnapshot(snapshot: WorkspaceEditServiceSnapshot): void {
    this.snapshot = snapshot
    for (const listener of this.listeners) listener()
  }
}

function renderDialogs(harness: DialogServiceHarness, focusService?: FocusService): void {
  renderWithProviders(
    <WorkspaceEditServiceContext value={harness.asService()}>
      <WorkspaceEditPreviewDialog />
      <WorkspaceEditRecoveryDialog />
    </WorkspaceEditServiceContext>,
    { command: false, focusService },
  )
}

function idleSnapshot(): WorkspaceEditServiceSnapshot {
  return workspaceSnapshot({ phase: 'idle' })
}

function awaitingSnapshot(
  previewOverrides: Partial<WorkspaceEditPreview> = {},
): WorkspaceEditServiceSnapshot {
  return workspaceSnapshot({
    canCancel: true,
    phase: 'awaiting-confirmation',
    preview: workspacePreview(previewOverrides),
  })
}

function recoverySnapshot(): WorkspaceEditServiceSnapshot {
  return workspaceSnapshot({
    code: 'workspace-edit-recovery-required',
    message: 'Some files still need to be put back.',
    phase: 'recovery-required',
    recovery: RECOVERY,
  })
}

function workspaceSnapshot(
  overrides: Partial<WorkspaceEditServiceSnapshot>,
): WorkspaceEditServiceSnapshot {
  return {
    canCancel: false,
    canRedo: false,
    canUndo: false,
    code: null,
    message: null,
    phase: 'idle',
    preview: null,
    recovery: null,
    ...overrides,
  }
}

function workspacePreview(overrides: Partial<WorkspaceEditPreview> = {}): WorkspaceEditPreview {
  return {
    annotations: [],
    label: 'Update project files',
    operationCount: 7,
    operationId: '10000000-0000-4000-8000-000000000063',
    rows: [
      {
        comparison: null,
        file: null,
        annotationIds: [],
        ignored: false,
        index: 0,
        kind: 'text-document',
        path: filesystemPath('/repo/src/dirty.ts'),
        targetKind: 'dirty',
      },
      {
        comparison: null,
        file: null,
        annotationIds: [],
        ignored: false,
        index: 1,
        kind: 'text-document',
        path: filesystemPath('/repo/src/open.ts'),
        targetKind: 'open',
      },
      {
        comparison: null,
        file: null,
        annotationIds: [],
        ignored: false,
        index: 2,
        kind: 'text-document',
        path: filesystemPath('/repo/src/unopened.ts'),
        targetKind: 'unopened',
      },
      {
        comparison: null,
        file: null,
        annotationIds: [],
        ignored: false,
        index: 3,
        kind: 'create',
        path: filesystemPath('/repo/src/new.ts'),
      },
      {
        comparison: null,
        file: null,
        annotationIds: [],
        fromPath: filesystemPath('/repo/src/old.ts'),
        ignored: false,
        index: 4,
        kind: 'rename',
        path: filesystemPath('/repo/src/old.ts'),
        toPath: filesystemPath('/repo/src/renamed.ts'),
      },
      {
        comparison: null,
        file: null,
        annotationIds: [],
        ignored: false,
        index: 5,
        kind: 'delete',
        path: filesystemPath('/repo/src/removed.ts'),
      },
      {
        comparison: null,
        file: null,
        annotationIds: [],
        ignored: true,
        index: 6,
        kind: 'create',
        path: filesystemPath('/repo/src/already-there.ts'),
      },
    ],
    undoCategory: 'workspace',
    ...overrides,
  }
}

test('actual operation preview installs its captured file and independently releases the mounted view', async ({
  server,
  client,
}) => {
  stubHighlightApi()
  stubEditorViewport({ height: 160, width: 420 })
  const fixture = await createOperationComparisonFixture(server.root, client)
  const observation = observeDiffEditors()
  const rendered = renderWithProviders(
    <EditorDocumentStateContext value={fixture.store}>
      <WorkspaceEditServiceContext value={fixture.service}>
        <WorkspaceEditPreviewDialog />
      </WorkspaceEditServiceContext>
    </EditorDocumentStateContext>,
  )
  await waitFor(() => expect(observation.all().length).toBe(1))
  await waitFor(() =>
    expect(observation.read('stacked').editor.materializeFullText()).toContain('after'),
  )
  expect(fixture.store.getState().snapshotComparisons.size).toBe(2)
  expect(observation.read('stacked').editor.materializeFullText()).toContain('before')
  expect(fixture.row.file).toBe(fixture.input.display)
  expect([...fixture.store.getState().snapshotComparisons.values()]).toContain(fixture.read)
  const installed = observation.read('stacked')
  expect(installed.snapshot.textSnapshot.readRange(0, installed.snapshot.textSnapshot.length)).toBe(
    installed.editor.materializeFullText(),
  )
  const secondView = renderWithProviders(
    <EditorDocumentStateContext value={fixture.store}>
      <div style={{ height: 160 }}>
        <DiffEditor
          attachment={operationDiffAttachment(fixture.read, fixture.file)}
          mode='stacked'
        />
      </div>
    </EditorDocumentStateContext>,
  )
  await waitFor(() => expect(observation.all().length).toBe(2))
  expect(fixture.store.getState().snapshotComparisons.size).toBe(3)
  expect(observation.all()[0]!.editor).not.toBe(observation.all()[1]!.editor)
  for (const view of observation.all()) expect(view.editor.materializeFullText()).toContain('after')
  secondView.unmount()
  expect(fixture.store.getState().snapshotComparisons.size).toBe(2)
  await waitFor(() => expect(observation.all()).toHaveLength(1))
  rendered.unmount()
  expect(fixture.store.getState().snapshotComparisons.size).toBe(1)
  expect(fixture.document.buffer.materializeFullText()).toBe(
    fixture.input.old.materializeFullText(),
  )
  fixture.service.cancelPreview(fixture.operationId)
  await fixture.pending
  expect(fixture.store.getState().snapshotComparisons.size).toBe(0)
})

test('cold native import and installed zero geometry both refuse confirmation', async ({
  client,
  server,
}) => {
  stubHighlightApi()
  const key = editorQueryKeys.previewDiffModule
  resourceQueryClient.removeQueries({ queryKey: key })
  const fixture = await createOperationComparisonFixture(server.root, client)
  const rendered = renderWithProviders(
    <EditorDocumentStateContext value={fixture.store}>
      <WorkspaceEditServiceContext value={fixture.service}>
        <WorkspaceEditPreviewDialog />
      </WorkspaceEditServiceContext>
    </EditorDocumentStateContext>,
  )
  try {
    const button = screen.getByRole('button', { name: 'Make these changes' })
    expect(resourceQueryClient.getQueryState(key)?.status).toBe('pending')
    expect(resourceQueryClient.getQueryData(key)).toBeUndefined()
    expect(screen.getByRole('status', { name: 'Loading comparison' })).toBeVisible()
    expect(document.querySelectorAll('.editor-diff-pane')).toHaveLength(0)
    expect(fixture.store.getState().snapshotComparisons.size).toBe(1)
    expect(button).toBeDisabled()
    act(() => button.click())
    expect(fixture.service.getSnapshot().phase).toBe('awaiting-confirmation')
    expect(fixture.document.buffer.materializeFullText()).toBe(
      fixture.input.old.materializeFullText(),
    )
    await waitFor(() => expect(resourceQueryClient.getQueryState(key)?.status).toBe('success'))
    await waitFor(() => expect(document.querySelectorAll('.editor-diff-pane')).toHaveLength(1))
    expect(fixture.store.getState().snapshotComparisons.size).toBe(2)
    expect(button).toBeDisabled()
    act(() => button.click())
    expect(fixture.service.getSnapshot().phase).toBe('awaiting-confirmation')
    expect(fixture.document.buffer.materializeFullText()).toBe(
      fixture.input.old.materializeFullText(),
    )
  } finally {
    fixture.service.cancelPreview(fixture.operationId)
    await fixture.pending
    rendered.unmount()
  }
  expect(fixture.store.getState().snapshotComparisons.size).toBe(0)
})

test('cancel during native import pending returns focus and late import creates no presentation interest', async ({
  client,
  server,
}) => {
  stubHighlightApi()
  stubEditorViewport({ height: 160, width: 420 })
  resourceQueryClient.removeQueries({ queryKey: editorQueryKeys.previewDiffModule })
  await writeFile(join(server.root, 'first.ts'), 'export const before = 1\n')
  const fixture = createWorkspaceTextChanges(client)
  const focus = new FocusService()
  const opener = document.createElement('button')
  document.body.append(opener)
  const registration = focus.register({
    area: 'global',
    element: opener,
    id: { kind: 'app-shell' },
    onIntent: (_intent, element) => {
      element.focus()
      return true
    },
  })
  const rendered = renderWithProviders(
    <EditorDocumentStateContext value={fixture.store}>
      <WorkspaceEditServiceContext value={fixture.service}>
        <WorkspaceEditPreviewDialog />
      </WorkspaceEditServiceContext>
    </EditorDocumentStateContext>,
    { focusService: focus },
  )
  let pending: Promise<unknown> | null = null
  try {
    act(() => opener.focus())
    act(() => {
      pending = fixture.service.applyTextChange({
        source: 'search-replace',
        signal: new AbortController().signal,
        prepare: async (operation) => ({
          label: 'Pending presentation',
          requireConfirmation: true,
          targets: [
            {
              source: await operation.readText(filesystemPath('first.ts')),
              edits: [{ from: 13, to: 19, text: 'after' }],
            },
          ],
        }),
      })
    })
    await textChangePreview(fixture.service)
    expect(screen.getByRole('status', { name: 'Loading comparison' })).toBeVisible()
    expect(resourceQueryClient.getQueryState(editorQueryKeys.previewDiffModule)?.status).toBe(
      'pending',
    )
    expect(screen.getByRole('button', { name: 'Make these changes' })).toBeDisabled()
    expect(fixture.store.getState().snapshotComparisons.size).toBe(1)
    act(() => screen.getByRole('button', { name: 'Cancel' }).click())
    await expect(pending).resolves.toEqual({ status: 'cancelled' })
    expect(fixture.store.getState().snapshotComparisons.size).toBe(0)
    await waitFor(() => expect(document.activeElement).toBe(opener))
    await waitFor(() =>
      expect(resourceQueryClient.getQueryState(editorQueryKeys.previewDiffModule)?.status).toBe(
        'success',
      ),
    )
    expect(fixture.store.getState().snapshotComparisons.size).toBe(0)
    expect(document.querySelectorAll('.editor-diff-pane')).toHaveLength(0)
    expect(await readFile(join(server.root, 'first.ts'), 'utf8')).toBe('export const before = 1\n')
  } finally {
    fixture.service.cancelPreview(fixture.service.getSnapshot().preview?.operationId ?? '')
    await pending
    rendered.unmount()
    registration.unregister()
    opener.remove()
  }
})

test('actual resource-only preview confirms without requesting the diff module', async ({
  client,
  server,
}) => {
  resourceQueryClient.removeQueries({ queryKey: editorQueryKeys.previewDiffModule })
  const fixture = await createWorkspaceResourcePreview(client)
  const pending = fixture.pending
  const rendered = renderWithProviders(
    <EditorDocumentStateContext value={fixture.store}>
      <WorkspaceEditServiceContext value={fixture.service}>
        <WorkspaceEditPreviewDialog />
      </WorkspaceEditServiceContext>
    </EditorDocumentStateContext>,
  )
  try {
    expect(resourceQueryClient.getQueryData(editorQueryKeys.previewDiffModule)).toBeUndefined()
    expect(resourceQueryClient.getQueryState(editorQueryKeys.previewDiffModule)?.fetchStatus).toBe(
      'idle',
    )
    expect(document.querySelectorAll('.editor-diff-pane')).toHaveLength(0)
    const button = screen.getByRole('button', { name: 'Make these changes' })
    expect(button).toBeEnabled()
    act(() => button.click())
    await expect(pending).resolves.toEqual({ status: 'applied' })
    expect(await readFile(join(server.root, 'created.ts'), 'utf8')).toBe('')
    expect(resourceQueryClient.getQueryData(editorQueryKeys.previewDiffModule)).toBeUndefined()
    expect(fixture.store.getState().snapshotComparisons.size).toBe(0)
  } finally {
    fixture.service.cancelPreview(fixture.service.getSnapshot().preview?.operationId ?? '')
    rendered.unmount()
    await pending
  }
})
