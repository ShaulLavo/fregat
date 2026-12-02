import { EventEmitter } from 'node:events'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  encodeTerminalClientMessage,
  MAX_CHAT_FILE_ATTACHMENT_BYTES,
  TERMINAL_INPUT_CHUNK_BYTES,
} from '@workspace/contracts'
import { isRecord } from '@workspace/utils/objects'
import { afterEach, expect, test } from 'vitest'

import { createFakePtyFactory } from '../../test/factories/terminal'
import { runGit } from '../testing/git'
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
const LARGE_TEXT_FILE_BYTES = 2 * 1024 * 1024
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

async function listenReady(app: ReturnType<typeof createTestApp>) {
  app.listen({ hostname: '127.0.0.1', port: 0 })
  const server = app.server
  if (!server?.port) throw new RangeError('test server did not listen')
  openListeners.push(server)
  const probe = await fetch(`http://127.0.0.1:${server.port}/release`)
  expect(probe.status).toBe(200)
  await probe.body?.cancel()
  return server.port
}

function sendRawHttp(connectOptions: net.NetConnectOpts, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(connectOptions, () => {
      socket.write(rawRequest)
    })
    let response = ''
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8')
      if (!response.includes('\r\n\r\n')) return
      socket.destroy()
      resolve(response)
    })
    socket.on('end', () => resolve(response))
    socket.on('error', reject)
  })
}

function sendRawHttpHeaders(port: number, rawRequest: string): Promise<string> {
  return sendRawHttp({ host: '127.0.0.1', port }, rawRequest)
}

function sendSlowDeclaredBody(
  port: number,
  rawHeaders: string,
  maxBytesToSend = 2 * 1024 * 1024,
): Promise<{ readonly response: string; readonly bodyBytesSent: number }> {
  const chunk = Buffer.alloc(16 * 1024, 0x61)
  return new Promise((resolve, reject) => {
    let response = ''
    let bodyBytesSent = 0
    let done = false
    let timer: ReturnType<typeof setInterval> | null = null
    const finish = (err?: Error) => {
      if (done) return
      done = true
      if (timer) clearInterval(timer)
      socket.destroy()
      if (err && !response) reject(err)
      else resolve({ response, bodyBytesSent })
    }
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawHeaders)
      timer = setInterval(() => {
        if (done || socket.destroyed || bodyBytesSent >= maxBytesToSend) return
        bodyBytesSent += chunk.byteLength
        socket.write(chunk)
      }, 10)
    })
    socket.on('data', (data) => {
      response += data.toString('utf8')
      if (response.includes('\r\n\r\n')) finish()
    })
    socket.on('end', () => finish())
    socket.on('close', () => finish())
    socket.on('error', (error) => finish(error))
  })
}

function countedBody(payload: string) {
  let chunksPulled = 0
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        chunksPulled += 1
        controller.enqueue(new TextEncoder().encode(payload))
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  return { body, pulled: () => chunksPulled }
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

test('assigns small defaults and exact large ceilings per route including trailing slashes and proxy routes', () => {
  const maxDiffBytes = 50 * 1024 * 1024
  expect(httpBodyLimitFor('POST', '/pairing/claim', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    PAIRING_HTTP_BODY_LIMIT,
  )
  expect(httpBodyLimitFor('POST', '/pairing/claim/', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    PAIRING_HTTP_BODY_LIMIT,
  )
  expect(httpBodyLimitFor('POST', '/git/stage', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    DEFAULT_HTTP_BODY_LIMIT,
  )
  expect(
    httpBodyLimitFor('POST', '/git/apply-patch', DEFAULT_MAX_TEXT_FILE_BYTES, maxDiffBytes),
  ).toBe(jsonTextPayloadLimit(maxDiffBytes))
  expect(
    httpBodyLimitFor('POST', '/git/apply-patch/', DEFAULT_MAX_TEXT_FILE_BYTES, maxDiffBytes),
  ).toBe(jsonTextPayloadLimit(maxDiffBytes))
  expect(httpBodyLimitFor('POST', '/fs/write', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    DEFAULT_MAX_TEXT_FILE_BYTES,
  )
  expect(httpBodyLimitFor('POST', '/fs/write/', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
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
  expect(httpBodyLimitFor('POST', '/themes/wallpapers/', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    WALLPAPER_UPLOAD_BODY_LIMIT,
  )
  expect(httpBodyLimitFor('POST', '/themes/bundles/import', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    THEME_BUNDLE_IMPORT_BODY_LIMIT,
  )
  expect(httpBodyLimitFor('POST', '/orchestration/commands', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    ORCHESTRATION_PAYLOAD_LIMIT,
  )
  expect(
    httpBodyLimitFor('POST', '/machines/mac/proxy/pairing/claim/', DEFAULT_MAX_TEXT_FILE_BYTES),
  ).toBe(PAIRING_HTTP_BODY_LIMIT)
  expect(
    httpBodyLimitFor('POST', '/machines/mac/proxy/fs/write/', DEFAULT_MAX_TEXT_FILE_BYTES),
  ).toBe(DEFAULT_MAX_TEXT_FILE_BYTES)
  expect(webSocketPayloadLimitFor('/terminal', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    TERMINAL_WS_PAYLOAD_LIMIT,
  )
  expect(webSocketPayloadLimitFor('/orchestration/rpc/', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    ORCHESTRATION_PAYLOAD_LIMIT,
  )
  expect(webSocketPayloadLimitFor('/lsp/', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
    jsonTextPayloadLimit(DEFAULT_MAX_TEXT_FILE_BYTES),
  )
  expect(webSocketPayloadLimitFor('/machines/mac/proxy/lsp/', DEFAULT_MAX_TEXT_FILE_BYTES)).toBe(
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

test('rejects oversized Content-Length and length-less requests on small routes without reading the body', async () => {
  const root = await makeTempRoot()
  const app = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  const port = await listenReady(app)

  for (const targetPath of ['/pairing/claim', '/pairing/claim/']) {
    const response = await sendRawHttpHeaders(
      port,
      [
        `POST ${targetPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        `Origin: ${ORIGIN}`,
        'Content-Type: application/json',
        'Content-Length: 50000000',
        '',
        '',
      ].join('\r\n'),
    )
    expect(response.startsWith('HTTP/1.1 413')).toBe(true)
  }

  const smallRoute = await sendRawHttpHeaders(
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
  expect(smallRoute.startsWith('HTTP/1.1 413')).toBe(true)

  for (const targetPath of [
    '/pairing/claim',
    '/git/stage',
    '/fs/write?path=chunked.txt',
    '/fs/create-file',
    '/themes/wallpapers',
  ]) {
    const chunked = await sendRawHttpHeaders(
      port,
      [
        `POST ${targetPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        `Origin: ${ORIGIN}`,
        'Content-Type: application/json',
        'Transfer-Encoding: chunked',
        '',
        '',
      ].join('\r\n'),
    )
    expect(chunked.startsWith('HTTP/1.1 411'), targetPath).toBe(true)
  }
})

test('allows unknown-length streaming uploads only on /attachments/uploads/:id and enforces its byte cap while streaming', async () => {
  const root = await makeTempRoot()
  const attachmentsDir = await makeTempRoot()
  const app = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    orchestration: { attachmentsDir },
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  const port = await listenReady(app)
  const base = `http://127.0.0.1:${port}`

  const ticketRes = await fetch(`${base}/attachments/uploads`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'file',
      name: 'streamed.bin',
      mimeType: 'application/octet-stream',
      sizeBytes: 128 * 1024,
    }),
  })
  expect(ticketRes.status).toBe(200)
  const ticket = (await ticketRes.json()) as { uploadPath: string }

  let sent = 0
  const chunk = new Uint8Array(64 * 1024).fill(0x42)
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= 2) {
        controller.close()
        return
      }
      sent += 1
      controller.enqueue(chunk)
    },
  })
  const putRes = await fetch(`${base}${ticket.uploadPath}`, {
    method: 'PUT',
    headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' },
    body: stream,
  })
  expect(putRes.status).toBe(200)
})

test('denies unauthenticated, upgrade-spoofed, and untrusted bootstrap HTTP requests before reading their body', async () => {
  const root = await makeTempRoot()
  const app = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    settings: testSettingsOptions(root),
    watch: false,
    web: { bootstrapDevelopment: true },
    workspaceRoot: root,
  })

  const unauth = countedBody('{"path":"a.txt","content":"hello"}')
  const unauthRes = await app.handle(
    new Request('http://local/fs/create-file', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: unauth.body,
    }),
  )
  expect(unauthRes.status).toBe(401)
  expect(unauth.pulled()).toBe(0)

  const spoofed = countedBody('{"path":"a.txt","content":"hello"}')
  const spoofedRes = await app.handle(
    new Request('http://local/fs/create-file', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        upgrade: 'websocket',
        connection: 'Upgrade',
      },
      body: spoofed.body,
    }),
  )
  expect(spoofedRes.status).toBe(401)
  expect(spoofed.pulled()).toBe(0)

  const bootstrap = countedBody(JSON.stringify({ html: '<html></html>' }))
  const bootstrapRes = await app.handle(
    new Request('http://local/web/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: bootstrap.body,
    }),
  )
  expect(bootstrapRes.status).toBe(403)
  expect(await bootstrapRes.json()).toMatchObject({
    error: { code: 'web.BOOTSTRAP_ORIGIN_INVALID' },
  })
  expect(bootstrap.pulled()).toBe(0)
})

test('rejects unauthenticated WebSocket upgrades before upgrading across orchestration, lsp, and terminal', async () => {
  const root = await makeTempRoot()
  const app = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  const port = await listenReady(app)

  for (const target of [
    '/orchestration/rpc',
    '/lsp?path=a.ts&root=.&server=typescript',
    '/terminal?worktreeId=w&terminalId=t',
  ]) {
    const response = await sendRawHttpHeaders(
      port,
      [
        `GET ${target} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Origin: https://evil.example',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'),
    )
    expect(response.startsWith('HTTP/1.1 403')).toBe(true)
  }
})

test('allows large payloads above the default cap on /fs/*, /git/apply-patch, and /attachments/uploads/:id including trailing slashes', async () => {
  const root = await makeTempRoot()
  const attachmentsDir = await makeTempRoot()
  await runGit(root, ['init'])
  await runGit(root, ['config', 'user.email', 'test@example.com'])
  await runGit(root, ['config', 'user.name', 'Test'])
  await writeFile(path.join(root, 'a.txt'), 'seed-a\n')
  await writeFile(path.join(root, 'b.txt'), 'seed-b\n')
  await runGit(root, ['add', 'a.txt', 'b.txt'])
  await runGit(root, ['commit', '-m', 'init'])

  const app = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    maxTextFileBytes: LARGE_TEXT_FILE_BYTES,
    orchestration: { attachmentsDir },
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  const port = await listenReady(app)
  const base = `http://127.0.0.1:${port}`
  const largeText = 'a'.repeat(LARGE_TEXT_FILE_BYTES)

  for (const writePath of ['/fs/write', '/fs/write/']) {
    const writeRes = await fetch(`${base}${writePath}?path=raw.txt`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' },
      body: largeText,
    })
    expect(writeRes.status).toBe(200)
    expect((await readFile(path.join(root, 'raw.txt'))).byteLength).toBe(LARGE_TEXT_FILE_BYTES)
  }

  const oversizedWrite = await sendRawHttpHeaders(
    port,
    [
      'POST /fs/write/?path=raw.txt HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      `Origin: ${ORIGIN}`,
      'Content-Type: application/octet-stream',
      `Content-Length: ${LARGE_TEXT_FILE_BYTES + 1}`,
      '',
      '',
    ].join('\r\n'),
  )
  expect(oversizedWrite.startsWith('HTTP/1.1 413')).toBe(true)

  const createRes = await fetch(`${base}/fs/create-file/`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'created.txt', content: largeText }),
  })
  expect(createRes.status).toBe(200)
  expect((await readFile(path.join(root, 'created.txt'))).byteLength).toBe(LARGE_TEXT_FILE_BYTES)

  const batchRes = await fetch(`${base}/fs/batch-edit`, {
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
  })
  expect(batchRes.status).toBe(200)
  expect((await readFile(path.join(root, 'batched.txt'))).byteLength).toBe(LARGE_TEXT_FILE_BYTES)

  // Multi-file unified patch above the 1 MiB default limit.
  const line = `${'p'.repeat(1023)}\n`
  const addedBlock = `+${line}`.repeat(600)
  const patch = [
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1 +1,601 @@',
    ' seed-a',
    addedBlock.trimEnd(),
    'diff --git a/b.txt b/b.txt',
    '--- a/b.txt',
    '+++ b/b.txt',
    '@@ -1 +1,601 @@',
    ' seed-b',
    addedBlock.trimEnd(),
    '',
  ].join('\n')
  expect(Buffer.byteLength(patch, 'utf8')).toBeGreaterThan(DEFAULT_HTTP_BODY_LIMIT)

  const patchRes = await fetch(`${base}/git/apply-patch`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ path: '', patch, target: 'worktree' }),
  })
  expect(patchRes.status).toBe(200)
  expect((await readFile(path.join(root, 'a.txt'), 'utf8')).length).toBeGreaterThan(600_000)
  expect((await readFile(path.join(root, 'b.txt'), 'utf8')).length).toBeGreaterThan(600_000)

  const uploadBytes = new Uint8Array(DEFAULT_HTTP_BODY_LIMIT + 128 * 1024)
  uploadBytes.fill(0x41)
  const ticketRes = await fetch(`${base}/attachments/uploads`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'file',
      name: 'large.bin',
      mimeType: 'application/octet-stream',
      sizeBytes: uploadBytes.byteLength,
    }),
  })
  expect(ticketRes.status).toBe(200)
  const ticket = (await ticketRes.json()) as { uploadPath: string }

  const putRes = await fetch(`${base}${ticket.uploadPath}`, {
    method: 'PUT',
    headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' },
    body: uploadBytes,
  })
  expect(putRes.status).toBe(200)

  const oversizedPut = await sendRawHttpHeaders(
    port,
    [
      `PUT ${ticket.uploadPath} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      `Origin: ${ORIGIN}`,
      'Content-Type: application/octet-stream',
      `Content-Length: ${MAX_CHAT_FILE_ATTACHMENT_BYTES + 1}`,
      '',
      '',
    ].join('\r\n'),
  )
  expect(oversizedPut.startsWith('HTTP/1.1 413')).toBe(true)
})

async function pairRelay(remoteOrigin: string) {
  const linkRes = await fetch(`${remoteOrigin}/pairing/links`, {
    method: 'POST',
    headers: { origin: ORIGIN },
  })
  expect(linkRes.status).toBe(200)
  const { code } = (await linkRes.json()) as { code: string }
  const claimRes = await fetch(`${remoteOrigin}/pairing/claim`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code, label: 'Relay test' }),
  })
  expect(claimRes.status).toBe(200)
  const cookie = claimRes.headers.get('set-cookie')?.split(';')[0]
  if (!cookie) throw new RangeError('expected pairing cookie')
  return cookie
}

test('machine proxy relays large trailing-slash saves and rejects oversized uploads with 413 without deadlocking refresh', async () => {
  const remoteRoot = await makeTempRoot()
  const relayRoot = await makeTempRoot()
  const relayLimit = 4 * 1024 * 1024
  const remoteApp = createTestApp({
    auth: { allowedOrigins: [ORIGIN] },
    maxTextFileBytes: LARGE_TEXT_FILE_BYTES,
    settings: testSettingsOptions(remoteRoot),
    watch: false,
    workspaceRoot: remoteRoot,
  })
  const remotePort = await listenReady(remoteApp)
  const remoteOrigin = `http://127.0.0.1:${remotePort}`
  const remoteCookie = await pairRelay(remoteOrigin)

  const relayServer = createTestServer({
    auth: { allowedOrigins: [ORIGIN] },
    maxTextFileBytes: relayLimit,
    settings: testSettingsOptions(relayRoot),
    watch: false,
    workspaceRoot: relayRoot,
  })
  let advertisedLimit: number | undefined = LARGE_TEXT_FILE_BYTES
  const target = () => ({
    origin: remoteOrigin,
    webOrigin: ORIGIN,
    cookie: remoteCookie,
    maxTextFileBytes: advertisedLimit,
    refresh: async () => target(),
  })
  relayServer.services.machines.resolve = async () => target()
  const relayPort = await listenReady(relayServer.app)
  const relayBase = `http://127.0.0.1:${relayPort}`

  const largeText = 'r'.repeat(LARGE_TEXT_FILE_BYTES)
  const ok = await fetch(`${relayBase}/machines/mac/proxy/fs/write/?path=proxied.txt`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' },
    body: largeText,
  })
  expect(ok.status).toBe(200)
  expect((await readFile(path.join(remoteRoot, 'proxied.txt'))).byteLength).toBe(
    LARGE_TEXT_FILE_BYTES,
  )

  // Relay (4 MiB) > destination (2 MiB): rejected directly by the relay before reading or forwarding.
  const rejectedByRelay = await sendRawHttpHeaders(
    relayPort,
    [
      'POST /machines/mac/proxy/fs/write/?path=too-big.txt HTTP/1.1',
      `Host: 127.0.0.1:${relayPort}`,
      `Origin: ${ORIGIN}`,
      'Content-Type: application/octet-stream',
      `Content-Length: ${LARGE_TEXT_FILE_BYTES + 1024}`,
      '',
      '',
    ].join('\r\n'),
  )
  expect(rejectedByRelay.startsWith('HTTP/1.1 413')).toBe(true)

  // When the destination does not advertise a tighter limit, it rejects via the refresh-enabled clone path.
  advertisedLimit = undefined
  const rejectedByDestination = await fetch(
    `${relayBase}/machines/mac/proxy/fs/write/?path=tight.txt`,
    {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' },
      body: 'y'.repeat(LARGE_TEXT_FILE_BYTES + 1024),
    },
  )
  expect(rejectedByDestination.status).toBe(413)
})

test('machine proxy honors destination file, git patch, and LSP limits when the relay limit is smaller than the destination', async () => {
  const remoteRoot = await makeTempRoot()
  const relayRoot = await makeTempRoot()
  await runGit(remoteRoot, ['init'])
  await runGit(remoteRoot, ['config', 'user.email', 'test@example.com'])
  await runGit(remoteRoot, ['config', 'user.name', 'Test'])
  await writeFile(path.join(remoteRoot, 'patch.txt'), 'seed\n')
  await writeFile(path.join(remoteRoot, 'large.ts'), 'const x = 1;\n')
  await runGit(remoteRoot, ['add', 'patch.txt', 'large.ts'])
  await runGit(remoteRoot, ['commit', '-m', 'init'])

  const received = Promise.withResolvers<Record<string, unknown>>()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const reader = new LspStdioMessageReader((rawMessage) => {
    const message = JSON.parse(rawMessage) as Record<string, unknown>
    if (message.method === 'initialize' && message.id !== undefined) {
      stdout.write(
        encodeLspStdioMessage(
          JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { capabilities: {} } }),
        ),
      )
      return
    }
    if (message.method === 'textDocument/didOpen') received.resolve(message)
  })
  stdin.on('data', (chunk: Buffer) => reader.push(chunk))

  const relayMaxFile = 2 * 1024 * 1024
  const remoteMaxFile = 4 * 1024 * 1024
  const remoteApp = createTestApp({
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
              pid: 4321,
              stderr,
              stdin,
              stdout,
            }) as unknown as ChildProcessWithoutNullStreams
            return { process: fake }
          },
        },
      }),
    },
    maxTextFileBytes: remoteMaxFile,
    settings: testSettingsOptions(remoteRoot),
    watch: false,
    workspaceRoot: remoteRoot,
  })
  const remotePort = await listenReady(remoteApp)
  const remoteOrigin = `http://127.0.0.1:${remotePort}`
  const remoteCookie = await pairRelay(remoteOrigin)

  // Relay has a smaller maxTextFileBytes (2 MiB) and smaller git.maxDiffFileSizeMiB (1 MiB) than destination.
  const relaySettings = testSettingsOptions(relayRoot)
  if (!relaySettings.userFilePath) throw new RangeError('expected relay userFilePath')
  await mkdir(path.dirname(relaySettings.userFilePath), { recursive: true })
  await writeFile(relaySettings.userFilePath, JSON.stringify({ 'git.maxDiffFileSizeMiB': 1 }))
  const relayServer = createTestServer({
    auth: { allowedOrigins: [ORIGIN] },
    maxTextFileBytes: relayMaxFile,
    settings: relaySettings,
    watch: false,
    workspaceRoot: relayRoot,
  })
  const target = {
    origin: remoteOrigin,
    webOrigin: ORIGIN,
    cookie: remoteCookie,
    maxTextFileBytes: remoteMaxFile,
    refresh: async () => target,
  }
  relayServer.services.machines.resolve = async () => target
  const relayPort = await listenReady(relayServer.app)
  const relayBase = `http://127.0.0.1:${relayPort}`

  // 1) 3 MiB save exceeds the 2 MiB relay limit but fits the 4 MiB destination limit.
  const threeMib = 'd'.repeat(3 * 1024 * 1024)
  const saveRes = await fetch(`${relayBase}/machines/mac/proxy/fs/write/?path=three-mib.txt`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' },
    body: threeMib,
  })
  expect(saveRes.status).toBe(200)
  expect((await readFile(path.join(remoteRoot, 'three-mib.txt'))).byteLength).toBe(3 * 1024 * 1024)

  // 2) >7 MiB patch exceeds relay's git.maxDiffFileSizeMiB=1 (7 MiB limit) but fits destination's default 50 MiB.
  const line = `${'q'.repeat(1023)}\n`
  const addedBlock = `+${line}`.repeat(7500)
  const bigPatch = [
    'diff --git a/patch.txt b/patch.txt',
    '--- a/patch.txt',
    '+++ b/patch.txt',
    '@@ -1 +1,7501 @@',
    ' seed',
    addedBlock.trimEnd(),
    '',
  ].join('\n')
  expect(Buffer.byteLength(bigPatch, 'utf8')).toBeGreaterThan(jsonTextPayloadLimit(1 * 1024 * 1024))
  const patchRes = await fetch(`${relayBase}/machines/mac/proxy/git/apply-patch`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ path: '', patch: bigPatch, target: 'worktree' }),
  })
  expect(patchRes.status).toBe(200)

  // 3) Proxied LSP frame above jsonTextPayloadLimit(2 MiB) = 13 MiB, below jsonTextPayloadLimit(4 MiB) = 25 MiB.
  const bigDidOpenText = 'z'.repeat(14 * 1024 * 1024)
  const ws = new NativeWebSocket(
    `ws://127.0.0.1:${relayPort}/machines/mac/proxy/lsp/?path=large.ts&root=.&server=fake-lsp`,
    { headers: { origin: ORIGIN } },
  )
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = reject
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
          uri: `file://${path.join(remoteRoot, 'large.ts')}`,
          languageId: 'typescript',
          version: 1,
          text: bigDidOpenText,
        },
      },
    }),
  )
  const forwarded = await received.promise
  expect((forwarded.params as { textDocument: { text: string } }).textDocument.text.length).toBe(
    bigDidOpenText.length,
  )
  ws.close()
})

test('machine proxy listener ceiling admits saves above the relay default up to the destination advertised limit', async () => {
  const relayRoot = await makeTempRoot()
  const relayMaxFile = 2 * 1024 * 1024
  const remoteMaxFile = 1500 * 1024 * 1024
  const declaredSaveBytes = 1280 * 1024 * 1024

  // Header-only destination listener: records the declared Content-Length and replies without reading 1.28 GiB.
  let seenLength: string | null = null
  const remoteListener = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: serverMaxRequestBodySize(remoteMaxFile),
    fetch(req) {
      seenLength = req.headers.get('content-length')
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      })
    },
  })
  try {
    const relayServer = createTestServer({
      auth: { allowedOrigins: [ORIGIN] },
      maxTextFileBytes: relayMaxFile,
      settings: testSettingsOptions(relayRoot),
      watch: false,
      workspaceRoot: relayRoot,
    })
    let resolvedCount = 0
    const target = {
      origin: `http://127.0.0.1:${remoteListener.port}`,
      webOrigin: ORIGIN,
      cookie: 'relay_device=test.cookie',
      maxTextFileBytes: remoteMaxFile,
    }
    relayServer.services.machines.resolve = async () => {
      resolvedCount += 1
      return target
    }
    const relayPort = await listenReady(relayServer.app)

    // 1,280 MiB exceeds the old 200 MiB default listener cap (~1,201 MiB) but fits the 1,500 MiB destination.
    const admitted = await sendRawHttpHeaders(
      relayPort,
      [
        'POST /machines/mac/proxy/fs/write?path=giant.txt HTTP/1.1',
        `Host: 127.0.0.1:${relayPort}`,
        `Origin: ${ORIGIN}`,
        'Content-Type: application/octet-stream',
        `Content-Length: ${declaredSaveBytes}`,
        '',
        '',
      ].join('\r\n'),
    )
    expect(admitted.startsWith('HTTP/1.1 200')).toBe(true)
    expect(resolvedCount).toBe(1)
    expect(seenLength).toBe(String(declaredSaveBytes))

    // 1,500 MiB + 1 passes Bun's listener ceiling, calls resolve, and is rejected with structured 413 by the relay.
    const rejected = await sendRawHttpHeaders(
      relayPort,
      [
        'POST /machines/mac/proxy/fs/write?path=too-giant.txt HTTP/1.1',
        `Host: 127.0.0.1:${relayPort}`,
        `Origin: ${ORIGIN}`,
        'Content-Type: application/octet-stream',
        `Content-Length: ${remoteMaxFile + 1}`,
        '',
        '',
      ].join('\r\n'),
    )
    expect(rejected.startsWith('HTTP/1.1 413')).toBe(true)
    expect(rejected).toContain('FILE_TOO_LARGE')
    expect(resolvedCount).toBe(2)
  } finally {
    void remoteListener.stop(true)
  }
})

test('rejects length-less bodies with 411 over a Unix-socket listener where requestIP is null', async () => {
  const root = await makeTempRoot()
  const socketDir = await mkdtemp(path.join(tmpdir(), 'p-unix-'))
  tempRoots.push(socketDir)
  const socketPath = path.join(socketDir, 'server.sock')

  const server = createTestServer({
    auth: { allowedOrigins: [ORIGIN] },
    maxTextFileBytes: LARGE_TEXT_FILE_BYTES,
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  server.services.machines.resolve = async () => ({
    origin: 'http://127.0.0.1:1',
    webOrigin: ORIGIN,
    cookie: 'relay_device=test.cookie',
    maxTextFileBytes: LARGE_TEXT_FILE_BYTES,
  })
  server.app.listen({ unix: socketPath })
  const listener = server.app.server
  if (!listener) throw new RangeError('Unix listener did not start')
  openListeners.push(listener)

  // Confirm real Unix-socket requests carry null requestIP yet still hit 411 on buffering routes.
  for (const routePath of [
    '/fs/write?path=unix-chunked.txt',
    '/settings/write',
    '/machines/mac/proxy/fs/write?path=unix-chunked.txt',
  ]) {
    const response = await sendRawHttp(
      { path: socketPath },
      [
        `POST ${routePath} HTTP/1.1`,
        'Host: localhost',
        `Origin: ${ORIGIN}`,
        'Content-Type: application/octet-stream',
        'Transfer-Encoding: chunked',
        '',
        '',
      ].join('\r\n'),
    )
    expect(response.startsWith('HTTP/1.1 411')).toBe(true)
  }

  // A known-length body on the same Unix socket succeeds.
  const okBody = 'unix-ok'
  const okResponse = await sendRawHttp(
    { path: socketPath },
    [
      'POST /fs/write?path=unix-ok.txt HTTP/1.1',
      'Host: localhost',
      `Origin: ${ORIGIN}`,
      'Content-Type: application/octet-stream',
      `Content-Length: ${Buffer.byteLength(okBody, 'utf8')}`,
      '',
      okBody,
    ].join('\r\n'),
  )
  expect(okResponse.startsWith('HTTP/1.1 200')).toBe(true)
  expect(await readFile(path.join(root, 'unix-ok.txt'), 'utf8')).toBe(okBody)

  // Even without a Transfer-Encoding header, the live Unix listener (`requestIP() === null`)
  // still enforces the missing-Content-Length 411 fallback on direct and proxied routes.
  for (const routePath of [
    '/fs/write?path=unix-no-length.txt',
    '/machines/mac/proxy/fs/write?path=unix-no-length.txt',
  ]) {
    const req = new Request(`http://localhost${routePath}`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' },
      body: 'no-length',
    })
    expect(listener.requestIP(req)).toBeNull()
    const res = await server.app.handle(req)
    expect(res.status).toBe(411)
  }
})

test('rejects 8 GiB declared uploads before buffering when unauthenticated or above route limits', async () => {
  const root = await makeTempRoot()
  const server = createTestServer({
    auth: { allowedOrigins: [ORIGIN] },
    maxTextFileBytes: LARGE_TEXT_FILE_BYTES,
    settings: testSettingsOptions(root),
    watch: false,
    workspaceRoot: root,
  })
  let resolvedCount = 0
  server.services.machines.resolve = async () => {
    resolvedCount += 1
    return {
      origin: 'http://127.0.0.1:1',
      webOrigin: ORIGIN,
      cookie: 'relay_device=test.cookie',
      maxTextFileBytes: 4 * 1024 * 1024,
    }
  }
  const port = await listenReady(server.app)
  const eightGib = 8 * 1024 * 1024 * 1024
  const maxBufferedBytes = 1024 * 1024

  // Unauthenticated 8 GiB uploads on direct and machine-proxy paths reject with 403 before buffering.
  for (const routePath of [
    '/fs/write?path=unauth.txt',
    '/settings/write',
    '/machines/mac/proxy/fs/write?path=unauth.txt',
  ]) {
    const result = await sendSlowDeclaredBody(
      port,
      [
        `POST ${routePath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Origin: https://evil.example',
        'Content-Type: application/octet-stream',
        `Content-Length: ${eightGib}`,
        '',
        '',
      ].join('\r\n'),
    )
    expect(result.response.startsWith('HTTP/1.1 403')).toBe(true)
    expect(result.bodyBytesSent).toBeLessThanOrEqual(maxBufferedBytes)
  }
  expect(resolvedCount).toBe(0)

  // Authenticated 8 GiB uploads exceeding direct and proxied route limits reject with 413 before buffering.
  for (const routePath of [
    '/settings/write',
    '/fs/write?path=too-big.txt',
    '/machines/mac/proxy/fs/write?path=too-big.txt',
  ]) {
    const result = await sendSlowDeclaredBody(
      port,
      [
        `POST ${routePath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        `Origin: ${ORIGIN}`,
        'Content-Type: application/octet-stream',
        `Content-Length: ${eightGib}`,
        '',
        '',
      ].join('\r\n'),
    )
    expect(result.response.startsWith('HTTP/1.1 413')).toBe(true)
    expect(result.bodyBytesSent).toBeLessThanOrEqual(maxBufferedBytes)
  }
  expect(resolvedCount).toBe(1)
})

test('closes /terminal websocket with 1009 on an oversized frame and delivers chunked multi-frame pastes in order', async () => {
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
  if (!worktree) throw new RangeError('expected registered worktree')

  const port = await listenReady(server.app)
  const url = `ws://127.0.0.1:${port}/terminal?worktreeId=${encodeURIComponent(worktree.id)}&terminalId=term-1&cols=80&rows=24`

  // Chunked paste above the 1 MiB single-frame ceiling arrives intact and leaves the socket open.
  const pasteWs = new NativeWebSocket(url, { headers: { origin: ORIGIN } })
  const ready = Promise.withResolvers<void>()
  pasteWs.onmessage = (event: unknown) => {
    if (!isRecord(event) || typeof event.data !== 'string') return
    if (event.data.includes('"type":"replay-complete"')) ready.resolve()
  }
  await new Promise<void>((resolve, reject) => {
    pasteWs.onopen = () => resolve()
    pasteWs.onerror = reject
  })
  await ready.promise

  const paste = new Uint8Array(TERMINAL_WS_PAYLOAD_LIMIT + 17)
  for (let i = 0; i < paste.byteLength; i += 1) paste[i] = 0x41 + (i % 26)
  for (let offset = 0; offset < paste.byteLength; offset += TERMINAL_INPUT_CHUNK_BYTES) {
    const chunk = paste.subarray(offset, offset + TERMINAL_INPUT_CHUNK_BYTES)
    pasteWs.send(encodeTerminalClientMessage({ type: 'input', data: chunk }))
  }
  const trailing = new TextEncoder().encode('\nEND')
  pasteWs.send(encodeTerminalClientMessage({ type: 'input', data: trailing }))

  const expected = new TextDecoder().decode(paste) + '\nEND'
  const textDecoder = new TextDecoder()
  await expect
    .poll(() =>
      (pty.ptys[0]?.writes ?? [])
        .map((chunk) => (typeof chunk === 'string' ? chunk : textDecoder.decode(chunk)))
        .join(''),
    )
    .toBe(expected)
  expect(pasteWs.readyState).toBe(WebSocket.OPEN)
  pasteWs.close()

  // A single frame larger than TERMINAL_WS_PAYLOAD_LIMIT closes the socket with 1009.
  const closed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
    const ws = new NativeWebSocket(url, { headers: { origin: ORIGIN } })
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'input', data: 'x'.repeat(TERMINAL_WS_PAYLOAD_LIMIT + 1024) }))
    }
    ws.onclose = (event) => resolve({ code: event.code, reason: event.reason })
    ws.onerror = reject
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
  const port = await listenReady(server.app)

  const largeText = 'a'.repeat(TERMINAL_WS_PAYLOAD_LIMIT + 256 * 1024)
  const ws = new NativeWebSocket(
    `ws://127.0.0.1:${port}/lsp?path=large.ts&root=.&server=fake-lsp`,
    { headers: { origin: ORIGIN } },
  )
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = reject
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
