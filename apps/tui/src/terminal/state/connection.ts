import {
  normalizeTerminalCols,
  normalizeTerminalRows,
  type TerminalOpenInput,
} from '@workspace/contracts'
import {
  attachTerminalSocket,
  type TerminalAttachmentMessage,
} from '@workspace/client-core/terminal/attachment'
import type { SettingsSession } from '@/connection/state/session'

export type TerminalState =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'ready'; readonly cwd: string; readonly shell: string }
  | { readonly kind: 'exited'; readonly exitCode: number | null }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'closed' }

export type TerminalConnection = ReturnType<typeof openTerminalConnection>

export function openTerminalConnection(
  session: Pick<SettingsSession, 'origin' | 'createServiceSocket' | 'record'>,
  input: TerminalOpenInput,
  {
    signal,
    onOutput,
    onReplay,
    onReplayComplete,
    onReadyReset,
    onClear,
    onWarning,
    requestRender,
  }: {
    readonly signal: AbortSignal
    readonly onOutput: (data: Uint8Array, sendReply: ((bytes: Uint8Array) => void) | null) => void
    readonly onReplay?: (data: Uint8Array) => void
    readonly onReplayComplete?: () => void
    readonly onReadyReset?: () => void
    readonly onClear?: () => void
    readonly onWarning?: (message: string) => void
    readonly requestRender: () => void
  },
) {
  signal.throwIfAborted()
  let dimensions = terminalSize(input.cols, input.rows)
  const url = new URL('/terminal', session.origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('worktreeId', input.worktreeId)
  url.searchParams.set('terminalId', input.terminalId)
  if (input.agentSessionId) url.searchParams.set('agentSessionId', input.agentSessionId)
  if (input.claimReply) url.searchParams.set('claimReply', '1')
  url.searchParams.set('cols', String(dimensions.cols))
  url.searchParams.set('rows', String(dimensions.rows))
  const listeners = new Set<() => void>()
  let state: TerminalState = { kind: 'connecting' }
  const started = performance.now()
  let inputBytes = 0
  let outputBytes = 0
  let resizeCount = 0
  let recorded = false
  const attachment = attachTerminalSocket(session.createServiceSocket(url.href), {
    signal,
    onMessage,
    onWarning,
    onReady: ({ cwd, shell }) => {
      publish({ kind: 'ready', cwd, shell })
      resize(dimensions.cols, dimensions.rows)
    },
    onDisconnect: (message) => {
      publish({
        kind: 'failed',
        message: message ?? 'Terminal disconnected. Reopen it to reconnect.',
      })
      record()
    },
  })

  function publish(next: TerminalState) {
    state = next
    for (const listener of listeners) listener()
  }
  function send(data: Uint8Array) {
    if (attachment.send({ type: 'input', data })) inputBytes += data.byteLength
  }
  function resize(cols: number, rows: number) {
    dimensions = terminalSize(cols, rows)
    if (state.kind === 'ready' && attachment.send({ type: 'resize', ...dimensions }))
      resizeCount += 1
  }
  function onMessage(message: TerminalAttachmentMessage) {
    if (message.type === 'replay') {
      outputBytes += message.data.byteLength
      if (onReplay) onReplay(message.data)
      else onOutput(message.data, null)
      return
    }
    if (message.type === 'output') {
      outputBytes += message.data.byteLength
      onOutput(message.data, message.sendReply)
      return
    }
    if (message.type === 'cleared') onClear?.()
    if (message.type === 'ready') {
      onReadyReset?.()
      if (state.kind !== 'connecting') publish({ kind: 'connecting' })
    }
    if (message.type === 'replay-complete') {
      onReplayComplete?.()
      requestRender()
    }
    if (message.type === 'exit') publish({ kind: 'exited', exitCode: message.exitCode })
  }
  function record() {
    if (recorded) return
    recorded = true
    session.record({
      area: 'terminal',
      operation: 'connection',
      terminalId: input.terminalId,
      worktreeId: input.worktreeId,
      outcome: state.kind,
      message: state.kind === 'failed' ? state.message : undefined,
      durationMs: performance.now() - started,
      inputBytes,
      outputBytes,
      resizeCount,
    })
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    markRendered: attachment.markRendered,
    send,
    resize,
    close(dispose = false) {
      if (state.kind === 'closed') return
      if (dispose) attachment.send({ type: 'dispose' })
      attachment.close()
      record()
      publish({ kind: 'closed' })
      listeners.clear()
    },
  }
}

function terminalSize(cols?: number, rows?: number) {
  return {
    cols: normalizeTerminalCols(cols) ?? 80,
    rows: normalizeTerminalRows(rows) ?? 24,
  }
}
