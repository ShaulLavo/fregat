import { recordChatPipelineWarning } from '../../observability/chat-pipeline'
import { type McpSignInFlow, replayMcpCallback } from '../mcp-sign-in'
import { mcpConfigErrors } from '../structured-errors'
import type { PlatformMcpBinding } from '../types'
import type { CodexClientRequestResultByMethod, CodexMcpServerStatus } from './codex-protocol'
import { type CodexAppServerRpcClient, REQUEST_TIMEOUT_MS } from './codex-rpc'
import { type CodexMcpDefinition, codexMcpDefinitions } from './utils/mcp/codex-status'
import { asRecord } from './utils/records'

const CODEX_SIGN_IN_TIMEOUT_SECS = 300

export async function listCodexMcpStatus(client: CodexAppServerRpcClient, threadId: string | null) {
  const servers: CodexMcpServerStatus[] = []
  let cursor: string | null = null
  do {
    const page: CodexClientRequestResultByMethod['mcpServerStatus/list'] = await client.request(
      'mcpServerStatus/list',
      { threadId, ...(cursor ? { cursor } : {}) },
    )
    servers.push(...page.data)
    cursor = page.nextCursor ?? null
  } while (cursor)
  return servers
}

/** An `enabled` key for a server no config defines any more would leave a half table behind. */
export async function configuredMcpOff(
  client: CodexAppServerRpcClient,
  cwd: string,
  mcpOff: readonly string[],
) {
  if (mcpOff.length === 0) return mcpOff

  const definitions = await readCodexMcpDefinitions(client, cwd)
  return mcpOff.filter((name) => definitions.has(name))
}

/**
 * `mcpServer/oauth/login` on a live app-server. It reports the outcome as
 * `mcpServer/oauthLogin/completed`; a pasted address is replayed against its loopback listener.
 */
export async function startCodexMcpSignIn(
  client: CodexAppServerRpcClient,
  input: { name: string; threadId: string | null },
): Promise<McpSignInFlow> {
  const outcome = Promise.withResolvers<void>()
  client.onMessage((message) => {
    if (message.method !== 'mcpServer/oauthLogin/completed') return
    const params = asRecord(message.params)
    if (params.name !== input.name) return
    if (params.success === true) {
      outcome.resolve()
      return
    }
    outcome.reject(
      mcpConfigErrors.MCP_SIGN_IN_FAILED({
        internal: { reported: typeof params.error === 'string', stage: 'exchange' },
      }),
    )
  })
  const response = await client
    .request('mcpServer/oauth/login', {
      name: input.name,
      timeoutSecs: CODEX_SIGN_IN_TIMEOUT_SECS,
      ...(input.threadId ? { threadId: input.threadId } : {}),
    })
    .catch((error: unknown) => {
      throw mcpConfigErrors.MCP_SIGN_IN_UNSUPPORTED({
        cause: error instanceof Error ? error : undefined,
        internal: { name: input.name },
      })
    })
  return {
    authorizationUrl: response.authorizationUrl,
    cancel: () =>
      outcome.reject(mcpConfigErrors.MCP_SIGN_IN_FAILED({ internal: { stage: 'cancelled' } })),
    done: outcome.promise,
    finish: replayMcpCallback,
  }
}

export function readCodexConfig(client: CodexAppServerRpcClient, cwd: string) {
  return client.request('config/read', { cwd, includeLayers: true })
}

/** Sources and transports are extras: an app-server that cannot read its config still lists status. */
export async function readCodexMcpDefinitions(client: CodexAppServerRpcClient, cwd: string) {
  try {
    return codexMcpDefinitions(await client.request('config/read', { cwd }))
  } catch (error) {
    recordChatPipelineWarning('chat.pipeline.codex_session.mcp_config_read.failed', { error })
    return new Map<string, CodexMcpDefinition>()
  }
}

/**
 * Per-thread config, so no user file is touched; it does not persist, so every start, resume and
 * fork carries it again. Codex speaks MCP 2026-07-28 only behind this feature flag.
 */
export function codexMcpConfig(binding: PlatformMcpBinding | undefined, mcpOff: readonly string[]) {
  if (!binding && mcpOff.length === 0) return {}
  return {
    config: {
      ...Object.fromEntries(mcpOff.map((name) => [`mcp_servers.${name}.enabled`, false])),
      ...(binding
        ? {
            'features.mcp_2026_07_28': true,
            'mcp_servers.platform.http_headers': { Authorization: `Bearer ${binding.token}` },
            'mcp_servers.platform.url': binding.url,
            suppress_unstable_features_warning: true,
          }
        : {}),
    },
  }
}

/** Whether the user's or project's Codex config already names an MCP server `platform`. */
export async function configuresPlatformMcp(client: CodexAppServerRpcClient, cwd: string) {
  const response = await client
    .requestRaw('config/read', { cwd }, REQUEST_TIMEOUT_MS, (value) => value)
    .catch((error: unknown) => {
      // Unread config binds anyway: a clash then shows as the server's startup failure.
      recordChatPipelineWarning('chat.pipeline.codex_session.config_read.failed', { error })
      return null
    })
  return Object.keys(asRecord(asRecord(response).origins)).some(
    (key) => key === 'mcp_servers.platform' || key.startsWith('mcp_servers.platform.'),
  )
}
