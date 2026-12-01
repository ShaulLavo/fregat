import { projectionControl } from '../../../../../test/factories/diff-attachment'
import { observeDiffEditors } from '../../../../../test/factories/diff-attachment'
import { createSnapshotComparisonFixture } from '../../../../../test/factories/snapshot-comparison'
import { WorkspaceDocumentService } from '@/features/editor/state/document/workspace-document-service'
import { snapshotDiffAttachment } from '@/lib/comparisons/diff-attachment'
import { waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import type { Editor } from '@singapore-editor/dom'
import {
  createDiffRegionStore,
  createStackedProjection,
  createTextDiff,
  type DiffRenderRow,
} from '@singapore-editor/diff'

import { DiffPane } from '@/features/editor/components/diff-pane'
import { expect, test } from '../../../../../test/fixtures'
import { stubHighlightApi } from '../../../../../test/env/highlight-api'
import { renderWithProviders } from '../../../../../test/render'

// The point of holding the diff in a real document rather than as injected rows: a deletion is an
// ordinary buffer line, so it selects and copies like any other text. Nothing here mocks the
// editor — the copy handler under test is the one the editor installs on its own scroll element.

const OLD_TEXT = 'alpha\nbeta\ngamma\n'
const NEW_TEXT = 'alpha\nbeta changed\ngamma\n'

test('a selection over a deletion row copies the line with no diff marker', async () => {
  const { editor, rows } = await mountStackedDiff()
  const deletion = rowOffsets(rows, 'deletion')

  editor.setSelection(deletion.start, deletion.end)

  expect(copyPlainText()).toBe('beta')
})

test('a caret that selects nothing copies its whole line, terminator and all', async () => {
  const { editor, rows } = await mountStackedDiff()
  const deletion = rowOffsets(rows, 'deletion')

  // The old view returned nothing here and did not even `preventDefault`. A real editor treats a
  // collapsed caret as pointing at its line — including on a separator, where the line reads
  // `Show N unmodified lines`. Pinned rather than papered over: it is the sharpest visible change.
  editor.setSelection(deletion.start, deletion.start)

  expect(copyPlainText()).toBe('beta\n')
})

test('a mixed deletion and addition selection copies the actual admitted Git texts in displayed order', async ({
  client,
  server,
}) => {
  stubHighlightApi()
  const f = await createSnapshotComparisonFixture(server.root, client)
  const owner = new WorkspaceDocumentService(() => undefined, f.scope.environmentId)
  const lease = owner.comparisons.acquireSnapshotComparison({
    input: f.input,
    signal: new AbortController().signal,
  })
  const read = lease.read()
  if (read.kind !== 'ready' || read.input.kind !== 'snapshot')
    throw new RangeError('Actual retained Git source required')
  const attachment = snapshotDiffAttachment(read, read.input.display[0]!)!
  const observed = observeDiffEditors()
  const rendered = renderWithProviders(
    <DiffPane
      attachment={attachment}
      regions={createDiffRegionStore()}
      side='stacked'
      syntaxBackend={{ kind: 'tree-sitter', provider: null }}
      syntaxHighlight={false}
      theme={{}}
    />,
  )
  try {
    await waitFor(() =>
      expect(observed.read('stacked').editor.materializeFullText()).toContain('DISK'),
    )
    const rows = createStackedProjection(attachment.file).rows
    const deletion = rowOffsets(rows, 'deletion')
    const addition = rowOffsets(rows, 'addition')
    observed.read('stacked').editor.setSelection(deletion.start, addition.end)
    expect(copyPlainText()).toBe(
      'export const authority = "INDEX"\nexport const authority = "DISK"',
    )
    expect(lease.read()).toBe(read)
  } finally {
    rendered.unmount()
    lease.release()
    owner.dispose()
  }
})

async function mountStackedDiff() {
  stubHighlightApi()
  const file = createTextDiff({
    newFile: { path: 'repo/a.ts', text: NEW_TEXT },
    oldFile: { path: 'repo/a.ts', text: OLD_TEXT },
  })
  let mounted: Editor | null = null
  renderWithProviders(
    // As the app mounts it: StrictMode's mount -> unmount -> mount is the development path, and
    // what survives only the first mount is what breaks there.
    <StrictMode>
      <DiffPane
        attachment={projectionControl(file)}
        regions={createDiffRegionStore()}
        side='stacked'
        // No provider: a syntax pass would only colour rows this is not asking about.
        syntaxBackend={{ kind: 'tree-sitter', provider: null }}
        theme={{}}
        onRegisterEditor={(_side, editor) => {
          mounted = editor
        }}
      />
    </StrictMode>,
  )

  await waitFor(() => expect(mounted).not.toBeNull())

  return {
    editor: mounted as unknown as Editor,
    rows: createStackedProjection(file).rows,
  }
}

/** Where a row of this type starts and ends in the buffer the diff plugin holds. */
function rowOffsets(rows: readonly DiffRenderRow[], type: DiffRenderRow['type']) {
  const bufferRows = rows.filter(
    (row) => row.oldLineNumber !== undefined || row.newLineNumber !== undefined,
  )
  const index = bufferRows.findIndex((row) => row.type === type)
  // An `expect` rather than a throw: the house rule forbids bare `new Error`, and a missing fixture
  // row is a broken test rather than a structured failure worth a code and a fix.
  expect(index, `no ${type} row in the projection`).toBeGreaterThanOrEqual(0)

  const start = bufferRows.slice(0, index).reduce((offset, row) => offset + row.text.length + 1, 0)
  return { end: start + bufferRows[index]!.text.length, start }
}

/** The editor installs its copy handler on the scroll element; this is the event it would see. */
function copyPlainText() {
  const values = new Map<string, string>()
  const event = new Event('copy', { bubbles: true, cancelable: true }) as ClipboardEvent
  Object.defineProperty(event, 'clipboardData', {
    configurable: true,
    value: {
      getData: (format: string) => values.get(format) ?? '',
      setData: (format: string, value: string) => values.set(format, value),
    },
  })
  document.querySelector('.editor-diff-pane-stacked .editor-virtualized')!.dispatchEvent(event)

  return values.get('text/plain') ?? ''
}
