import {
  ChatWorkspaceRootContext,
  type ChatWorkspaceRoot,
} from '@/features/chat/providers/workspace-root-context'
import { MarkdownSessionContext } from '@workspace/markdown/providers/session-context'
import { createMarkdownSession } from '@workspace/markdown/utils/session'
import type { ReactNode } from 'react'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { AssistantMarkdown } from '@/features/chat/components/markdown/assistant-markdown'
import type { Client } from '@/lib/environments/client'
import type { ApplicationRuntime } from '@/state/application-runtime'
import { renderWithProviders } from '../render'
import type { TestServer } from '../server'
import { createAddressTestRuntime } from './address-runtime'
import { TestEditorStateProvider } from './editor-state-provider'

export async function createMarkdownWorkspace(client: Client, server: TestServer) {
  await mkdir(path.join(server.root, 'repo/src/deep'), { recursive: true })
  await Promise.all([
    writeFile(path.join(server.root, 'repo/src/foo.ts'), 'export const foo = 1\n'),
    writeFile(path.join(server.root, 'repo/src/deep/mod.ts'), 'export const mod = 2\n'),
  ])
  const runtime = await createAddressTestRuntime(client)
  await runtime.application.openEnvironmentWorkspaceRoot(runtime.environmentId, 'repo')
  return runtime
}

export function renderMarkdown(
  text: string,
  {
    application,
    streaming = false,
    workspaceRoot = null,
  }: {
    readonly application?: ApplicationRuntime
    readonly streaming?: boolean
    readonly workspaceRoot?: ChatWorkspaceRoot | null
  } = {},
) {
  return renderChatWorkspaceContent(<AssistantMarkdown streaming={streaming} text={text} />, {
    application,
    workspaceRoot,
  })
}

export function renderChatWorkspaceContent(
  content: ReactNode,
  {
    application,
    workspaceRoot = null,
  }: {
    readonly application?: ApplicationRuntime
    readonly workspaceRoot?: ChatWorkspaceRoot | null
  } = {},
) {
  const view = renderWithProviders(chatWorkspaceContent(content, workspaceRoot), { application })
  return {
    ...view,
    rerenderContent: (next: ReactNode) => view.rerender(chatWorkspaceContent(next, workspaceRoot)),
  }
}

function chatWorkspaceContent(content: ReactNode, workspaceRoot: ChatWorkspaceRoot | null) {
  return (
    <TestEditorStateProvider>
      <ChatWorkspaceRootContext value={workspaceRoot}>
        <MarkdownSessionContext value={createMarkdownSession}>{content}</MarkdownSessionContext>
      </ChatWorkspaceRootContext>
    </TestEditorStateProvider>
  )
}
