import type { ServerSocket } from '@workspace/client-core/transport/socket'
import type { TerminalOpenInput } from '@workspace/contracts'
import type { Client } from '@/lib/environments/client'

type EdenSocket = {
  ws: WebSocket
  send(data: unknown): unknown
}

type LanguageServerSocketOptions = {
  path: string
  rootPath: string
  serverId?: string | null
}

export function connectTerminalSocket(
  input: TerminalOpenInput,
  client: Client,
  signal: AbortSignal,
): ServerSocket {
  signal.throwIfAborted()
  const socket = client.terminal.subscribe({ query: input })
  socket.ws.binaryType = 'arraybuffer'
  return adaptEdenSocket(socket, signal)
}

export function connectLanguageServerSocket(
  { path, rootPath, serverId }: LanguageServerSocketOptions,
  client: Client,
  signal: AbortSignal,
): ServerSocket {
  signal.throwIfAborted()
  return adaptEdenSocket(
    client.lsp.subscribe({
      query: { path, root: rootPath, server: serverId ?? undefined },
    }),
    signal,
  )
}

class EdenLanguageServerWebSocket implements ServerSocket {
  readonly #socket: ServerSocket

  constructor(
    url: string | URL,
    _protocols: string | readonly string[] | undefined,
    client: Client,
    signal: AbortSignal,
    connectSocket: typeof connectLanguageServerSocket,
  ) {
    void _protocols
    this.#socket = connectSocket(languageServerSocketOptions(url), client, signal)
  }

  get readyState() {
    return this.#socket.readyState
  }

  send(message: string | Uint8Array) {
    this.#socket.send(message)
  }

  close(code?: number, reason?: string) {
    this.#socket.close(code, reason)
  }

  addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    handler: (event: WebSocketEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ) {
    this.#socket.addEventListener(type, handler, options)
  }

  removeEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    handler: (event: WebSocketEventMap[K]) => void,
    options?: boolean | EventListenerOptions,
  ) {
    this.#socket.removeEventListener(type, handler, options)
  }
}

export function languageServerWebSocketConstructor(
  client: Client,
  signal: AbortSignal,
  connectSocket = connectLanguageServerSocket,
) {
  return class extends EdenLanguageServerWebSocket {
    constructor(url: string | URL, protocols?: string | readonly string[]) {
      super(url, protocols, client, signal, connectSocket)
    }
  }
}

function adaptEdenSocket(socket: EdenSocket, signal: AbortSignal): ServerSocket {
  const close = () => socket.ws.close(1000, 'environment switched')
  signal.addEventListener('abort', close, { once: true })
  socket.ws.addEventListener('close', () => signal.removeEventListener('abort', close), {
    once: true,
  })
  return {
    get readyState() {
      return socket.ws.readyState
    },
    send: (message) => {
      if (typeof message === 'string') {
        socket.send(message)
        return
      }
      socket.ws.send(browserSocketBytes(message))
    },
    close: (code, reason) => {
      socket.ws.close(code, reason)
    },
    addEventListener: (type, handler, options) => {
      socket.ws.addEventListener(type, handler, options)
    },
    removeEventListener: (type, handler, options) => {
      socket.ws.removeEventListener(type, handler, options)
    },
  }
}

function browserSocketBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer)
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // Browser WebSockets cannot send a shared backing buffer.
  return Uint8Array.from(bytes)
}

function languageServerSocketOptions(url: string | URL) {
  const parsed = new URL(url.toString())

  return {
    path: parsed.searchParams.get('path') ?? '',
    rootPath: parsed.searchParams.get('root') ?? '',
    serverId: parsed.searchParams.get('server'),
  }
}
