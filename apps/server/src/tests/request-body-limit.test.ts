import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { closeTestApps, createTestApp } from '../../test/server'
import { requestBodyLimit } from '../app'
import { testSettingsOptions } from '../settings/testing'
import { createFakePtyFactory } from '../../test/factories/terminal'

const MAX_TEXT_FILE_BYTES = 64 * 1024
const ORIGIN = 'http://localhost:5173'
const openListeners: Array<{ stop(closeActiveConnections?: boolean): void }> = []
const tempRoots: string[] = []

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
    }, 500)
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

  expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(requestBodyLimit(MAX_TEXT_FILE_BYTES))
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
    requestBodyLimit(MAX_TEXT_FILE_BYTES),
  )
})

test('the server is built with the body limit its open limit implies', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-body-limit-'))
  try {
    const app = createTestApp({
      maxTextFileBytes: MAX_TEXT_FILE_BYTES,
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
    })
    expect(app.config.serve?.maxRequestBodySize).toBe(requestBodyLimit(MAX_TEXT_FILE_BYTES))
    expect(app.config.websocket?.maxPayloadLength).toBe(requestBodyLimit(MAX_TEXT_FILE_BYTES))
  } finally {
    await closeTestApps()
    await rm(root, { force: true, recursive: true })
  }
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

test('closes /terminal websocket with 1009 when a frame exceeds its socket payload limit', async () => {
  const root = await makeTempRoot()
  const pty = createFakePtyFactory()
  const app = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    settings: testSettingsOptions(root),
    terminal: { ptyFactory: pty.factory },
    watch: false,
    workspaceRoot: root,
  })
  const port = listenApp(app)
  const NativeWebSocket = WebSocket as typeof WebSocket & {
    new (url: string, options: Bun.WebSocketOptions): Bun.WebSocket
  }

  const closed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
    const ws = new NativeWebSocket(
      `ws://127.0.0.1:${port}/terminal?root=${encodeURIComponent(root)}&worktreeId=wt-1&terminalId=term-1`,
      { headers: { origin: ORIGIN } },
    )
    const timer = setTimeout(() => {
      ws.close()
      resolve({ code: -1, reason: 'TIMEOUT' })
    }, 1000)
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'input', data: 'x'.repeat(2 * 1024 * 1024) }))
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
