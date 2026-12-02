import {
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_ATTACHMENT_DATA_URL_LENGTH,
  MAX_CHAT_FILE_ATTACHMENT_BYTES,
  MAX_TURN_MESSAGE_CHARS,
  TERMINAL_MAX_CLIENT_FRAME_BYTES,
  THEME_ARCHIVE_LIMIT,
} from '@workspace/contracts'
import { isRecord } from '@workspace/utils/objects'

import { MAX_BATCH_TEXT_BYTES } from './fs/batch-edit'
import { FsError } from './fs/errors'
import { MAX_TEXT_FILE_BYTES_UPPER_BOUND } from './fs/io/limits'
import { serverErrors } from './observability/structured-errors'
import { MAX_WALLPAPER_BYTES } from './themes/wallpapers/decode'

const KIB = 1024
const MIB = 1024 * 1024
const MACHINE_PROXY_PATTERN = /^\/machines\/[^/]+\/proxy(\/.*)?$/u
const ATTACHMENT_UPLOAD_PATTERN = /^\/attachments\/uploads\/[^/]+$/u
const WS_CLOSE_MESSAGE_TOO_BIG = 1009
const WS_CLOSE_MESSAGE_TOO_BIG_REASON = 'Message too big'

export const MAX_GIT_DIFF_FILE_BYTES = 200 * MIB
export const DEFAULT_HTTP_BODY_LIMIT = 1 * MIB
export const PAIRING_HTTP_BODY_LIMIT = 16 * KIB
export const TERMINAL_WS_PAYLOAD_LIMIT = TERMINAL_MAX_CLIENT_FRAME_BYTES
export const WALLPAPER_UPLOAD_BODY_LIMIT = MAX_WALLPAPER_BYTES + MIB
export const THEME_BUNDLE_IMPORT_BODY_LIMIT = THEME_ARCHIVE_LIMIT + 4 * MIB
export const ATTACHMENT_UPLOAD_BODY_LIMIT = MAX_CHAT_FILE_ATTACHMENT_BYTES
export const BATCH_EDIT_BODY_LIMIT = jsonTextPayloadLimit(MAX_BATCH_TEXT_BYTES)
export const ORCHESTRATION_PAYLOAD_LIMIT =
  MAX_CHAT_ATTACHMENTS * MAX_CHAT_ATTACHMENT_DATA_URL_LENGTH + MAX_TURN_MESSAGE_CHARS * 6 + MIB

export type RequestBodyLimits = {
  readonly maxTextFileBytes: number
  readonly maxDiffFileBytes?: number
}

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
    jsonTextPayloadLimit(MAX_TEXT_FILE_BYTES_UPPER_BOUND),
    jsonTextPayloadLimit(MAX_GIT_DIFF_FILE_BYTES),
    BATCH_EDIT_BODY_LIMIT,
    ORCHESTRATION_PAYLOAD_LIMIT,
  )
}

export function serverMaxWebSocketPayloadLength(maxTextFileBytes: number) {
  return Math.max(
    jsonTextPayloadLimit(maxTextFileBytes),
    jsonTextPayloadLimit(MAX_TEXT_FILE_BYTES_UPPER_BOUND),
    ORCHESTRATION_PAYLOAD_LIMIT,
  )
}

export function normalizeRequestPath(pathname: string) {
  const trimmed = pathname.replace(/\/+$/u, '')
  return trimmed || '/'
}

export function isMachineProxyPath(pathname: string) {
  return MACHINE_PROXY_PATTERN.test(normalizeRequestPath(pathname))
}

/** Real Bun listeners supply a peer socket via `requestIP`; in-process `app.handle` stubs do not. */
export function isNetworkRequest(
  request: Request,
  server: { readonly requestIP?: (request: Request) => unknown } | null | undefined,
) {
  return typeof server?.requestIP === 'function' && server.requestIP(request) !== null
}

export function httpBodyLimitFor(
  method: string,
  pathname: string,
  maxTextFileBytes: number,
  maxDiffFileBytes = maxTextFileBytes,
) {
  return httpBodyLimitEntry(method, pathname, { maxDiffFileBytes, maxTextFileBytes }).limit
}

export function webSocketPayloadLimitFor(pathname: string, maxTextFileBytes: number) {
  const targetPath = unwrapMachineProxyPath(pathname)
  if (targetPath === '/lsp') return jsonTextPayloadLimit(maxTextFileBytes)
  if (targetPath === '/orchestration/rpc') return ORCHESTRATION_PAYLOAD_LIMIT
  return TERMINAL_WS_PAYLOAD_LIMIT
}

export function requestBodyLimitError(
  request: Request,
  limits: RequestBodyLimits,
  fromNetwork: boolean,
  pathnameOverride?: string,
) {
  const pathname = normalizeRequestPath(pathnameOverride ?? new URL(request.url).pathname)
  const route = httpBodyLimitEntry(request.method, pathname, limits)
  const hasTransferEncoding = request.headers.has('transfer-encoding')
  if (hasTransferEncoding && request.body && !route.streamsBytes) {
    return lengthRequiredError(pathname, 'transfer-encoding')
  }
  const rawLength = request.headers.get('content-length')
  if (rawLength !== null) {
    const contentLength = parseContentLength(rawLength)
    if (contentLength === null) return lengthRequiredError(pathname, 'invalid-content-length')
    if (contentLength > route.limit) {
      return payloadTooLargeError(pathname, contentLength, route.limit, 'content-length')
    }
    return null
  }
  if (!request.body) return null
  // Every buffering route requires a known Content-Length; only streaming routes that count
  // bytes as they arrive (attachment uploads) accept unknown-length bodies.
  if (!route.streamsBytes && fromNetwork) {
    return lengthRequiredError(pathname, 'missing-content-length')
  }
  return null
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

function httpBodyLimitEntry(
  method: string,
  pathname: string,
  limits: RequestBodyLimits,
): { readonly limit: number; readonly streamsBytes: boolean } {
  const normalizedMethod = method.toUpperCase()
  const targetPath = unwrapMachineProxyPath(pathname)

  if (normalizedMethod === 'POST' && targetPath === '/fs/write') {
    return { limit: limits.maxTextFileBytes, streamsBytes: false }
  }
  if (normalizedMethod === 'POST' && targetPath === '/fs/create-file') {
    return { limit: jsonTextPayloadLimit(limits.maxTextFileBytes), streamsBytes: false }
  }
  if (normalizedMethod === 'POST' && targetPath === '/fs/batch-edit') {
    return { limit: BATCH_EDIT_BODY_LIMIT, streamsBytes: false }
  }
  if (normalizedMethod === 'POST' && targetPath === '/git/apply-patch') {
    return {
      limit: jsonTextPayloadLimit(limits.maxDiffFileBytes ?? limits.maxTextFileBytes),
      streamsBytes: false,
    }
  }
  if (normalizedMethod === 'PUT' && ATTACHMENT_UPLOAD_PATTERN.test(targetPath)) {
    return { limit: ATTACHMENT_UPLOAD_BODY_LIMIT, streamsBytes: true }
  }
  if (normalizedMethod === 'POST' && targetPath === '/themes/wallpapers') {
    return { limit: WALLPAPER_UPLOAD_BODY_LIMIT, streamsBytes: false }
  }
  if (normalizedMethod === 'POST' && targetPath === '/themes/bundles/import') {
    return { limit: THEME_BUNDLE_IMPORT_BODY_LIMIT, streamsBytes: false }
  }
  if (normalizedMethod === 'POST' && targetPath === '/orchestration/commands') {
    return { limit: ORCHESTRATION_PAYLOAD_LIMIT, streamsBytes: false }
  }
  if (targetPath.startsWith('/pairing/')) {
    return { limit: PAIRING_HTTP_BODY_LIMIT, streamsBytes: false }
  }
  return { limit: DEFAULT_HTTP_BODY_LIMIT, streamsBytes: false }
}

function unwrapMachineProxyPath(pathname: string) {
  const normalized = normalizeRequestPath(pathname)
  const match = MACHINE_PROXY_PATTERN.exec(normalized)
  if (!match) return normalized
  return normalizeRequestPath(match[1] ?? '/')
}

function parseContentLength(header: string): number | null {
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

function lengthRequiredError(pathname: string, reason: string) {
  return serverErrors.LENGTH_REQUIRED({
    internal: { path: pathname, reason },
  })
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
