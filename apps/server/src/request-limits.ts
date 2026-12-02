import {
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_ATTACHMENT_DATA_URL_LENGTH,
  MAX_CHAT_FILE_ATTACHMENT_BYTES,
  MAX_TURN_MESSAGE_CHARS,
  THEME_ARCHIVE_LIMIT,
} from '@workspace/contracts'
import { isRecord } from '@workspace/utils/objects'

import { MAX_BATCH_TEXT_BYTES } from './fs/batch-edit'
import { FsError } from './fs/errors'
import { serverErrors } from './observability/structured-errors'
import { MAX_WALLPAPER_BYTES } from './themes/wallpapers/decode'

const KIB = 1024
const MIB = 1024 * 1024
const MACHINE_PROXY_PATTERN = /^\/machines\/[^/]+\/proxy(\/.*)?$/u
const ATTACHMENT_UPLOAD_PATTERN = /^\/attachments\/uploads\/[^/]+$/u
const DANGEROUS_FORM_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const WS_CLOSE_MESSAGE_TOO_BIG = 1009
const WS_CLOSE_MESSAGE_TOO_BIG_REASON = 'Message too big'
const TEXT_DECODER = new TextDecoder()

export const DEFAULT_HTTP_BODY_LIMIT = 2 * MIB
export const PAIRING_HTTP_BODY_LIMIT = 16 * KIB
export const TERMINAL_WS_PAYLOAD_LIMIT = 1 * MIB
export const WALLPAPER_UPLOAD_BODY_LIMIT = MAX_WALLPAPER_BYTES + MIB
export const THEME_BUNDLE_IMPORT_BODY_LIMIT = THEME_ARCHIVE_LIMIT + 4 * MIB
export const ATTACHMENT_UPLOAD_BODY_LIMIT = MAX_CHAT_FILE_ATTACHMENT_BYTES
export const BATCH_EDIT_BODY_LIMIT = jsonTextPayloadLimit(MAX_BATCH_TEXT_BYTES)
export const ORCHESTRATION_PAYLOAD_LIMIT =
  MAX_CHAT_ATTACHMENTS * MAX_CHAT_ATTACHMENT_DATA_URL_LENGTH + MAX_TURN_MESSAGE_CHARS * 6 + MIB

/**
 * JSON-escaped text files (such as control characters encoded as `\u0001`) expand up to 6 bytes
 * per input byte, plus envelope metadata.
 */
export function jsonTextPayloadLimit(maxTextFileBytes: number) {
  return maxTextFileBytes * 6 + MIB
}

export function serverMaxRequestBodySize(maxTextFileBytes: number) {
  return Math.max(
    jsonTextPayloadLimit(maxTextFileBytes),
    BATCH_EDIT_BODY_LIMIT,
    ORCHESTRATION_PAYLOAD_LIMIT,
  )
}

export function serverMaxWebSocketPayloadLength(maxTextFileBytes: number) {
  return Math.max(jsonTextPayloadLimit(maxTextFileBytes), ORCHESTRATION_PAYLOAD_LIMIT)
}

export function httpBodyLimitFor(method: string, pathname: string, maxTextFileBytes: number) {
  const normalizedMethod = method.toUpperCase()
  const targetPath = unwrapMachineProxyPath(pathname)

  if (normalizedMethod === 'POST' && targetPath === '/fs/write') return maxTextFileBytes
  if (normalizedMethod === 'POST' && targetPath === '/fs/create-file') {
    return jsonTextPayloadLimit(maxTextFileBytes)
  }
  if (normalizedMethod === 'POST' && targetPath === '/fs/batch-edit') return BATCH_EDIT_BODY_LIMIT
  if (normalizedMethod === 'PUT' && ATTACHMENT_UPLOAD_PATTERN.test(targetPath)) {
    return ATTACHMENT_UPLOAD_BODY_LIMIT
  }
  if (
    normalizedMethod === 'POST' &&
    (targetPath === '/themes/wallpapers' || targetPath === '/themes/wallpapers/')
  ) {
    return WALLPAPER_UPLOAD_BODY_LIMIT
  }
  if (normalizedMethod === 'POST' && targetPath === '/themes/bundles/import') {
    return THEME_BUNDLE_IMPORT_BODY_LIMIT
  }
  if (normalizedMethod === 'POST' && targetPath === '/orchestration/commands') {
    return ORCHESTRATION_PAYLOAD_LIMIT
  }
  if (targetPath.startsWith('/pairing/')) return PAIRING_HTTP_BODY_LIMIT

  return DEFAULT_HTTP_BODY_LIMIT
}

export function webSocketPayloadLimitFor(pathname: string, maxTextFileBytes: number) {
  const targetPath = unwrapMachineProxyPath(pathname)
  if (targetPath === '/lsp') return jsonTextPayloadLimit(maxTextFileBytes)
  if (targetPath === '/orchestration/rpc') return ORCHESTRATION_PAYLOAD_LIMIT
  return TERMINAL_WS_PAYLOAD_LIMIT
}

function isRawBodyRoute(method: string, pathname: string) {
  const normalizedMethod = method.toUpperCase()
  if (MACHINE_PROXY_PATTERN.test(pathname)) return true
  if (normalizedMethod === 'POST' && pathname === '/fs/write') return true
  if (normalizedMethod === 'PUT' && ATTACHMENT_UPLOAD_PATTERN.test(pathname)) return true
  if (normalizedMethod === 'POST' && pathname === '/mcp') return true
  return false
}

export function contentLengthRejection(request: Request, maxTextFileBytes: number) {
  const contentLength = parseContentLength(request.headers.get('content-length'))
  if (contentLength === null) return null

  const pathname = requestPathname(request)
  const limit = httpBodyLimitFor(request.method, pathname, maxTextFileBytes)
  if (contentLength <= limit) return null

  return payloadTooLargeError(pathname, contentLength, limit, 'content-length')
}

export async function readBoundedRequestBytes(
  request: Request,
  limit: number,
  pathname = requestPathname(request),
): Promise<Uint8Array<ArrayBuffer>> {
  const contentLength = parseContentLength(request.headers.get('content-length'))
  if (contentLength !== null && contentLength > limit) {
    throw payloadTooLargeError(pathname, contentLength, limit, 'content-length')
  }
  if (!request.body) return new Uint8Array(0)

  const reader = request.body.getReader()
  try {
    return await drainBoundedReader(reader, limit, pathname)
  } finally {
    reader.releaseLock()
  }
}

async function drainBoundedReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  pathname: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) return concatChunks(chunks, total)
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => undefined)
      throw payloadTooLargeError(pathname, total, limit, 'stream')
    }
    chunks.push(value)
  }
}

export function boundReadableStream(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  pathname: string,
): ReadableStream<Uint8Array> | null {
  if (!body) return null
  const reader = body.getReader()
  let total = 0

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        controller.error(payloadTooLargeError(pathname, total, limit, 'proxy-stream'))
        return
      }
      controller.enqueue(value)
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined)
    },
  })
}

/**
 * Replaces Elysia's built-in body parsers so streamed/chunked bodies are bounded before
 * decoding into strings, JSON, or FormData. Raw routes (`parse: 'none'`) return `null` so
 * Elysia leaves `request.body` untouched for the route handler.
 */
export function createBoundedBodyParser(maxTextFileBytes: number) {
  return async ({ request, contentType }: { request: Request; contentType: string }) => {
    const pathname = requestPathname(request)
    const limit = httpBodyLimitFor(request.method, pathname, maxTextFileBytes)
    const contentLength = parseContentLength(request.headers.get('content-length'))
    if (contentLength !== null && contentLength > limit) {
      throw payloadTooLargeError(pathname, contentLength, limit, 'content-length')
    }
    if (isRawBodyRoute(request.method, pathname)) return null
    if (!isHandledContentType(contentType)) return undefined
    if (contentLength === 0 || !request.body) return undefined

    const bytes = await readBoundedRequestBytes(request, limit, pathname)
    return parseContentBytes(bytes, contentType, request.headers.get('content-type') ?? contentType)
  }
}

export function webSocketMessageByteLength(message: unknown): number {
  if (typeof message === 'string') return Buffer.byteLength(message, 'utf8')
  if (message instanceof ArrayBuffer) return message.byteLength
  if (ArrayBuffer.isView(message)) return message.byteLength
  return 0
}

/**
 * Intercepts raw Bun WebSocket frames before Elysia's `createWSMessageParser` JSON-parses
 * or validates them.
 */
export function enforceWebSocketPayloadLimit(ws: unknown, maxBytes: number) {
  const raw = rawBunWebSocket(ws)
  if (!raw || !isRecord(raw.data) || typeof raw.data.message !== 'function') return

  const original = raw.data.message as (socket: unknown, message: unknown) => unknown
  raw.data.message = (socket: unknown, message: unknown) => {
    if (webSocketMessageByteLength(message) > maxBytes) {
      raw.close(WS_CLOSE_MESSAGE_TOO_BIG, WS_CLOSE_MESSAGE_TOO_BIG_REASON)
      return
    }
    return original(socket, message)
  }
}

export function disableWebSocketMessages(ws: unknown) {
  const raw = rawBunWebSocket(ws)
  if (!raw || !isRecord(raw.data)) return
  raw.data.message = noop
}

function unwrapMachineProxyPath(pathname: string) {
  const match = MACHINE_PROXY_PATTERN.exec(pathname)
  if (!match) return pathname
  return match[1] || '/'
}

function requestPathname(request: Request) {
  return new URL(request.url).pathname
}

function parseContentLength(header: string | null): number | null {
  if (!header) return null
  const trimmed = header.trim()
  if (!/^\d+$/u.test(trimmed)) return null
  return Number(trimmed)
}

function payloadTooLargeError(
  pathname: string,
  observedBytes: number,
  limitBytes: number,
  stage: string,
) {
  if (unwrapMachineProxyPath(pathname) === '/fs/write') {
    return new FsError('FILE_TOO_LARGE', undefined, undefined, {
      internal: { limitBytes, observedBytes, path: pathname, stage },
    })
  }
  return serverErrors.PAYLOAD_TOO_LARGE({
    internal: { limitBytes, observedBytes, path: pathname, stage },
  })
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

function isHandledContentType(contentType: string) {
  if (contentType === 'application/json') return true
  if (contentType === 'application/x-www-form-urlencoded') return true
  if (contentType === 'application/octet-stream') return true
  if (contentType === 'multipart/form-data') return true
  return contentType.startsWith('text/')
}

async function parseContentBytes(
  bytes: Uint8Array<ArrayBuffer>,
  contentType: string,
  rawContentType: string,
): Promise<unknown> {
  if (contentType === 'application/octet-stream') return bytes.buffer
  if (contentType.startsWith('text/')) return TEXT_DECODER.decode(bytes)
  if (contentType === 'application/x-www-form-urlencoded') {
    return parseUrlEncoded(TEXT_DECODER.decode(bytes))
  }
  if (contentType === 'application/json') {
    if (bytes.byteLength === 0) return undefined
    return JSON.parse(TEXT_DECODER.decode(bytes))
  }
  if (contentType === 'multipart/form-data') {
    if (bytes.byteLength === 0) return undefined
    return parseMultipartFormData(bytes, rawContentType)
  }
  return undefined
}

function parseUrlEncoded(input: string) {
  const result: Record<string, string | string[]> = {}
  for (const [key, value] of new URLSearchParams(input)) {
    if (DANGEROUS_FORM_KEYS.has(key)) continue
    const existing = result[key]
    if (existing === undefined) {
      result[key] = value
      continue
    }
    result[key] = Array.isArray(existing) ? existing.concat([value]) : [existing, value]
  }
  return result
}

async function parseMultipartFormData(bytes: Uint8Array<ArrayBuffer>, contentType: string) {
  const form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData()
  const grouped = new Map<string, FormDataEntryValue[]>()
  form.forEach((value, key) => {
    if (DANGEROUS_FORM_KEYS.has(key)) return
    const list = grouped.get(key)
    if (list) list.push(value)
    else grouped.set(key, [value])
  })

  const body: Record<string, unknown> = {}
  for (const [key, values] of grouped) {
    body[key] = values.length === 1 ? decodeFormEntry(values[0]) : values
  }
  return body
}

function decodeFormEntry(value: FormDataEntryValue | undefined) {
  if (typeof value !== 'string') return value
  const first = value.charCodeAt(0)
  if (first !== 123 && first !== 91) return value
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' ? parsed : value
  } catch {
    return value
  }
}

type RawBunWebSocket = {
  close(code?: number, reason?: string): unknown
  data: unknown
}

function rawBunWebSocket(value: unknown): RawBunWebSocket | null {
  if (!isRecord(value)) return null
  const candidate = isRecord(value.raw) ? value.raw : value
  if (typeof candidate.close !== 'function') return null
  return candidate as RawBunWebSocket
}

function noop() {}
