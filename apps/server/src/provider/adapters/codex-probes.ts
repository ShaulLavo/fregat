import { recordChatPipelineWarning } from '../../observability/chat-pipeline'
import { createInternalError } from '../../observability/structured-errors'
import { sessionIdentityErrors } from '../structured-errors'
import type { ProviderCommandCatalogResult } from '../types'
import type { discoveryInputSchema } from '../utils/discovery-metadata'
import { usageAccountLabel } from '../utils/usage-account-label'
import { codexUsageUpdate, type ProviderUsageProbe } from '../utils/usage-windows'
import type {
  CodexClientRequestParamsByMethod,
  CodexClientRequestResultByMethod,
  CodexSkillMetadata,
} from './codex-protocol'
import {
  CodexAppServerRpcClient,
  codexBinary,
  initializeCodexClient,
  REQUEST_TIMEOUT_MS,
} from './codex-rpc'
import { CODEX_GOAL_COMMAND } from './utils/codex-goals'
import { codexModelCapabilities, DEFAULT_CODEX_MODEL } from './utils/codex-models'
import { normalizeWorkspaceCwd } from './utils/workspace-cwd'
import type {
  ProviderInstanceSettings,
  ProviderModel,
  ProviderSkill,
  ProviderSnapshot,
} from '@workspace/contracts'
import { isPresent } from '@workspace/utils/objects'
import { createHash } from 'node:crypto'
import type * as v from 'valibot'

export const PROVIDER_PROBE_TIMEOUT_MS = 8_000

export const CODEX_USAGE_TIMEOUT_MS = 3_000

const CODEX_DISCOVERY_PAGE_SIZE = 50

/** What `skills/list` reported, before the empty-vs-broken verdict is drawn. */
type CodexSkillCatalog = {
  errors: string[]
  skills: ProviderSkill[]
}

export async function probeCodexProvider(env: NodeJS.ProcessEnv) {
  if (!Bun.which(codexBinary(env), { PATH: env.PATH ?? '' })) {
    throw sessionIdentityErrors.NOT_INSTALLED({ internal: { provider: 'codex' } })
  }
  const client = CodexAppServerRpcClient.start(env)
  try {
    const initialize = await initializeCodexClient(client, PROVIDER_PROBE_TIMEOUT_MS)
    const [account, models] = await Promise.all([
      client.request('account/read', {}, PROVIDER_PROBE_TIMEOUT_MS),
      requestCodexModels(client),
    ])

    return {
      ...accountProbeStatus(account),
      models,
      version: codexVersionFromInitialize(initialize),
    }
  } finally {
    await client.close()
  }
}

/**
 * Plan windows belong to a ChatGPT sign-in; an API key or a signed-out home has none.
 * The read goes to OpenAI on every call, so it runs on the store's schedule, not per turn.
 */
export async function readCodexUsage(client: CodexAppServerRpcClient): Promise<ProviderUsageProbe> {
  const { account } = await client.request('account/read', {}, PROVIDER_PROBE_TIMEOUT_MS)
  if (account?.type !== 'chatgpt') return { kind: 'unsupported' }

  const response = await client.request(
    'account/rateLimits/read',
    undefined,
    CODEX_USAGE_TIMEOUT_MS,
  )
  const snapshot = response.rateLimitsByLimitId?.codex ?? response.rateLimits

  return {
    kind: 'reading',
    update: { ...codexUsageUpdate(snapshot), label: usageAccountLabel(account.email) },
    identityFingerprint: response.accountId
      ? createHash('sha256').update(`codex-usage-account\0${response.accountId}`).digest('hex')
      : undefined,
    resetCredits: codexResetCredits(response),
  }
}

export async function inspectCodexHistory<T>(
  env: NodeJS.ProcessEnv,
  read: (client: CodexAppServerRpcClient) => Promise<T>,
): Promise<T> {
  const client = CodexAppServerRpcClient.start(env)
  try {
    await initializeCodexClient(client, PROVIDER_PROBE_TIMEOUT_MS)
    return await read(client)
  } finally {
    await client.close()
  }
}

export async function listCodexSessions(
  client: CodexAppServerRpcClient,
  input: v.InferOutput<typeof discoveryInputSchema>,
) {
  const rows: CodexClientRequestResultByMethod['thread/list']['data'] = []
  for (const cwd of input.cwds) rows.push(...(await listCodexSessionsIn(client, cwd)))
  return rows
}

async function listCodexSessionsIn(client: CodexAppServerRpcClient, cwd: string) {
  const rows: CodexClientRequestResultByMethod['thread/list']['data'] = []
  const cursors = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const page = await client.request(
      'thread/list',
      {
        cwd: normalizeWorkspaceCwd(cwd),
        cursor,
        limit: CODEX_DISCOVERY_PAGE_SIZE,
        archived: false,
        modelProviders: [],
        sourceKinds: ['cli', 'vscode', 'appServer'],
        sortKey: 'updated_at',
        sortDirection: 'desc',
      },
      REQUEST_TIMEOUT_MS,
    )
    rows.push(...page.data)
    if (!page.nextCursor) return rows
    if (cursors.has(page.nextCursor))
      throw createInternalError('Codex returned a repeated conversation page cursor.')
    cursors.add(page.nextCursor)
    cursor = page.nextCursor
  }
}

// A dedicated process keeps a failed skill read from taking model and auth probes down.
export async function probeCodexCommandCatalog(
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
): Promise<ProviderCommandCatalogResult> {
  const client = CodexAppServerRpcClient.start(env)
  try {
    await initializeCodexClient(client, PROVIDER_PROBE_TIMEOUT_MS)
    const response = await client.request(
      'skills/list',
      codexSkillsListParams(cwd),
      PROVIDER_PROBE_TIMEOUT_MS,
    )

    // Codex has no app-server method that lists or selects agent definitions.
    return {
      agents: [],
      commands: [CODEX_GOAL_COMMAND],
      skills: codexCatalogSkills(codexSkillCatalog(response), cwd),
    }
  } finally {
    await client.close()
  }
}

/**
 * The directory is a request parameter, not the process working directory:
 * `cwds` is what `skills/list` answers for, and the app-server's own cwd is
 * merely the default when the list is empty. Absolute because the projection
 * hands over roots like `Users/shaul/platform` and Codex resolves a relative
 * entry against its own process directory, which is the server's, not the
 * project's.
 */
function codexSkillsListParams(
  cwd: string | undefined,
): CodexClientRequestParamsByMethod['skills/list'] {
  if (!cwd) return {}

  return { cwds: [normalizeWorkspaceCwd(cwd)] }
}

/**
 * A skill Codex found and could not read is a hole in the catalog, not an
 * absence, so the failing paths ride the wide event. A directory that produced
 * nothing but errors is a failed read outright and throws: answering with an
 * empty list would tell the composer this project has no skills, which is the
 * one thing the caller must never be told by mistake.
 */
function codexCatalogSkills(catalog: CodexSkillCatalog, cwd: string | undefined) {
  if (catalog.errors.length === 0) return catalog.skills
  if (catalog.skills.length === 0) {
    throw createInternalError(
      `Codex skills/list read no skills and ${catalog.errors.length} failed: ${catalog.errors.join('; ')}`,
    )
  }

  recordChatPipelineWarning('chat.pipeline.provider_commands.codex_skills', {
    cwd,
    skillCount: catalog.skills.length,
    skillErrorCount: catalog.errors.length,
    skillErrors: catalog.errors,
  })

  return catalog.skills
}

/** One entry per working directory the request asked about; this probe asks one. */
/** One entry per requested cwd, each reporting what it read and what it could not. */
function codexSkillCatalog(
  response: CodexClientRequestResultByMethod['skills/list'],
): CodexSkillCatalog {
  const byName = new Map<string, ProviderSkill>()
  const errors: string[] = []
  for (const entry of response.data) {
    collectCodexSkills(entry.skills, byName)
    // `{ path, message }` upstream, flattened here because both halves are one fact.
    errors.push(...entry.errors.map((error) => [error.path, error.message].join(': ')))
  }

  return { errors, skills: Array.from(byName.values()) }
}

/** Name is the composer's `$token` and its row key, so the first entry wins. */
function collectCodexSkills(
  entries: readonly CodexSkillMetadata[],
  byName: Map<string, ProviderSkill>,
) {
  for (const entry of entries) {
    const skill = codexSkill(entry)
    if (!skill) continue
    if (byName.has(skill.name)) continue

    byName.set(skill.name, skill)
  }
}

/**
 * Codex reports disabled skills alongside enabled ones, so `enabled` is carried
 * through instead of being used as a filter.
 */
function codexSkill(entry: CodexSkillMetadata): ProviderSkill | null {
  const name = entry.name.trim()
  if (!name) return null

  const description = entry.description.trim()
  const skillPath = entry.path.trim()
  const scope = entry.scope.trim()

  return {
    enabled: entry.enabled,
    name,
    ...(description ? { description } : {}),
    ...(skillPath ? { path: skillPath } : {}),
    ...(scope ? { scope } : {}),
  }
}

async function requestCodexModels(client: CodexAppServerRpcClient) {
  const models: ProviderModel[] = []
  let cursor: string | null = null

  do {
    const response: CodexClientRequestResultByMethod['model/list'] = cursor
      ? await client.request('model/list', { cursor }, PROVIDER_PROBE_TIMEOUT_MS)
      : await client.request('model/list', {}, PROVIDER_PROBE_TIMEOUT_MS)
    models.push(...modelsFromCodexModelListPage(response))
    cursor = response.nextCursor ?? null
  } while (cursor)

  return models.length > 0 ? models : fallbackModels()
}

function accountProbeStatus(
  value: CodexClientRequestResultByMethod['account/read'],
): Pick<ProviderSnapshot, 'auth' | 'message' | 'status'> {
  const account = value.account
  if (account) {
    const email = account.type === 'chatgpt' ? account.email : null

    return {
      auth: {
        status: 'authenticated',
        ...(email ? { email } : {}),
        type: account.type,
      },
      status: 'ready',
    }
  }
  if (value.requiresOpenaiAuth) {
    return {
      auth: { status: 'unauthenticated' },
      message: 'Codex CLI is not authenticated. Run `codex login` and try again.',
      status: 'error',
    }
  }

  return { auth: { status: 'unknown' }, status: 'ready' }
}

function modelsFromCodexModelListPage(
  value: CodexClientRequestResultByMethod['model/list'],
): ProviderModel[] {
  const models = value.data.map(modelFromCodexModel).filter(isPresent)
  return models.length > 0 ? models : []
}

function modelFromCodexModel(
  value: CodexClientRequestResultByMethod['model/list']['data'][number],
) {
  const slug = value.model || value.id
  if (!slug) return null

  const name = value.displayName || slug
  return {
    capabilities: codexModelCapabilities(value),
    isCustom: false,
    name,
    shortName: name,
    slug,
  }
}

function fallbackModels(): ProviderModel[] {
  return [
    {
      capabilities: null,
      isCustom: false,
      name: 'GPT-5.5',
      shortName: 'GPT-5.5',
      slug: DEFAULT_CODEX_MODEL,
    },
  ]
}

function codexVersionFromInitialize(response: CodexClientRequestResultByMethod['initialize']) {
  const userAgent = response.userAgent
  if (!userAgent) return null

  return userAgent.match(/\/([^\s]+)/)?.[1] ?? userAgent
}

export function unavailableCodexSnapshot(
  checkedAt: string,
  settings: ProviderInstanceSettings,
): ProviderSnapshot {
  return {
    ...settings,
    auth: { status: 'unknown' },
    availability: 'unavailable',
    checkedAt,
    enabled: false,
    installed: false,
    message: 'Codex CLI (`codex`) is not installed or not on PATH.',
    models: [],
    status: 'error',
    version: null,
  }
}

export function codexResetAccountKey(accountId: string) {
  return createHash('sha256').update(`codex-reset\0${accountId}`).digest('hex')
}

function codexResetCredits(response: CodexClientRequestResultByMethod['account/rateLimits/read']) {
  const credit = response.rateLimitResetCredits?.credits?.find(
    (entry) => entry.status === 'available',
  )
  if (!response.accountId) return null
  return {
    accountKey: codexResetAccountKey(response.accountId),
    creditId: credit?.id ?? null,
    available: Math.max(0, response.rateLimitResetCredits?.availableCount ?? 0),
  }
}
