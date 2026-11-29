import type {
  TerminalAttachment,
  TerminalAttachOptions,
  TerminalStreamEvent,
} from '@shaulavo/workbench/core'
import { attachTerminalSocket } from '@workspace/client-core/terminal/attachment'
import type { TerminalServerMessage } from '@workspace/contracts'

import { acquireOnTerminalPage } from '@/features/terminal/state/page'
import { fetchTerminalCheckout } from '@/features/terminal/state/register-checkout'
import {
  registerTerminalSession,
  terminalSessionKey,
} from '@/features/terminal/state/session-registry'
import type { Client } from '@/lib/client'
import { queryClientFor } from '@/lib/environments/state/query-clients'
import { connectTerminalSocket } from '@/lib/server-sockets'
import { toClientError } from '@/lib/client-error-taxonomy'

type AttachmentInput = {
  readonly origin: string
  readonly client: Client
  readonly rootPath: string
  readonly sessionId: string
  readonly owner: AbortSignal
  readonly options: TerminalAttachOptions
  readonly onFailure: (message: string) => void
}

export async function attachFregatTerminal({
  origin,
  client,
  rootPath,
  sessionId,
  owner,
  options: { signal: view, initialSize, onEvent },
  onFailure,
}: AttachmentInput) {
  const lifetime = new AbortController()
  const signal = AbortSignal.any([view, owner, lifetime.signal])
  const inputEncoder = new TextEncoder()
  const queryClient = queryClientFor(origin)
  let stream: ReturnType<typeof attachTerminalSocket> | undefined
  let size = initialSize
  let pageSignal: AbortSignal | undefined
  let unregisterSession: (() => void) | undefined

  function detach() {
    pageSignal?.removeEventListener('abort', suspend)
    signal.removeEventListener('abort', detach)
    stream?.close()
    stream = undefined
    unregisterSession?.()
    lifetime.abort()
  }

  function disconnect() {
    onEvent({ type: 'disconnected', willReconnect: true })
  }

  function receive(message: TerminalServerMessage) {
    onEvent(toStreamEvent(message))
    if (message.type === 'exit') finish()
  }

  function finish() {
    detach()
    onEvent({ type: 'disconnected', willReconnect: false })
  }

  function fail(message: string) {
    finish()
    onFailure(message)
  }

  function suspend() {
    stream?.close()
    stream = undefined
    disconnect()
    void open(true).catch((error: unknown) => {
      if (signal.aborted) return
      fail(toClientError(error).message)
    })
  }

  function open(restoring: boolean) {
    return acquireOnTerminalPage(
      signal,
      () => fetchTerminalCheckout(queryClient, rootPath),
      (worktreeId, page) => {
        const socket = connectTerminalSocket(
          { worktreeId, terminalId: sessionId, ...size },
          client,
          signal,
        )
        stream = attachTerminalSocket(socket, { signal, onMessage: receive, onDisconnect })
        unregisterSession ??= registerTerminalSession(terminalSessionKey(rootPath, sessionId), {
          dispose: () => stream?.send({ type: 'dispose' }) ?? false,
        })
        pageSignal = page
        page.addEventListener('abort', suspend, { once: true })
        if (restoring) onEvent({ type: 'cleared' })
      },
    )
  }

  function onDisconnect(message: string | null) {
    if (message !== null) return fail(message)
    disconnect()
  }

  function tryWrite(data: string) {
    return stream?.send({ type: 'input', data: inputEncoder.encode(data) }) ?? false
  }

  signal.addEventListener('abort', detach, { once: true })
  try {
    await open(false)
  } catch (error) {
    detach()
    throw error
  }

  const attachment: TerminalAttachment = {
    write: tryWrite,
    writeBytes: (data) => stream?.send({ type: 'input', data }),
    resize(cols, rows) {
      size = { cols, rows }
      stream?.send({ type: 'resize', ...size })
    },
    markRendered: () => stream?.markRendered(),
    detach,
  }
  return { attachment, tryWrite }
}

function toStreamEvent(message: TerminalServerMessage): TerminalStreamEvent {
  if (message.type === 'ready') {
    return { type: 'ready', restoredHistory: message.restoredHistory }
  }
  if (message.type === 'warning') return { type: 'error', message: message.message }
  return message
}
