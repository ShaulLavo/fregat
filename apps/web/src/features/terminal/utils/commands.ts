import type { Terminal } from 'ghostty-webgpu'

import type { TerminalContextSelection } from '@workspace/client-core/chat/terminal-context'

import { captureTerminalSelection } from './capture'
import { readClipboardText } from './clipboard'
import type { TerminalRendererBackend } from '@/features/terminal/utils/renderer-backend'

/**
 * Read once when the menu opens. Holding the terminal here rather than reading
 * a ref during render keeps the menu bound to the instance that was actually
 * right-clicked, even if the panel rebuilds its terminal while the menu is up.
 */
export type TerminalMenuTarget = {
  /** The same selection typed for the agent, line numbers and all. */
  readonly clearHistory: () => void
  readonly restart: () => void
  readonly contextSelection: TerminalContextSelection | null
  readonly hasScrollback: boolean
  readonly rendererBackend: TerminalRendererBackend
  readonly selection: string
  readonly terminal: Terminal
}

export function readTerminalMenuTarget(
  terminal: Terminal,
  sessionId: string,
  hasScrollback: boolean,
  actions: Pick<TerminalMenuTarget, 'clearHistory' | 'restart'>,
): TerminalMenuTarget {
  return {
    ...actions,
    contextSelection: captureTerminalSelection(terminal, sessionId),
    hasScrollback,
    rendererBackend: terminal.diagnostics.rendererBackend,
    selection: terminal.getSelection() ?? '',
    terminal,
  }
}

/**
 * `readText` must be reached synchronously from the click so the browser still
 * sees a user gesture, which is why the read is not hoisted into the caller.
 * `Terminal.paste` wraps the text in bracketed-paste markers when the program
 * on the other end asked for them, so multi-line pastes stay inert.
 */
export async function pasteFromClipboard(terminal: Terminal) {
  const text = await readClipboardText()
  if (!text) return

  terminal.paste(text)
}
