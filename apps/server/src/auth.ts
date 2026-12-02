import { isRecord } from '@workspace/utils/objects'

import type { DevicePairing } from './devices/service'
import { headersReader, requestHeaderReader, type HeaderReader } from './devices/trust'
import { errorPayload, FsError } from './fs/errors'
import { recordRequestContext, recordRequestWarning } from './observability'
import { normalizeRequestPath } from './request-limits'
import { webErrors } from './web/structured-errors'

type AuthCapability = 'filesystem:read' | 'filesystem:write'

type AuthPrincipal = {
  kind: 'local'
  capabilities: readonly AuthCapability[]
}

export type AuthOptions = {
  allowedOrigins?: readonly string[]
}

export type AuthConfig = {
  allowedOrigins: readonly string[]
  principal: AuthPrincipal
  /** Which other devices may reach this machine; null lets every allowed origin in. */
  devices: DevicePairing | null
}

export const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
] as const

const localAuthPrincipal: AuthPrincipal = {
  kind: 'local',
  capabilities: ['filesystem:read', 'filesystem:write'],
}

export function createAuthConfig(
  options: AuthOptions = {},
  devices: DevicePairing | null = null,
): AuthConfig {
  return {
    allowedOrigins: options.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS,
    principal: localAuthPrincipal,
    devices,
  }
}

/** The origin allowlist alone: for the routes an unpaired device must reach to pair. */
export function originGuard(auth: AuthConfig) {
  return guard(auth, false)
}

/** The origin allowlist, then pairing for any device other than this machine. */
export function authGuard(auth: AuthConfig) {
  return guard(auth, true)
}

function evaluateAuthGuard(request: Request, auth: AuthConfig, pairing: boolean): FsError | null {
  const origin = browserRequestOrigin(request, auth)
  const error =
    localBrowserOriginError(auth, origin) ??
    (pairing ? unpairedDeviceError(auth, requestHeaderReader(request)) : null)
  if (!error) return null

  recordRequestWarning('auth rejected request', {
    area: 'auth',
    auth: {
      errorCode: error.code,
      fetchSite: request.headers.get('sec-fetch-site'),
      origin,
      outcome: 'denied',
    },
    operation: 'authenticate',
    status: error.statusCode,
  })
  return error
}

/**
 * Pre-parse admission for body-carrying requests on registered routes so denied requests
 * never read or decode a body while unmatched routes still return 404.
 */
export function evaluatePreParseAuth(
  request: Request,
  auth: AuthConfig,
  options: { readonly mcpEnabled: boolean; readonly bootstrapDevelopment: boolean },
  routes: ReadonlyArray<{ readonly method: string; readonly path: string }>,
) {
  const method = request.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return null

  const pathname = normalizeRequestPath(new URL(request.url).pathname)
  if (!matchesRegisteredRoute(routes, method, pathname)) return null
  if (pathname === '/mcp' && options.mcpEnabled) return null
  if (pathname === '/web/bootstrap' && options.bootstrapDevelopment) {
    return isCorsOriginAllowed(auth, request.headers.get('origin'))
      ? null
      : webErrors.BOOTSTRAP_ORIGIN_INVALID({ internal: { stage: 'origin' } })
  }
  return evaluateAuthGuard(request, auth, !pathname.startsWith('/pairing/'))
}

function matchesRegisteredRoute(
  routes: ReadonlyArray<{ readonly method: string; readonly path: string }>,
  method: string,
  pathname: string,
) {
  for (const route of routes) {
    if (route.method !== method && route.method !== 'ALL') continue
    if (routePathMatches(route.path, pathname)) return true
  }
  return false
}

function routePathMatches(pattern: string, pathname: string) {
  const normalizedPattern = normalizeRequestPath(pattern)
  if (normalizedPattern === pathname) return true
  if (!normalizedPattern.includes(':') && !normalizedPattern.includes('*')) return false

  const patternParts = normalizedPattern.split('/')
  const pathParts = pathname.split('/')
  for (let i = 0; i < patternParts.length; i += 1) {
    const segment = patternParts[i]
    if (segment === '*') return true
    if (i >= pathParts.length) return false
    if (segment?.startsWith(':')) continue
    if (segment !== pathParts[i]) return false
  }
  return patternParts.length === pathParts.length
}

function guard(auth: AuthConfig, pairing: boolean) {
  return ({ request, set }: { request: Request; set: { status?: number | string } }) => {
    const error = evaluateAuthGuard(request, auth, pairing)
    if (!error) {
      recordRequestContext({ auth: { outcome: 'success' } })
      return undefined
    }

    set.status = error.statusCode
    return errorPayload(error)
  }
}

export function authenticateWebSocketData(data: unknown, auth: AuthConfig): FsError | null {
  const headers = socketHeaderReader(data)
  return (
    localBrowserOriginError(auth, originFromWebSocketData(data)) ??
    unpairedDeviceError(auth, headers ?? (() => null))
  )
}

function socketHeaderReader(data: unknown): HeaderReader | null {
  if (!isRecord(data)) return null
  if (data.request instanceof Request) return requestHeaderReader(data.request)
  return isRecord(data.headers) ? headersReader(data.headers) : null
}

const heldSockets = new WeakMap<object, () => void>()

/** Ties an admitted socket to its device, so removing the device closes it. Call once it opens. */
export function holdWebSocket(data: unknown, auth: AuthConfig, close: () => void) {
  if (!auth.devices || !isRecord(data)) return
  const header = socketHeaderReader(data)
  if (!header) return
  heldSockets.set(data, auth.devices.hold(header, close))
}

/** Call from the socket's close: it no longer needs closing. */
export function releaseWebSocket(data: unknown) {
  if (!isRecord(data)) return
  heldSockets.get(data)?.()
  heldSockets.delete(data)
}

function unpairedDeviceError(auth: AuthConfig, header: HeaderReader) {
  if (!auth.devices || auth.devices.allows(header)) return null

  return new FsError('DEVICE_NOT_PAIRED', undefined, undefined, {
    why: 'This machine lets another device in once a pairing code from this machine or a paired device has paired it.',
    fix: 'On this machine or a paired device, open Settings › Machines › Pair a device, and open the link or type the code on this device.',
  })
}

export function isCorsOriginAllowed(auth: AuthConfig, origin: string | null) {
  return hasTrustedOrigin(auth, origin)
}

function localBrowserOriginError(auth: AuthConfig, origin: string | null) {
  if (!origin) return new FsError('UNAUTHORIZED')
  if (hasTrustedOrigin(auth, origin)) return null

  return new FsError('FORBIDDEN_ORIGIN')
}

function hasTrustedOrigin(auth: AuthConfig, origin: string | null) {
  if (!origin) return false

  return auth.allowedOrigins.includes(origin)
}

function browserRequestOrigin(request: Request, auth: AuthConfig): string | null {
  const origin = request.headers.get('origin')
  if (origin !== null) return origin

  // Cross-port download navigations omit Origin. Accept their referrer only
  // when the browser reports same-site and its origin exactly matches the allowlist.
  const site = request.headers.get('sec-fetch-site')
  if (site !== 'same-origin' && site !== 'same-site') return null

  const referer = request.headers.get('referer')
  const refererOrigin = referer ? (URL.parse(referer)?.origin ?? null) : null
  if (site === 'same-site' && !hasTrustedOrigin(auth, refererOrigin)) return null
  return refererOrigin
}

function originFromWebSocketData(data: unknown) {
  if (!isRecord(data)) return null
  if (!isRecord(data.headers)) return null

  const origin = data.headers.origin ?? data.headers.Origin
  return typeof origin === 'string' ? origin : null
}

// Two checks. The origin allowlist is exact: the launcher owes the server every origin the app can
// be reached at (`allowedOriginsForWebPort` in scripts/runtime-network.ts), and `assertLoopbackHost`
// (index.ts) keeps the socket on loopback. A request a proxy forwarded from another device then
// needs that device's pairing cookie (devices/service.ts): the proxy's origin is allowed for
// every device behind it, so the origin alone says nothing about who is asking.
