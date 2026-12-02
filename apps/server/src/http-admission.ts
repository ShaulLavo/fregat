import { errorMessage } from '@workspace/contracts'
import { evaluatePreParseAuth, type AuthConfig } from './auth'
import { errorPayload, FsError, isFsError } from './fs/errors'
import { isEvlogError, recordRequestContext, recordRequestError } from './observability'
import {
  isMachineProxyPath,
  isNetworkRequest,
  requestBodyLimitError,
  type RequestBodyLimits,
} from './request-limits'

type PreParseAuthOptions = {
  readonly bootstrapDevelopment: boolean
  readonly mcpEnabled: boolean
}

type MountedRoute = {
  readonly method: string
  readonly path: string
}

type HttpAdmissionServer = {
  readonly requestIP?: (request: Request) => unknown
} | null

type ResponseStatusSetter = {
  status?: number | string
}

export function evaluateHttpAdmission(input: {
  readonly request: Request
  readonly server: HttpAdmissionServer
  readonly set: ResponseStatusSetter
  readonly auth: AuthConfig
  readonly authOptions: PreParseAuthOptions
  readonly routes: readonly MountedRoute[]
  readonly limits: RequestBodyLimits
}) {
  const { request, server, set } = input
  const authError = evaluatePreParseAuth(request, input.auth, input.authOptions, input.routes)
  if (authError) {
    if (isFsError(authError)) {
      set.status = authError.statusCode
      return errorPayload(authError)
    }
    return appErrorPayload('AUTH', authError, set)
  }
  // Machine proxy routes (`parse: 'none'`) check the destination's advertised limits
  // right after `resolve(name)` so relay admission matches the destination server.
  if (isMachineProxyPath(new URL(request.url).pathname)) return undefined
  const limitError = requestBodyLimitError(request, input.limits, isNetworkRequest(request, server))
  if (!limitError) return undefined
  return appErrorPayload('PAYLOAD_TOO_LARGE', limitError, set)
}

export function appErrorPayload(code: unknown, error: unknown, set: ResponseStatusSetter) {
  const responseError = errorForResponse(code, error)
  set.status = responseError.statusCode
  recordRequestContext({
    errorCode: responseError.code,
    status: responseError.statusCode,
  })
  recordRequestError(responseError, {
    area: 'server',
    operation: 'request_error',
    status: responseError.statusCode,
  })

  return responseErrorPayload(responseError)
}

function errorForResponse(code: unknown, error: unknown) {
  if (isFsError(error)) return error
  if (isEvlogError(error)) return error
  if (code === 'NOT_FOUND') return new FsError('ROUTE_NOT_FOUND')
  if (code === 'VALIDATION') return new FsError('INVALID_PATH', errorMessage(error))

  return new FsError('OPERATION_FAILED', undefined, error)
}

/**
 * `why` and `fix` are static catalog prose — no request data, nothing to
 * redact. Dropping them here is why a toast could say what failed but never
 * what to do about it, while the server log held the answer all along.
 */
function responseErrorPayload(error: { code?: string; message: string; statusCode: number }) {
  if (isFsError(error)) return errorPayload(error)

  const guidance = isEvlogError(error) ? { fix: error.fix, link: error.link, why: error.why } : {}

  return {
    error: {
      code: error.code ?? 'OPERATION_FAILED',
      message: error.message,
      ...definedOnly(guidance),
    },
  }
}

function definedOnly(values: Record<string, string | undefined>) {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined))
}
