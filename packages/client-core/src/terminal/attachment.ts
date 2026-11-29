import {
  parseTerminalServerMessage,
  type TerminalClientMessage,
  type TerminalServerMessage,
} from '@workspace/contracts'
import type { ServerSocket } from '../transport/socket'

type ReadyFrame = Extract<TerminalServerMessage, { type: 'ready' }>
export type TerminalAttachmentMessage = Exclude<
  TerminalServerMessage,
  { type: 'error' | 'warning' }
>

type Handshake =
  | { readonly kind: 'waiting' }
  | { readonly kind: 'replaying' | 'awaiting-render'; readonly frame: ReadyFrame }
  | { readonly kind: 'ready' }
  | { readonly kind: 'closed' }

type AttachmentOptions = {
  readonly signal: AbortSignal
  readonly onMessage: (message: TerminalAttachmentMessage) => void
  readonly onReady?: (frame: ReadyFrame) => void
  readonly onWarning?: (message: string) => void
  readonly onDisconnect: (failure: string | null) => void
}

export function encodeTerminalClientMessage(message: TerminalClientMessage) {
  return message.type === 'input' ? message.data : JSON.stringify(message)
}

export function attachTerminalSocket(
  socket: ServerSocket,
  { signal, onMessage, onReady, onWarning, onDisconnect }: AttachmentOptions,
) {
  socket.binaryType = 'arraybuffer'
  let handshake: Handshake = { kind: 'waiting' }
  let timeout = startDeadline()

  function startDeadline() {
    const deadline = setTimeout(() => fail('The terminal did not become ready.'), 10_000)
    deadline.unref?.()
    return deadline
  }

  function close() {
    if (handshake.kind === 'closed') return
    handshake = { kind: 'closed' }
    clearTimeout(timeout)
    socket.removeEventListener('message', receive)
    socket.removeEventListener('error', error)
    socket.removeEventListener('close', disconnected)
    signal.removeEventListener('abort', close)
    if (socket.readyState !== 2 && socket.readyState !== 3) socket.close()
  }

  function fail(message: string | null) {
    if (handshake.kind === 'closed') return
    close()
    onDisconnect(message)
  }

  function error() {
    fail('The terminal connection failed.')
  }

  function disconnected() {
    if (handshake.kind !== 'ready') return fail('The terminal connection closed during startup.')
    fail(null)
  }

  function receive(event: MessageEvent) {
    if (handshake.kind === 'closed') return
    const message = parseTerminalServerMessage(event.data)
    if (!message) return fail('The server sent an invalid terminal frame.')
    if (message.type === 'error') return fail(message.message)
    if (message.type === 'warning') return onWarning?.(message.message)
    if (message.type === 'exit') close()
    if (message.type === 'ready') {
      if (handshake.kind === 'ready' || handshake.kind === 'awaiting-render')
        timeout = startDeadline()
      handshake = { kind: 'replaying', frame: message }
    }
    if (message.type === 'replay-complete') {
      if (handshake.kind !== 'replaying') return
      handshake = { kind: 'awaiting-render', frame: handshake.frame }
      // A parked view can finish replay before the renderer has a drawable surface.
      clearTimeout(timeout)
    }
    onMessage(message)
  }

  socket.addEventListener('message', receive)
  socket.addEventListener('error', error)
  socket.addEventListener('close', disconnected)
  signal.addEventListener('abort', close, { once: true })
  if (signal.aborted) close()

  return {
    markRendered() {
      if (handshake.kind !== 'awaiting-render') return
      const { frame } = handshake
      handshake = { kind: 'ready' }
      onReady?.(frame)
    },
    send(message: TerminalClientMessage) {
      if (handshake.kind === 'closed' || socket.readyState !== 1) return false
      if (message.type === 'input' && handshake.kind !== 'ready') return false
      socket.send(encodeTerminalClientMessage(message))
      return true
    },
    close,
  }
}
