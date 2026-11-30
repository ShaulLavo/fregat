import {
  recordChatPipelineInfo,
  recordChatPipelineWarning,
} from '../../observability/chat-pipeline'
import { createInternalError } from '../../observability/structured-errors'
import { sessionIdentityErrors } from '../structured-errors'
import {
  CODEX_CLIENT_REQUEST_METHODS,
  type CodexClientRequestMethod,
  type CodexClientRequestParamsByMethod,
  type CodexClientRequestResultByMethod,
  parseCodexClientRequestParams,
  parseCodexClientRequestResult,
} from './codex-protocol'
import { ProviderProcessLifetime } from './process-lifetime'
import { asRecord, stringField } from './utils/records'
import { errorMessage as providerErrorMessage } from '@workspace/contracts'
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'

const DEFAULT_CODEX_BINARY = 'codex'

export const REQUEST_TIMEOUT_MS = 30_000

const ANSI_ESCAPE_CHAR = String.fromCharCode(27)

const ANSI_ESCAPE_REGEX = new RegExp(`${ANSI_ESCAPE_CHAR}\\[[0-9;]*m`, 'g')

const CODEX_STDERR_TAIL_LINES = 20

const CODEX_STDERR_LINE_MAX = 500

export type JsonRpcId = number | string

export type JsonRpcMessage = {
  error?: { code?: number; message?: string } | unknown
  id?: JsonRpcId
  method?: CodexClientRequestMethod | string
  params?: unknown
  result?: unknown
}

export class CodexAppServerRpcClient {
  private readonly handlers = new Set<(message: JsonRpcMessage) => void>()
  private readonly pending = new Map<
    string,
    {
      parseResult: (value: unknown) => unknown
      reject: (error: Error) => void
      resolve: (value: unknown) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private readonly process: ChildProcessWithoutNullStreams
  private readonly lifetime: ProviderProcessLifetime
  private buffer = ''
  private closed = false
  private nextId = 1
  private stderrBuffer = ''
  /** Stderr is diagnostics, never classified: the last lines ride on the exit event. */
  private readonly stderrTail: string[] = []

  private readonly onEnd: ((failed: boolean) => void) | undefined

  private constructor(process: ChildProcessWithoutNullStreams, onEnd?: (failed: boolean) => void) {
    this.onEnd = onEnd
    this.process = process
    this.lifetime = new ProviderProcessLifetime(process)
    this.process.stdout.setEncoding('utf8')
    this.process.stderr.setEncoding('utf8')
    this.process.stdout.on('data', (chunk: string) => this.readStdout(chunk))
    this.process.stderr.on('data', (chunk: string) => this.readStderr(chunk))
    this.process.on('error', (error) => this.closeWithError(error))
    this.process.on('exit', (code) => this.handleExit(code))
  }

  static start(
    env: NodeJS.ProcessEnv = process.env,
    cwd?: string,
    onEnd?: (failed: boolean) => void,
  ) {
    return new CodexAppServerRpcClient(
      spawn(codexBinary(env), ['app-server'], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
      onEnd,
    )
  }

  onMessage(handler: (message: JsonRpcMessage) => void) {
    this.handlers.add(handler)
  }

  isClosed() {
    return this.closed
  }

  hasPendingRequests() {
    return this.pending.size > 0
  }

  request<Method extends CodexClientRequestMethod>(
    method: Method,
    params: CodexClientRequestParamsByMethod[Method],
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<CodexClientRequestResultByMethod[Method]> {
    if (this.closed) return Promise.reject(createInternalError('Codex app-server is closed.'))

    const id = this.nextId
    this.nextId += 1
    const parsedParams = parseCodexClientRequestParams(method, params)
    const promise = new Promise<CodexClientRequestResultByMethod[Method]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id))
        reject(createInternalError(`Codex app-server request timed out: ${method}`))
      }, timeoutMs)
      this.pending.set(String(id), {
        parseResult: (value) => parseCodexClientRequestResult(method, value),
        reject,
        resolve: resolve as (value: unknown) => void,
        timer,
      })
    })
    try {
      this.write({ id, method, params: parsedParams })
    } catch (error) {
      this.rejectRequest(id, error)
    }

    return promise
  }

  requestRaw<Result = unknown>(
    method: string,
    params: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS,
    parseResult?: (value: unknown) => Result,
  ): Promise<Result> {
    if (this.closed) return Promise.reject(createInternalError('Codex app-server is closed.'))

    const id = this.nextId
    this.nextId += 1
    const promise = new Promise<Result>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id))
        reject(createInternalError(`Codex app-server request timed out: ${method}`))
      }, timeoutMs)
      this.pending.set(String(id), {
        parseResult: parseResult ?? ((value) => parseRawCodexResult(method, value)),
        reject,
        resolve: resolve as (value: unknown) => void,
        timer,
      })
    })
    try {
      this.write({ id, method, params })
    } catch (error) {
      this.rejectRequest(id, error)
    }

    return promise
  }

  notify(method: string, params?: unknown) {
    this.write(params === undefined ? { method } : { method, params })
  }

  respondError(id: JsonRpcId, code: number, message: string) {
    this.write({ error: { code, message }, id })
  }

  respondSuccess(id: JsonRpcId, result: unknown) {
    this.write({ id, result })
  }

  hasProcess() {
    return this.lifetime.isAlive()
  }

  async close() {
    this.closeWithError(createInternalError('Codex app-server closed.'), false)
    await this.lifetime.close()
  }

  private write(message: JsonRpcMessage) {
    this.process.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private readStdout(chunk: string) {
    this.buffer += chunk
    const lines = this.buffer.split('\n')
    this.buffer = lines.pop() ?? ''
    for (const line of lines) {
      this.handleLine(line)
    }
  }

  private readStderr(chunk: string) {
    this.stderrBuffer += chunk
    const lines = this.stderrBuffer.split('\n')
    this.stderrBuffer = lines.pop() ?? ''
    for (const line of lines) {
      this.handleStderrLine(line)
    }
  }

  private handleLine(line: string) {
    if (!line.trim()) return

    let message: JsonRpcMessage
    try {
      message = parseJsonRpcMessage(line)
    } catch (error) {
      this.closeWithError(createInternalError(providerErrorMessage(error)))
      return
    }
    if (isJsonRpcResponse(message)) {
      this.resolveResponse(message)
      return
    }
    for (const handler of this.handlers) {
      handler(message)
    }
  }

  private resolveResponse(message: JsonRpcMessage) {
    const id = String(message.id)
    const pending = this.pending.get(id)
    if (!pending) return

    clearTimeout(pending.timer)
    this.pending.delete(id)
    if (message.error) {
      const error = createInternalError(jsonRpcErrorMessage(message.error))
      answeredRpcErrors.add(error)
      pending.reject(error)
      return
    }

    try {
      pending.resolve(pending.parseResult(message.result))
    } catch (error) {
      pending.reject(createInternalError(providerErrorMessage(error)))
    }
  }

  private handleStderrLine(rawLine: string) {
    const line = rawLine.replaceAll(ANSI_ESCAPE_REGEX, '').trim()
    if (!line) return

    this.stderrTail.push(line.slice(0, CODEX_STDERR_LINE_MAX))
    if (this.stderrTail.length > CODEX_STDERR_TAIL_LINES) this.stderrTail.shift()
  }

  private handleExit(exitCode: number | null) {
    const context = { exitCode, processId: this.process.pid, stderrTail: [...this.stderrTail] }
    if (exitCode === 0 || this.closed) {
      recordChatPipelineInfo('chat.pipeline.codex_process.exited', context)
    } else {
      recordChatPipelineWarning('chat.pipeline.codex_process.exited', context)
    }
    if (this.closed) return

    this.closeWithError(sessionIdentityErrors.CODEX_EXITED({ internal: context }), exitCode !== 0)
  }

  private rejectRequest(id: JsonRpcId, error: unknown) {
    const pending = this.pending.get(String(id))
    if (!pending) return

    clearTimeout(pending.timer)
    this.pending.delete(String(id))
    pending.reject(createInternalError(providerErrorMessage(error)))
  }

  private closeWithError(error: Error, failed = true) {
    if (this.closed) return
    this.closed = true
    this.onEnd?.(failed)
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      this.pending.delete(id)
      pending.reject(error)
    }
  }
}

function parseRawCodexResult(method: string, value: unknown) {
  const knownMethod = Object.values(CODEX_CLIENT_REQUEST_METHODS).find(
    (candidate) => candidate === method,
  )
  if (!knownMethod) return value
  return parseCodexClientRequestResult(knownMethod, value)
}

export async function initializeCodexClient(
  client: CodexAppServerRpcClient,
  timeoutMs = REQUEST_TIMEOUT_MS,
) {
  const response = await client.request(
    'initialize',
    {
      capabilities: { experimentalApi: true },
      clientInfo: {
        name: 'platform',
        title: 'Fregat',
        version: '0.0.0',
      },
    },
    timeoutMs,
  )
  client.notify('initialized')

  return response
}

function parseJsonRpcMessage(line: string): JsonRpcMessage {
  try {
    return JSON.parse(line) as JsonRpcMessage
  } catch (error) {
    throw createInternalError(
      `Failed to parse Codex app-server JSON-RPC message: ${providerErrorMessage(error)}`,
    )
  }
}

function isJsonRpcResponse(message: JsonRpcMessage) {
  return message.id !== undefined && !message.method
}

/** Errors the app-server answered itself, as opposed to timeouts and dropped connections. */
const answeredRpcErrors = new WeakSet<Error>()

function jsonRpcErrorMessage(error: unknown) {
  const errorRecord = asRecord(error)
  return stringField(errorRecord, 'message') ?? JSON.stringify(error)
}

export function codexBinary(env: NodeJS.ProcessEnv) {
  return env.PLATFORM_CODEX_BINARY ?? DEFAULT_CODEX_BINARY
}

export function isAnsweredRpcError(error: unknown): error is Error {
  return error instanceof Error && answeredRpcErrors.has(error)
}
