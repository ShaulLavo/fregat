import { finalize } from '@/utils/finalize'
import '@/terminal/state/renderable'
import { createHostClipboard, type EmbeddedTerminalRenderable } from '@opentui/core'
import { useRenderer } from '@opentui/react'
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { emptySubscription } from '@workspace/utils/subscriptions'
import { Ecma48SequenceTracker, type SessionId, type WorktreeId } from '@workspace/contracts'
import { usePaneFocus } from '@/commands/hooks/use-pane-focus'
import { useCommands } from '@/commands/hooks/use-commands'
import { commandShortcut } from '@/commands/utils/bindings'
import { useCommandHandlers } from '@/commands/hooks/use-command-handlers'
import type { SessionState, SettingsSession } from '@/connection/state/session'
import { LoadingState } from '@/components/loading-state'
import { useHostActions } from '@/host/hooks/use-host-actions'
import { createTuiError } from '@/host/utils/structured-errors'
import { useSettingValue } from '@/settings/hooks/use-setting-value'
import {
  openTerminalConnection,
  type TerminalConnection,
  type TerminalState,
} from '@/terminal/state/connection'
import type { Theme } from '@/theme/utils/theme'
import { AgentNavigationContext } from '@/navigation/providers/agent-context'
import type { TerminalContextSelection } from '@workspace/client-core/chat/terminal-context'
import { nonEmpty } from '@workspace/utils/strings'

const CLEAR_SCREEN = '\x1b[2J\x1b[3J\x1b[H'
const CANCEL_SEQUENCE = '\x18'

type ReplyTarget = ((bytes: Uint8Array) => void) | null

/** A renderable reports 0 before its first layout; use the default size until then. */
function measuredOr(size: number | undefined, fallback: number) {
  return size !== undefined && size > 0 ? size : fallback
}

function writeWithReplyTarget(
  terminal: EmbeddedTerminalRenderable | null,
  stack: ReplyTarget[],
  data: string | Uint8Array,
  target: ReplyTarget,
) {
  stack.push(target)
  try {
    terminal?.write(data)
  } finally {
    stack.pop()
  }
}

export function TerminalView({
  session,
  worktreeId,
  terminalId,
  agentSessionId,
  ready,
  theme,
  enabled,
  onClose,
  onAskAgent,
}: {
  readonly session: SettingsSession
  readonly worktreeId: WorktreeId
  readonly terminalId: string
  readonly agentSessionId?: SessionId
  readonly ready: Extract<SessionState, { kind: 'ready' }>
  readonly theme: Theme
  readonly enabled: boolean
  readonly onClose: () => void
  readonly onAskAgent?: (context: TerminalContextSelection) => void | Promise<void>
}) {
  const renderer = useRenderer()
  const commands = useCommands()
  const { focus } = commands
  const host = useHostActions()
  const agentNavigation = useContext(AgentNavigationContext)
  const terminal = useRef<EmbeddedTerminalRenderable | null>(null)
  const connection = useRef<TerminalConnection | null>(null)
  const attached = useRef(false)
  const selectedText = useRef('')
  const writeReplyStack = useRef<ReplyTarget[]>([])
  const hadReplay = useRef(false)
  const [live, setLive] = useState<TerminalConnection | null>(null)
  const state = useSyncExternalStore(
    live?.subscribe ?? emptySubscription,
    live?.getSnapshot ?? connecting,
  )
  const [attempt, setAttempt] = useState(0)
  const [advisory, setAdvisory] = useState<{
    connection: TerminalConnection | null
    message: string
  } | null>(null)
  const [clipboard] = useState(() => createHostClipboard())
  const scrollback = useSettingValue(ready.owner, 'terminal.integrated.scrollback')
  const id = `terminal-${terminalId}`
  const focused = usePaneFocus({ id, area: 'terminal', enabled, textEntry: true })
  useEffect(() => {
    if (enabled) focus.request({ kind: 'match', matches: (target) => target.widgetId === id })
  }, [focus, id, enabled])
  useEffect(() => {
    const replayTracker = new Ecma48SequenceTracker()
    const write = (data: string | Uint8Array, target: ReplyTarget) =>
      writeWithReplyTarget(terminal.current, writeReplyStack.current, data, target)
    selectedText.current = ''
    hadReplay.current = false
    write(CLEAR_SCREEN, null)
    const current: TerminalConnection = openTerminalConnection(
      session,
      {
        worktreeId,
        terminalId,
        agentSessionId,
        cols: measuredOr(terminal.current?.width, 80),
        rows: measuredOr(terminal.current?.height, 24),
      },
      {
        signal: session.signal,
        onReplay: (bytes) => {
          hadReplay.current = true
          replayTracker.write(bytes)
          write(bytes, null)
        },
        onOutput: (bytes, sendReply) => write(bytes, sendReply),
        onReplayComplete: () => {
          const incomplete = hadReplay.current && !replayTracker.isGround
          hadReplay.current = false
          replayTracker.reset(true)
          if (incomplete) write(CANCEL_SEQUENCE, null)
        },
        onReadyReset: () => {
          const incomplete = !replayTracker.isGround
          hadReplay.current = false
          replayTracker.reset(true)
          if (incomplete) write(CANCEL_SEQUENCE, null)
        },
        onClear: () => {
          const incomplete = !replayTracker.isGround
          hadReplay.current = false
          replayTracker.reset(true)
          write(incomplete ? `${CANCEL_SEQUENCE}${CLEAR_SCREEN}` : CLEAR_SCREEN, null)
        },
        onWarning: (message) => setAdvisory({ connection: current, message }),
        requestRender: () => renderer.requestRender(),
      },
    )
    connection.current = current
    setLive(current)
    renderer.on('frame', current.markRendered)
    return () => {
      renderer.off('frame', current.markRendered)
      current.close()
      connection.current = null
    }
  }, [session, renderer, worktreeId, terminalId, agentSessionId, scrollback, attempt])
  useEffect(
    () => () => {
      void clipboard.dispose()
    },
    [clipboard],
  )
  const inputReady = focused && ready.connection.kind === 'live'
  useLayoutEffect(() => {
    if (inputReady) terminal.current?.focus()
    if (!inputReady) terminal.current?.blur()
  }, [inputReady, scrollback])
  useCommandHandlers(
    {
      'terminal.askAgent': {
        disabledReason: () => {
          if (!onAskAgent && !agentNavigation)
            return 'Agent navigation is unavailable in this terminal host.'
          return (nonEmpty(terminal.current?.getSelectedText()) ?? selectedText.current).trim()
            ? null
            : 'Select terminal text to attach to a prompt.'
        },
        run: async () => {
          const text = nonEmpty(terminal.current?.getSelectedText()) ?? selectedText.current
          if (!text?.trim()) return
          const context = {
            source: `${terminalId} (selected excerpt)`,
            lineStart: 1,
            lineEnd: text.split('\n').length,
            text,
          }
          if (onAskAgent) {
            await onAskAgent(context)
            return
          }
          agentNavigation?.queuePrompt({ worktreeId, context })
        },
      },
      'terminal.reconnect': {
        disabledReason: () =>
          state.kind === 'failed' ? null : 'The terminal is already connected or has exited.',
        run: () => setAttempt((current) => current + 1),
      },
      'terminal.close': {
        run: () => {
          connection.current?.close(true)
          onClose()
        },
      },
      'terminal.clear': {
        run: () => {
          terminal.current?.write(CLEAR_SCREEN)
        },
      },
      'terminal.copy': {
        run: () => {
          const text = terminal.current?.getSelectedText()
          if (text) renderer.copyToClipboardOSC52(text)
        },
      },
      'terminal.paste': {
        run: async () => {
          const result = await clipboard.read({
            preferredTypes: ['text/plain'],
            signal: session.signal,
          })
          if (result.status === 'empty' || result.status === 'cancelled') return
          if (result.status !== 'read')
            throw createTuiError(
              'Clipboard text could not be read.',
              'Paste using your host terminal shortcut.',
            )
          const bytes = terminal.current?.encodePaste(result.representation.bytes)
          if (bytes) connection.current?.send(bytes)
        },
      },
      'terminal.attach': {
        disabledReason: () =>
          host.attachTerminal ? null : 'Raw attach requires an interactive host terminal.',
        run: async () => {
          const attach = host.attachTerminal
          if (!attach || attached.current) return
          attached.current = true
          return await finalize(
            async () => {
              await attach.call(host, {
                signal: session.signal,
                open: (output) =>
                  openTerminalConnection(
                    session,
                    { worktreeId, terminalId, agentSessionId, claimReply: true },
                    {
                      ...output,
                      onWarning: (message) => setAdvisory({ connection: live, message }),
                    },
                  ),
              })
            },
            () => {
              attached.current = false
              if (terminal.current)
                connection.current?.resize(terminal.current.width, terminal.current.height)
              terminal.current?.invalidate()
            },
          )
        },
      },
    },
    enabled,
  )
  const warning = advisory?.connection === live ? advisory.message : null
  const status =
    state.kind === 'ready'
      ? (warning ??
        `${commandShortcut(commands.bindings, 'terminal.attach')} attach · Ctrl+] d detaches · ${state.cwd}`)
      : 'Terminal'
  return (
    <box flexDirection='column' flexGrow={1} minHeight={0} minWidth={0}>
      {state.kind === 'connecting' && (
        <box position='absolute' left={0} top={0} zIndex={1}>
          <LoadingState theme={theme} label='Connecting terminal…' />
        </box>
      )}
      {state.kind === 'failed' && (
        <text fg={theme.destructive}>{`${state.message} F1 → Reconnect terminal.`}</text>
      )}
      {state.kind === 'exited' && (
        <text fg={theme.mutedForeground}>
          {agentSessionId
            ? `Agent exited (${state.exitCode ?? 'unknown'}). ${commandShortcut(commands.bindings, 'terminal.close')} returns to chat.`
            : `Shell exited (${state.exitCode ?? 'unknown'}). ${commandShortcut(commands.bindings, 'terminal.new')} opens a new session.`}
        </text>
      )}
      <embeddedTerminal
        key={scrollback}
        id={id}
        ref={terminal}
        width='100%'
        height='100%'
        flexGrow={1}
        minHeight={1}
        minWidth={2}
        maxScrollback={scrollback}
        onMouseUp={() => {
          selectedText.current = terminal.current?.getSelectedText() ?? ''
        }}
        onData={(bytes, source) => {
          if (source === 'response') {
            const stack = writeReplyStack.current
            if (stack.length > 0) {
              stack[stack.length - 1]?.(bytes)
              return
            }
            if (!attached.current && inputReady) connection.current?.send(bytes)
            return
          }
          if (attached.current || !inputReady) return
          selectedText.current = ''
          connection.current?.send(bytes)
        }}
        onTerminalResize={(cols, rows) => {
          if (!attached.current) connection.current?.resize(cols, rows)
        }}
      />
      <text
        height={1}
        flexShrink={0}
        fg={warning && state.kind === 'ready' ? theme.warning : theme.mutedForeground}
      >
        {status}
      </text>
    </box>
  )
}

const CONNECTING: TerminalState = { kind: 'connecting' }

function connecting() {
  return CONNECTING
}
