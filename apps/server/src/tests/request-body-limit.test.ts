import { EventEmitter } from 'node:events'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MAX_CHAT_FILE_ATTACHMENT_BYTES } from '@workspace/contracts'
import { isRecord } from '@workspace/utils/objects'
import { afterEach, expect, test } from 'vitest'

import { createFakePtyFactory } from '../../test/factories/terminal'
import { closeTestApps, createTestApp, createTestServer } from '../../test/server'
import { DEFAULT_MAX_TEXT_FILE_BYTES } from '../fs/io/limits'
import { encodeLspStdioMessage, LspStdioMessageReader } from '../lsp/stdio-rpc'
import {
  ATTACHMENT_UPLOAD_BODY_LIMIT,
  BATCH_EDIT_BODY_LIMIT,
  DEFAULT_HTTP_BODY_LIMIT,
  httpBodyLimitFor,
  jsonTextPayloadLimit,
  ORCHESTRATION_PAYLOAD_LIMIT,
  PAIRING_HTTP_BODY_LIMIT,
  serverMaxRequestBodySize,
  serverMaxWebSocketPayloadLength,
  TERMINAL_WS_PAYLOAD_LIMIT,
  THEME_BUNDLE_IMPORT_BODY_LIMIT,
  WALLPAPER_UPLOAD_BODY_LIMIT,
  webSocketPayloadLimitFor,
} from '../request-limits'
import { testSettingsOptions } from '../settings/testing'

const MAX_TEXT_FILE_BYTES = 64 * 1024
const LARGE_TEXT_FILE_BYTES = 3 * 1024 * 1024
const ORIGIN = 'http://localhost:5173'
const openListeners: Array<{ stop(closeActiveConnections?: boolean): void }> = []
const tempRoots: string[] = []

const NativeWebSocket = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): Bun.WebSocket
}

afterEach(async () => {
  for (const listener of openListeners.splice(0)) listener.stop(true)
  await closeTestApps()
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { force: true, recursive: true })))
})

async function makeTempRoot() {
  const dir = await mkdtemp(path.join(tmpdir(), 'platform-body-limit-'))
  tempRoots.push(dir)
  return dir
}

function listenApp(app: ReturnType<typeof createTestApp>) {
  app.listen({ hostname: '127.0.0.1', port: 0 })
  const server = app.server
  if (!server?.port) throw new Error('test server did not listen')
  openListeners.push(server)
  return server.port
}

function sendHeadersOnly(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest)
    })
    let response = ''
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(response || 'TIMEOUT')
    }, 1000)
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8')
      if (!response.includes('\r\n\r\n')) return
      clearTimeout(timer)
      socket.destroy()
      resolve(response)
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

test.each([
  ['a control character, six bytes as \\u0001', '\u0001'],
  ['a quote, two bytes', '"'],
  ['plain ASCII', 'a'],
  ['a four-byte UTF-8 character', '😀'],
])('a save of a max-size file of %s fits the body limit', (_name, unit) => {
  const unitBytes = Buffer.byteLength(unit, 'utf8')
  const content = unit.repeat(Math.floor(MAX_TEXT_FILE_BYTES / unitBytes))
  const body = JSON.stringify({ baseVersion: 'v'.repeat(64), content, path: 'a/b/file.txt' })

  expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(
    jsonTextPayloadLimit(MAX_TEXT_FILE_BYTES),
  )
  const didOpen = JSON.stringify({
    jsonrpc: '2.0',
    method: 'textDocument/didOpen',
    params: {
      textDocument: {
        uri: 'file:///workspace/file.txt',
        languageId: 'plaintext',
        version: 1,
        text: content,
      },
    },
  })
  expect(Buffer.byteLength(didOpen, 'utf8')).toBeLessThanOrEqual(
    jsonTextPayloadLimit(MAX_TEXT_FILE_BYTES),
  )
})

test('assigns small defaults and exact large ceilings per route including proxied routes', () => {
  expect(httpBodyLimitFor('POST', '/pairing/claim', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    PAIRING_HTTP_BODY_LIMIT,
  )
  expect(httpBodyLimitFor('POST', '/git/stage', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    DEFAULT_HTTP_BODY_LIMIT,
  )
  expect(httpBodyLimitFor('POST', '/fs/write', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    DEFAULT_MAX_TEXT_FILE_BYTES,
  )
  expect(httpBodyLimitFor('POST', '/fs/create-file', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    jsonTextPayloadLimit(DEFAULT_MAX_TEXT_FILE_BYTES),
  )
  expect(httpBodyLimitFor('POST', '/fs/batch-edit', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    BATCH_EDIT_BODY_LIMIT,
  )
  expect(
    httpBodyLimitFor('PUT', '/attachments/uploads/upload-123', DEFAULT_MAX_TEXT_FILE_BYTES),
  ).toBe(ATTACHMENT_UPLOAD_BODY_LIMIT)
  expect(httpBodyLimitFor('POST', '/themes/wallpapers', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    WALLPAPER_UPLOAD_BODY_LIMIT,
  )
  expect(httpBodyLimitFor('POST', '/themes/bundles/import', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    THEME_BUNDLE_IMPORT_BODY_LIMIT,
  )
  expect(httpBodyLimitFor('POST', '/orchestration/commands', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    ORCHESTRATION_PAYLOAD_LIMIT,
  )
  expect(
    httpBodyLimitFor('POST', '/machines/mac/proxy/pairing/claim', DEFAULT_MAX_TEXT_FILE_BYTES),
  ).toBe(PAIRING_HTTP_BODY_LIMIT)
  expect(
    httpBodyLimitFor('POST', '/machines/mac/proxy/fs/write', DEFAULT_MAX_TEXT_FILE_BYTES),
  ).toBe(DEFAULT_MAX_TEXT_FILE_BYTES)
  expect(webSocketPayloadLimitFor('/terminal', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    TERMINAL_WS_PAYLOAD_LIMIT,
  )
  expect(webSocketPayloadLimitFor('/orchestration/rpc', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    ORCHESTRATION_PAYLOAD_LIMIT,
  )
  expect(webSocketPayloadLimitFor('/lsp', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    jsonTextPayloadLimit(DEFAULT_MAX_TEXT_FILE_BYTES),
  )
  expect(webSocketPayloadLimitFor('/machines/mac/proxy/lsp', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    jsonTextPayloadLimit(DEFAULT_MAX_TEXT_FILE_BYTES),
  )
})

test('the server is built with the body limit its open limit implies', async () => {
  const root = await makeTempRoot()
  const app = createTestApp({
    maxTextFileBytes: MAX_TEXT_FILE_BYTES,
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  expect(app.config.serve?.maxRequestBodySize).toBe(serverMaxRequestBodySize(MAX_TEXT_FILE_BYTES))
  expect(app.config.websocket?.maxPayloadLength).toBe(
    serverMaxWebSocketPayloadLength(MAX_TEXT_FILE_BYTES),
  )
})

test('rejects oversized Content-Length on unauthenticated /pairing/claim with 413 without reading the body', async () => {
  const root = await makeTempRoot()
  const app = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  const port = listenApp(app)

  const response = await sendHeadersOnly(
    port,
    [
      'POST /pairing/claim HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      `Origin: ${ORIGIN}`,
      'Content-Type: application/json',
      'Content-Length: 50000000',
      '',
      '',
    ].join('\r\n'),
  )

  expect(response.startsWith('HTTP/1.1 413')).toBe(true)
})

test('rejects oversized Content-Length on an authenticated small route without reading the body', async () => {
  const root = await makeTempRoot()
  const app = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  const port = listenApp(app)

  const response = await sendHeadersOnly(
    port,
    [
      'POST /git/stage HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      `Origin: ${ORIGIN}`,
      'Content-Type: application/json',
      `Content-Length: ${DEFAULT_HTTP_BODY_LIMIT + 1024}`,
      '',
      '',
    ].join('\r\n'),
  )

  expect(response.startsWith('HTTP/1.1 413')).toBe(true)
})

test('rejects oversized chunked body on a small route before reading the full stream', async () => {
  const root = await makeTempRoot()
  const app = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  let chunksPulled = 0
  const chunk = new TextEncoder().encode('a'.repeat(64 * 1024))
  const totalChunks = 100
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (chunksPulled >= totalChunks) {
          controller.close()
          return
        }
        chunksPulled += 1
        controller.enqueue(chunk)
      },
    },
    { highWaterMark: 0 },
  )

  const response = await app.handle(
    new Request('http://local/pairing/claim', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body,
    }),
  )

  expect(response.status).toBe(413)
  expect(chunksPulled).toBeLessThan(totalChunks)
})

test('rejects unauthenticated requests to large routes before reading or parsing the body', async () => {
  const root = await makeTempRoot()
  const app = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  let chunksPulled = 0
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        chunksPulled += 1
        controller.enqueue(new TextEncoder().encode('{"path":"a.txt","content":"hello"}'))
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )

  const response = await app.handle(
    new Request('http://local/fs/create-file', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    }),
  )

  expect(response.status).toBe(401)
  expect(chunksPulled).toBe(0)
})

test('allows large payloads above the default cap on /fs/write, /fs/create-file, /fs/batch-edit, and /attachments/uploads/:id', async () => {
  const root = await makeTempRoot()
  const attachmentsDir = await makeTempRoot()
  const app = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    maxTextFileBytes: LARGE_TEXT_FILE_BYTES,
    orchestration: { attachmentsDir },
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  const largeText = 'a'.repeat(LARGE_TEXT_FILE_BYTES)

  const writeRes = await app.handle(
    new Request('http://local/fs/write?path=raw.txt', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' },
      body: largeText,
    }),
  )
  expect(writeRes.status).toBe(200)
  expect((await readFile(path.join(root, 'raw.txt'))).byteLength).toBe(LARGE_TEXT_FILE_BYTES)

  const oversizedWrite = await app.handle(
    new Request('http://local/fs/write?path=raw.txt', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/octet-stream',
        'content-length': String(LARGE_TEXT_FILE_BYTES + 1),
      },
      body: 'x',
    }),
  )
  expect(oversizedWrite.status).toBe(413)

  const createRes = await app.handle(
    new Request('http://local/fs/create-file', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'created.txt', content: largeText }),
    }),
  )
  expect(createRes.status).toBe(200)
  expect((await readFile(path.join(root, 'created.txt'))).byteLength).toBe(LARGE_TEXT_FILE_BYTES)

  const batchRes = await app.handle(
    new Request('http://local/fs/batch-edit', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        workspace: '',
        writeId: 'batch-1',
        operations: [
          {
            content: largeText,
            destination: { kind: 'missing' },
            ignoreIfExists: false,
            index: 0,
            kind: 'create',
            overwrite: false,
            path: 'batched.txt',
          },
        ],
      }),
    }),
  )
  expect(batchRes.status).toBe(200)
  expect((await readFile(path.join(root, 'batched.txt'))).byteLength).toBe(LARGE_TEXT_FILE_BYTES)

  const uploadBytes = new Uint8Array(DEFAULT_HTTP_BODY_LIMIT + 128 * 1024)
  uploadBytes.fill(0x41)
  const ticketRes = await app.handle(
    new Request('http://local/attachments/uploads', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'file',
        name: 'large.bin',
        mimeType: 'application/octet-stream',
        sizeBytes: uploadBytes.byteLength,
      }),
    }),
  )
  expect(ticketRes.status).toBe(200)
  const ticket = (await ticketRes.json()) as { uploadPath: string }

  const putRes = await app.handle(
    new Request(`http://local${ticket.uploadPath}`, {
      method: 'PUT',
      headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' },
      body: uploadBytes,
    }),
  )
  expect(putRes.status).toBe(200)

  const oversizedPut = await app.handle(
    new Request(`http://local${ticket.uploadPath}`, {
      method: 'PUT',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/octet-stream',
        'content-length': String(MAX_CHAT_FILE_ATTACHMENT_BYTES + 1),
      },
      body: 'x',
    }),
  )
  expect(oversizedPut.status).toBe(413)
})

test('closes /terminal websocket with 1009 when a frame exceeds its socket payload limit', async () => {
  const root = await makeTempRoot()
  const pty = createFakePtyFactory()
  const server = createTestServer({
    auth: { allowedOrigins: [ORIGIN] },
    settings: testSettingsOptions(root),
    terminal: { ptyFactory: pty.factory },
    watch: false,
    workspaceRoot: root,
  })
  await server.ready
  await server.services.orchestration.registerCheckout(root)
  const worktree = (await server.services.orchestration.readModelSnapshot()).worktrees
    .values()
    .next().value
  if (!worktree) throw new Error('expected registered worktree')

  const port = listenApp(server.app)
  const closed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
    const ws = new NativeWebSocket(
      `ws://127.0.0.1:${port}/terminal?worktreeId=${encodeURIComponent(worktree.id)}&terminalId=term-1&cols=80&rows=24`,
      { headers: { origin: ORIGIN } },
    )
    const timer = setTimeout(() => {
      ws.close()
      resolve({ code: -1, reason: 'TIMEOUT' })
    }, 2000)
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'input', data: 'x'.repeat(TERMINAL_WS_PAYLOAD_LIMIT + 1024) }))
    }
    ws.onclose = (event) => {
      clearTimeout(timer)
      resolve({ code: event.code, reason: event.reason })
    }
    ws.onerror = (event) => {
      clearTimeout(timer)
      reject(event)
    }
  })

  expect(closed.code).toBe(1009)
})

test('accepts a large textDocument/didOpen frame over the /lsp websocket', async () => {
  const root = await makeTempRoot()
  const filePath = path.join(root, 'large.ts')
  await writeFile(filePath, 'const x = 1;\n')

  const received = Promise.withResolvers<Record<string, unknown>>()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const reader = new LspStdioMessageReader((rawMessage) => {
    const message = JSON.parse(rawMessage) as Record<string, unknown>
    if (message.method === 'initialize' && message.id !== undefined) {
      stdout.write(
        encodeLspStdioMessage(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { capabilities: {} },
          }),
        ),
      )
      return
    }
    if (message.method === 'textDocument/didOpen') received.resolve(message)
  })
  stdin.on('data', (chunk: Buffer) => reader.push(chunk))

  const server = createTestServer({
    auth: { allowedOrigins: [ORIGIN] },
    lsp: {
      resolveServer: async ({ workspaceRoot }) => ({
        root: workspaceRoot,
        server: {
          id: 'fake-lsp',
          extensions: ['.ts'],
          root: async () => workspaceRoot,
          async spawn() {
            const events = new EventEmitter()
            const fake = Object.assign(events, {
              kill: () => {
                events.emit('exit', null, 'SIGTERM')
                return true
              },
              pid: 1234,
              stderr,
              stdin,
              stdout,
            }) as unknown as ChildProcessWithoutNullStreams
            return { process: fake }
          },
        },
      }),
    },
    maxTextFileBytes: LARGE_TEXT_FILE_BYTES,
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  const port = listenApp(server.app)

  const largeText = 'a'.repeat(TERMINAL_WS_PAYLOAD_LIMIT + 256 * 1024)
  const ws = new NativeWebSocket(
    `ws://127.0.0.1:${port}/lsp?path=large.ts&root=.&server=fake-lsp`,
    { headers: { origin: ORIGIN } },
  )
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = (event) => reject(event)
  })

  const initialized = new Promise<void>((resolve) => {
    ws.onmessage = (event: unknown) => {
      if (!isRecord(event)) return
      const parsed = JSON.parse(String(event.data)) as { id?: number }
      if (parsed.id === 1) resolve()
    }
  })
  ws.send(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { processId: null, rootUri: null, capabilities: {} },
    }),
  )
  await initialized

  ws.send(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: {
        textDocument: {
          uri: `file://${filePath}`,
          languageId: 'typescript',
          version: 1,
          text: largeText,
        },
      },
    }),
  )

  const forwarded = await received.promise
  const params = forwarded.params as { textDocument: { text: string } }
  expect(params.textDocument.text.length).toBe(largeText.length)
  ws.close()
})
