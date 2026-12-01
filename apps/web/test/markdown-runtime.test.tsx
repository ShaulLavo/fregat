import { createEditorTextBuffer } from '@singapore-editor/core/document'
import { fireEvent, screen } from '@testing-library/react'
import { vi } from 'vitest'

import { AssistantMarkdown } from '@/features/chat/components/markdown/assistant-markdown'
import { MarkdownPreviewPane } from '@/features/workbench/components/markdown/markdown-preview-pane'
import { createMarkdownScrollSync } from '@/features/workbench/state/markdown-scroll-sync'
import { markdownRuntimeQueryOptions } from '@/lib/markdown/state/runtime'
import { markdownQueryKeys } from '@/lib/markdown/utils/query-keys'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'
import { TestEditorStateProvider } from './factories/editor-state-provider'
import { expect, test } from './fixtures'
import { renderWithProviders } from './render'

test('the shared runtime loads for both AssistantMarkdown and MarkdownPreviewPane and settles loading views', async () => {
  resourceQueryClient.removeQueries({ queryKey: markdownQueryKeys.runtime, exact: true })
  renderWithProviders(
    <TestEditorStateProvider>
      <AssistantMarkdown text={'# Parsed heading\n\nA **formatted** answer.'} />
      <MarkdownPreviewPane
        buffer={createEditorTextBuffer('## Preview heading\n\nA **previewed** doc.')}
        documentPath='preview.md'
        rootPath=''
        sync={createMarkdownScrollSync()}
      />
    </TestEditorStateProvider>,
  )

  expect(screen.getByLabelText('Loading message renderer')).toBeInTheDocument()
  expect(screen.getByLabelText('Loading Markdown preview')).toBeInTheDocument()
  expect(document.querySelector('[data-chat-markdown-raw]')?.textContent).toBe(
    '# Parsed heading\n\nA **formatted** answer.',
  )
  expect(await screen.findByRole('heading', { name: 'Parsed heading' })).toBeInTheDocument()
  expect(await screen.findByRole('heading', { name: 'Preview heading' })).toBeInTheDocument()
  expect(screen.getByText('formatted', { selector: 'strong' })).toBeInTheDocument()
  expect(screen.getByText('previewed', { selector: 'strong' })).toBeInTheDocument()
  expect(screen.queryByLabelText('Loading message renderer')).not.toBeInTheDocument()
  expect(screen.queryByLabelText('Loading Markdown preview')).not.toBeInTheDocument()
  expect(screen.queryByText('Unable to load message renderer')).not.toBeInTheDocument()
  expect(screen.queryByText('Unable to load Markdown preview')).not.toBeInTheDocument()
})

test('MarkdownPreviewPane recovers from a failed runtime load via Try again', async () => {
  resourceQueryClient.removeQueries({ queryKey: markdownQueryKeys.runtime, exact: true })
  const runtimeModule = await import('@workspace/markdown/utils/tree-sitter-session')
  const spy = vi
    .spyOn(runtimeModule, 'initializeTreeSitterMarkdown')
    .mockRejectedValueOnce({ name: 'RuntimeLoadError', message: 'simulated load failure' })
  try {
    renderWithProviders(
      <TestEditorStateProvider>
        <MarkdownPreviewPane
          buffer={createEditorTextBuffer('## Recovered preview\n\n**ok**')}
          documentPath='recovered.md'
          rootPath=''
          sync={createMarkdownScrollSync()}
        />
      </TestEditorStateProvider>,
    )

    expect(await screen.findByText('Unable to load Markdown preview')).toBeInTheDocument()
    const retry = screen.getByRole('button', { name: 'Try again' })
    fireEvent.click(retry)
    expect(await screen.findByRole('heading', { name: 'Recovered preview' })).toBeInTheDocument()
    expect(screen.getByText('ok', { selector: 'strong' })).toBeInTheDocument()
    expect(resourceQueryClient.getQueryData(markdownRuntimeQueryOptions().queryKey)).toBeDefined()
  } finally {
    spy.mockRestore()
  }
})
