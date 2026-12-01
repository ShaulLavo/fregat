import { createEnvironmentClient, type Client } from '@workspace/client-core/transport/client'
import { inProcessServerSocketConstructor } from '@workspace/client-core/test/in-process-server-socket'

import type { TestServer } from './server'
import { binaryBodyUnsupportedError } from './structured-errors'

type InjectedSettingsError = {
  readonly code: string
  readonly message: string
  readonly status: number
}

// Eden client that calls the real app directly — every request goes through
// `app.handle`, so there is no socket, no port, and nothing mocked.
export function createInProcessClient(server: TestServer): Client {
  return createClient(server, directInProcessFetcher(server))
}

export function createRestartableInProcessClient(server: TestServer) {
  let currentFetch = directInProcessFetcher(server)
  const fetcher = ((input, init) => currentFetch(input, init)) as typeof fetch
  return {
    client: createClient(server, fetcher),
    reconnect(nextServer: TestServer) {
      currentFetch = directInProcessFetcher(nextServer)
    },
  }
}

export function createObservedInProcessClient(
  server: TestServer,
  beforeRequest: (request: Request) => void | Promise<void>,
) {
  const directFetch = directInProcessFetcher(server)
  const fetcher = (async (input, init) => {
    const request = new Request(input, init)
    await beforeRequest(request)
    return directFetch(request)
  }) as typeof fetch
  return createClient(server, fetcher)
}

/**
 * Ends every open `/fs/events` response on demand, as a server restart or dropped link would, or
 * sends each one the error a failed native watch reports. `respond` answers a request in place of
 * the server, for statuses the real routes cannot produce on demand.
 */
export function createCuttableEventsClient(
  server: TestServer,
  respond: (request: Request) => Response | undefined = () => undefined,
) {
  const directFetch = directInProcessFetcher(server)
  const open = new Set<() => void>()
  const injectors = new Set<(chunk: Uint8Array) => void>()
  const fetcher = (async (input, init) => {
    const request = new Request(input, init)
    const injected = respond(request)
    if (injected) return injected
    const response = await directFetch(request)
    if (new URL(request.url).pathname !== '/fs/events' || !response.body) return response
    const reader = response.body.getReader()
    let end = () => {}
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const inject = (chunk: Uint8Array) => controller.enqueue(chunk)
        end = () => {
          open.delete(end)
          injectors.delete(inject)
          void reader.cancel()
          controller.close()
        }
        open.add(end)
        injectors.add(inject)
      },
      async pull(controller) {
        const { done, value } = await reader.read()
        if (!open.has(end)) return
        if (!done) return controller.enqueue(value)
        open.delete(end)
        controller.close()
      },
      cancel(reason) {
        open.delete(end)
        return reader.cancel(reason)
      },
    })
    return new Response(body, response)
  }) as typeof fetch
  return {
    client: createClient(server, fetcher),
    endEventStreams: () => {
      // Each end removes itself; deleting the current entry keeps a Set iteration valid.
      for (const end of open) end()
    },
    injectWatchError: () => {
      const data = JSON.stringify({ type: 'error', code: 'WATCH_FAILED', message: 'watch failed' })
      const chunk = new TextEncoder().encode(`event: error\ndata: ${data}\n\n`)
      for (const inject of injectors) inject(chunk)
    },
  }
}

export function createControlledInProcessClient(server: TestServer) {
  const controller = new SettingsStreamFetchController()
  const directFetch = directInProcessFetcher(server)
  const fetcher = (async (input, init) => {
    const request = withHttpHeaders(new Request(input, init), server.origin)
    controller.observe(request)
    const injected = await controller.injectedResponse(request)
    if (injected) return injected

    const response = await directFetch(request)
    if (new URL(request.url).pathname === '/settings') return controller.reshapeRead(response)
    if (new URL(request.url).pathname !== '/settings/events') return response

    return controller.wrap(response)
  }) as typeof fetch

  return { client: createClient(server, fetcher), controller }
}

class SettingsStreamFetchController {
  private readonly activeAttempts = new Map<number, () => void>()
  private attemptCount = 0
  private nextSettingsReadResponse: Response | null = null
  private failingSettingsReads: InjectedSettingsError | null = null
  private readsFromNewerServer = false
  private nextSettingsRawWriteResponse: Response | null = null
  private nextProviderSecretResponse: Response | null = null
  private nextSettingsWriteResponse: Promise<Response> | Response | null = null
  private readonly rawWriteObservations: Promise<void>[] = []
  private readonly rawWriteRequests: unknown[] = []
  private readCount = 0
  private readonly settingsWriteObservations: Promise<void>[] = []
  private settingsWriteRequestCount = 0
  private readonly settingsWriteRequestsSeen: unknown[] = []
  private readonly settingsWriteRequestWaiters: Array<{
    attempt: number
    resolve: () => void
  }> = []
  private streamRequestCount = 0
  private readonly streamRequestWaiters: Array<{ attempt: number; resolve: () => void }> = []
  private readonly waiters: Array<{ attempt: number; resolve: () => void }> = []

  get settingsStreamAttemptCount() {
    return this.attemptCount
  }

  get settingsReadCount() {
    return this.readCount
  }

  get settingsStreamRequestCount() {
    return this.streamRequestCount
  }

  get settingsWriteCount() {
    return this.settingsWriteRequestCount
  }

  observe(request: Request) {
    const path = new URL(request.url).pathname
    if (path === '/settings' && request.method === 'GET') this.readCount += 1
    if (path === '/settings/raw' && request.method === 'POST') this.observeRawWrite(request)
    if (path === '/settings/write' && request.method === 'POST') {
      this.observeSettingsWrite(request)
    }
    if (path !== '/settings/events' || request.method !== 'GET') return

    this.streamRequestCount += 1
    this.resolveStreamRequestWaiters()
  }

  waitForSettingsStreamRequest(attempt: number): Promise<void> {
    if (this.streamRequestCount >= attempt) return Promise.resolve()

    return new Promise((resolve) => this.streamRequestWaiters.push({ attempt, resolve }))
  }

  rejectNextSettingsWrite({ code, message, status }: InjectedSettingsError) {
    this.nextSettingsWriteResponse = settingsErrorResponse({ code, message, status })
  }

  deferNextSettingsWrite() {
    let resolve: (response: Response) => void = () => undefined
    this.nextSettingsWriteResponse = new Promise<Response>((settle) => {
      resolve = settle
    })

    return {
      reject: ({ code, message, status }: InjectedSettingsError) =>
        resolve(settingsErrorResponse({ code, message, status })),
    }
  }

  rejectNextSettingsRead({
    code,
    message,
    status,
  }: {
    readonly code: string
    readonly message: string
    readonly status: number
  }) {
    this.nextSettingsReadResponse = Response.json({ code, message }, { status })
  }

  /** Every read fails until called again with null, as an unreachable server's would. */
  failSettingsReads(error: InjectedSettingsError | null) {
    this.failingSettingsReads = error
  }

  /** Reads carry a diagnostic kind this build does not know, as a newer server's would. */
  answerSettingsReadsAsNewerServer(enabled = true) {
    this.readsFromNewerServer = enabled
  }

  async reshapeRead(response: Response): Promise<Response> {
    if (!this.readsFromNewerServer || !response.ok) return response
    const snapshot = (await response.json()) as { diagnostics: unknown[] }
    const diagnostic = { kind: 'from-a-newer-server', id: 'editor.fontSize', layer: 'user' }
    return Response.json(
      { ...snapshot, diagnostics: snapshot.diagnostics.concat([diagnostic]) },
      { status: response.status, headers: response.headers },
    )
  }

  rejectNextSettingsRawWrite({
    code,
    message,
    status,
  }: {
    readonly code: string
    readonly message: string
    readonly status: number
  }) {
    this.nextSettingsRawWriteResponse = Response.json({ code, message }, { status })
  }

  rejectNextProviderSecretWrite({
    code,
    message,
    status,
  }: {
    readonly code: string
    readonly message: string
    readonly status: number
  }) {
    this.nextProviderSecretResponse = Response.json({ code, message }, { status })
  }

  async settingsRawWriteRequests() {
    await Promise.all(this.rawWriteObservations)
    return Array.from(this.rawWriteRequests)
  }

  async settingsWriteRequests() {
    await Promise.all(this.settingsWriteObservations)
    return Array.from(this.settingsWriteRequestsSeen)
  }

  waitForSettingsWriteRequest(attempt: number): Promise<void> {
    if (this.settingsWriteRequestCount >= attempt) return Promise.resolve()

    return new Promise((resolve) => this.settingsWriteRequestWaiters.push({ attempt, resolve }))
  }

  injectedResponse(request: Request): Promise<Response> | Response | null {
    const path = new URL(request.url).pathname
    if (path === '/settings' && request.method === 'GET') {
      const response = this.nextSettingsReadResponse
      this.nextSettingsReadResponse = null
      if (response || !this.failingSettingsReads) return response
      const { code, message, status } = this.failingSettingsReads
      return Response.json({ code, message }, { status })
    }
    if (path === '/settings/raw' && request.method === 'POST') {
      const response = this.nextSettingsRawWriteResponse
      this.nextSettingsRawWriteResponse = null
      return response
    }
    if (path === '/settings/provider-secret' && request.method === 'POST') {
      const response = this.nextProviderSecretResponse
      this.nextProviderSecretResponse = null
      return response
    }
    if (path !== '/settings/write' || request.method !== 'POST') return null

    const response = this.nextSettingsWriteResponse
    this.nextSettingsWriteResponse = null
    return response
  }

  waitForSettingsStreamAttempt(attempt: number): Promise<void> {
    if (this.attemptCount >= attempt) return Promise.resolve()

    return new Promise((resolve) => this.waiters.push({ attempt, resolve }))
  }

  terminateSettingsStream(attempt = this.attemptCount): boolean {
    const terminate = this.activeAttempts.get(attempt)
    if (!terminate) return false

    terminate()
    return true
  }

  wrap(response: Response): Response {
    if (!response.body) return response

    const attempt = this.attemptCount + 1
    this.attemptCount = attempt
    this.resolveWaiters()
    const reader = response.body.getReader()
    let terminated = false
    let output: ReadableStreamDefaultController<Uint8Array> | null = null
    const finish = () => {
      this.activeAttempts.delete(attempt)
      if (terminated) return

      terminated = true
      output?.close()
    }
    const terminate = () => {
      if (terminated) return

      void reader.cancel('controlled settings stream termination')
      finish()
    }
    const body = new ReadableStream<Uint8Array>({
      cancel: (reason) => {
        this.activeAttempts.delete(attempt)
        terminated = true
        return reader.cancel(reason)
      },
      pull: async (controller) => {
        const chunk = await reader.read()
        if (terminated) return
        if (chunk.done) {
          finish()
          return
        }

        controller.enqueue(chunk.value)
      },
      start: (controller) => {
        output = controller
        this.activeAttempts.set(attempt, terminate)
      },
    })

    return new Response(body, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    })
  }

  private resolveWaiters() {
    for (const waiter of this.waiters.splice(0)) {
      if (waiter.attempt <= this.attemptCount) {
        waiter.resolve()
        continue
      }

      this.waiters.push(waiter)
    }
  }

  private resolveStreamRequestWaiters() {
    for (const waiter of this.streamRequestWaiters.splice(0)) {
      if (waiter.attempt <= this.streamRequestCount) {
        waiter.resolve()
        continue
      }

      this.streamRequestWaiters.push(waiter)
    }
  }

  private observeRawWrite(request: Request) {
    const observation = request
      .clone()
      .json()
      .then((body) => this.rawWriteRequests.push(body))
      .then(() => undefined)
    this.rawWriteObservations.push(observation)
  }

  private observeSettingsWrite(request: Request) {
    this.settingsWriteRequestCount += 1
    const requestIndex = this.settingsWriteRequestCount - 1
    this.resolveSettingsWriteRequestWaiters()
    const observation = request
      .clone()
      .json()
      .then((body) => {
        this.settingsWriteRequestsSeen[requestIndex] = body
      })
      .then(() => undefined)
    this.settingsWriteObservations.push(observation)
  }

  private resolveSettingsWriteRequestWaiters() {
    for (const waiter of this.settingsWriteRequestWaiters.splice(0)) {
      if (waiter.attempt <= this.settingsWriteRequestCount) {
        waiter.resolve()
        continue
      }

      this.settingsWriteRequestWaiters.push(waiter)
    }
  }
}

function settingsErrorResponse({ code, message, status }: InjectedSettingsError) {
  return Response.json({ error: { code, message } }, { status })
}

export function directInProcessFetcher(server: TestServer): typeof fetch {
  return (async (input, init) => {
    const response = await server.app.handle(
      withHttpHeaders(new Request(input, init), server.origin),
    )
    normalizeInProcessSseHeaders(response)
    await rejectStringifiedBinaryBody(response)
    return response
  }) as typeof fetch
}

async function rejectStringifiedBinaryBody(response: Response) {
  if (typeof window === 'undefined' || !('happyDOM' in window)) return
  const declaredLength = response.headers.get('content-length')
  if (declaredLength === null || Number(declaredLength) === 13 || !response.body) return

  // Happy DOM stringifies native Bun files before the fetcher receives them.
  // Inspect a clone's first chunk so ordinary bodies and live streams stay intact.
  const reader = response.clone().body?.getReader()
  if (!reader) return
  try {
    const { value, done } = await reader.read()
    if (done || value.byteLength !== 13) return
    const text = new TextDecoder().decode(value)
    if (text !== '[object File]' && text !== '[object Blob]') return
    if (!(await reader.read()).done) return
    throw binaryBodyUnsupportedError(response)
  } finally {
    // Tee cancellation can wait for the caller's original body to settle.
    void reader.cancel().catch(() => undefined)
  }
}

function normalizeInProcessSseHeaders(response: Response) {
  if (response.headers.get('transfer-encoding') !== 'chunked') return
  if (response.headers.get('cache-control') !== 'no-cache') return

  // Happy DOM rewrites app.handle() SSE responses to text/plain.
  response.headers.set('content-type', 'text/event-stream')
}

function createClient(server: TestServer, fetcher: typeof fetch) {
  return createEnvironmentClient({
    origin: server.origin,
    fetcher,
    headers: () => ({ origin: server.origin }),
  })
}

// Eden's `.lsp`/`.terminal` `.subscribe()` construct `WebSocket` directly — there is no
// `app.handle`-style bridge for a socket. A language server match (the settings editor's
// json-ls schema association, for one) or a terminal panel would otherwise reach a port
// no test run listens on. Bridge the global constructor to this server's real route
// hooks instead, for as long as the caller holds it open.
export function installInProcessSocketBridge(server: TestServer): () => void {
  const previous = globalThis.WebSocket
  const bridged = inProcessServerSocketConstructor({
    app: server.app,
    clientOrigin: server.origin,
  }) as unknown as typeof WebSocket
  // happy-dom's `WebSocket` is a non-writable window property; a plain assignment throws.
  setGlobalWebSocket(bridged)
  return () => setGlobalWebSocket(previous)
}

function setGlobalWebSocket(value: typeof WebSocket) {
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value })
}

// In-process requests need the browser's Origin and the HTTP listener's Host.
// happy-dom drops browser-forbidden headers when constructing a Request.
function withHttpHeaders(request: Request, origin: string) {
  if (request.headers.get('origin') === origin && request.headers.has('host')) return request

  // Keep Bun's native Headers: replacing them loses FormData's generated content type.
  request.headers.set('origin', origin)
  if (!request.headers.has('host')) request.headers.set('host', new URL(request.url).host)
  return request
}
