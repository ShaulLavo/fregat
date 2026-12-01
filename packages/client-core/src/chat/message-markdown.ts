import type { OrchestrationMessage } from '@workspace/contracts'
import { extractTerminalContexts } from './terminal-context'

import { codexFileCitationsMarkdown } from './codex-file-citations'

export function messageMarkdown(message: Pick<OrchestrationMessage, 'role' | 'text'>) {
  if (message.role === 'assistant') return codexFileCitationsMarkdown(message.text)
  return extractTerminalContexts(message.text).text
}
