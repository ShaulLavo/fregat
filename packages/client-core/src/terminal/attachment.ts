import {
  encodeTerminalClientMessage,
  parseTerminalServerMessage,
  TERMINAL_INPUT_CHUNK_BYTES,
  type TerminalClientMessage,
  type TerminalServerMessage,
} from '@workspace/contracts'
import type { ServerSocket } from '../transport/socket'

export { encodeTerminalClientMessage }

type ReadyFrame = Extract<TerminalServerMessage, { type: 'ready' }>

export type TerminalAttachmentOutputMessage = {
  readonly type: 'output'
  readonly data: Uint8Array
  readonly sendReply: ((bytes: Uint8Array) => void) | null
}

export type TerminalAttachmentMessage =
  | Exclude<TerminalServerMessage, { type: 'error' | 'warning' | 'output' }>
  | TerminalAttachmentOutputMessage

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

export function attachTerminalSocket(
  socket: ServerSocket,
  { signal, onMessage, onReady, onWarning, onDisconnect }: AttachmentOptions,
) {
  socket.binaryType = 'arraybuffer'
  let handshake: Handshake = { kind: 'waiting' }
  let currentGeneration = 0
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

  function sendBoundReply(generation: number, bytes: Uint8Array) {
    if (handshake.kind === 'closed' || socket.readyState !== 1) return
    socket.send(encodeTerminalClientMessage({ type: 'reply', generation, data: bytes }))
  }

  function receive(event: MessageEvent) {
    if (handshake.kind === 'closed') return
    const message = parseTerminalServerMessage(event.data)
    if (!message) return fail('The server sent an invalid terminal frame.')
    if (message.type === 'error') return fail(message.message)
    if (message.type === 'warning') return onWarning?.(message.message)
    if (message.type === 'exit') close()
    if (message.type === 'ready') {
      currentGeneration = message.generation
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
    if (message.type === 'output') {
      const generation = currentGeneration
      const sendReply = message.replyEligible
        ? (bytes: Uint8Array) => sendBoundReply(generation, bytes)
        : null
      onMessage({ type: 'output', data: message.data, sendReply })
      return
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
      if (message.type === 'input' && message.data.byteLength > TERMINAL_INPUT_CHUNK_BYTES) {
        for (
          let offset = 0;
          offset < message.data.byteLength;
          offset += TERMINAL_INPUT_CHUNK_BYTES
        ) {
          const chunk = message.data.subarray(offset, offset + TERMINAL_INPUT_CHUNK_BYTES)
          socket.send(encodeTerminalClientMessage({ type: 'input', data: chunk }))
        }
        return true
      }
      socket.send(encodeTerminalClientMessage(message))
      return true
    },
    close,
  }
}
