import { createInternalError } from '../../observability/structured-errors'
import type { ProviderCommandCatalogResult } from '../types'
import type { ClaudeCatalog } from './utils/claude-models'
import { noop } from './utils/runtime-ids'
import {
  type AccountInfo,
  type AgentInfo,
  type ModelInfo,
  type Options,
  type Query,
  query as claudeSdkQuery,
  type SDKUserMessage,
  type SlashCommand,
} from '@anthropic-ai/claude-agent-sdk'
import type { ProviderAgent, ProviderSkill, ProviderSlashCommand } from '@workspace/contracts'
import { nonEmptyText } from '@workspace/utils/strings'

export type ClaudeCreateQuery = (input: {
  prompt: AsyncIterable<SDKUserMessage>
  options: Options
}) => Query

export type ClaudeInitialization = {
  account: AccountInfo | undefined
  catalog: ClaudeCatalog
}

/**
 * Budget for the CLI's `initialize` control response, which both the capability
 * probe and session start wait on. Amazon Bedrock runs an AWS credential-refresh
 * hook during init before the SDK answers, so codex's 8s
 * `PROVIDER_PROBE_TIMEOUT_MS` expires mid-init there and the provider is then
 * stuck "unverified" and unselectable in the picker rather than reporting an
 * error — hence the much longer budget. A healthy local CLI answers in ~0.5s.
 */
export const CLAUDE_INIT_TIMEOUT_MS = 25_000

// The usage route waits on this probe, so it gives up well before the capability probe does.
const CLAUDE_USAGE_INIT_TIMEOUT_MS = 10_000

const CLAUDE_USAGE_TIMEOUT_MS = 4_000

export function defaultClaudeCreateQuery(input: {
  prompt: AsyncIterable<SDKUserMessage>
  options: Options
}) {
  return claudeSdkQuery(input)
}

/**
 * Capability probe. The prompt generator NEVER yields, so the CLI completes its
 * local initialization IPC — returning account state and its model list —
 * without ever sending a request to Anthropic or burning a turn. We read init, then abort.
 */
export async function probeClaudeInitialization(
  createQuery: ClaudeCreateQuery,
  env: NodeJS.ProcessEnv,
  executablePath: string,
): Promise<{ account: AccountInfo | undefined; models: readonly ModelInfo[] }> {
  const abortController = new AbortController()
  const query = createQuery({
    options: claudeProbeOptions(abortController, env, executablePath),
    prompt: neverYieldingPrompt(abortController.signal),
  })

  try {
    const initialization = await withClaudeTimeout(
      query.initializationResult(),
      CLAUDE_INIT_TIMEOUT_MS,
      'Claude capability probe timed out.',
    )

    return { account: initialization.account, models: initialization.models ?? [] }
  } finally {
    abortController.abort()
  }
}

/**
 * `get_usage` on the same never-yielding probe: the CLI reads the plan windows from
 * claude.ai with its own credentials, so no turn is spent and no token leaves the CLI.
 * `skipBehaviors` skips the local transcript scan the `/usage` dialog also runs.
 */
export async function probeClaudeUsage(
  createQuery: ClaudeCreateQuery,
  env: NodeJS.ProcessEnv,
  executablePath: string,
) {
  const abortController = new AbortController()
  const query = createQuery({
    options: claudeProbeOptions(abortController, env, executablePath),
    prompt: neverYieldingPrompt(abortController.signal),
  })

  try {
    await withClaudeTimeout(
      query.initializationResult(),
      CLAUDE_USAGE_INIT_TIMEOUT_MS,
      'Claude usage probe timed out starting.',
    )

    return await withClaudeTimeout(
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      CLAUDE_USAGE_TIMEOUT_MS,
      'Claude usage read timed out.',
    )
  } finally {
    abortController.abort()
  }
}

/** How long the settings probe waits for servers still starting before it reports them pending. */
const CLAUDE_MCP_SETTLE_MS = 8_000

const CLAUDE_MCP_POLL_MS = 250

/**
 * The never-yielding probe with MCP left on, run in `folder`: the servers a session started there
 * would load, each started once to report status and tools. Unapproved project servers stay off.
 */
export async function probeClaudeMcpStatus(input: {
  createQuery: ClaudeCreateQuery
  env: NodeJS.ProcessEnv
  executablePath: string
  folder: string
  unapproved: readonly string[]
}) {
  const abortController = new AbortController()
  const query = input.createQuery({
    options: {
      abortController,
      allowedTools: [],
      cwd: input.folder,
      env: input.env,
      pathToClaudeCodeExecutable: input.executablePath,
      persistSession: false,
      settingSources: ['user', 'project', 'local'],
      stderr: noop,
      ...(input.unapproved.length > 0
        ? { settings: { disabledMcpjsonServers: [...input.unapproved] } }
        : {}),
    },
    prompt: neverYieldingPrompt(abortController.signal),
  })

  try {
    await withClaudeTimeout(
      query.initializationResult(),
      CLAUDE_INIT_TIMEOUT_MS,
      'Claude MCP probe timed out starting.',
    )
    const deadline = Date.now() + CLAUDE_MCP_SETTLE_MS
    for (;;) {
      const statuses = await query.mcpServerStatus()
      const starting = statuses.some((status) => status.status === 'pending')
      if (!starting || Date.now() >= deadline) return statuses

      await Bun.sleep(CLAUDE_MCP_POLL_MS)
    }
  } finally {
    abortController.abort()
  }
}

/**
 * The same never-yielding probe, run with the project's `cwd` so project-level
 * commands and skills are discovered too. `initialize` already answers with the
 * command list; `reload_skills` is the only control request that answers with
 * skill metadata, and a CLI too old to know it leaves the skill list empty
 * rather than failing the whole read.
 */
export async function probeClaudeCommandCatalog(
  createQuery: ClaudeCreateQuery,
  env: NodeJS.ProcessEnv,
  executablePath: string,
  cwd: string | undefined,
): Promise<ProviderCommandCatalogResult> {
  const abortController = new AbortController()
  const query = createQuery({
    options: {
      ...claudeProbeOptions(abortController, env, executablePath),
      ...(cwd ? { cwd } : {}),
    },
    prompt: neverYieldingPrompt(abortController.signal),
  })

  try {
    const initialization = await withClaudeTimeout(
      query.initializationResult(),
      CLAUDE_INIT_TIMEOUT_MS,
      'Claude command catalog probe timed out.',
    )

    return {
      agents: claudeAgents(initialization.agents),
      commands: claudeSlashCommands(initialization.commands),
      skills: await claudeSkills(query),
    }
  } finally {
    abortController.abort()
  }
}

async function claudeSkills(query: Query): Promise<ProviderSkill[]> {
  if (typeof query.reloadSkills !== 'function') return []

  const reloaded = await withClaudeTimeout(
    query.reloadSkills(),
    CLAUDE_INIT_TIMEOUT_MS,
    'Claude skill list timed out.',
  )

  return namedClaudeEntries(reloaded.skills).map(claudeSkill)
}

function claudeAgents(agents: readonly AgentInfo[] | undefined): ProviderAgent[] {
  return (agents ?? [])
    .filter((agent) => agent.name.trim().length > 0)
    .map((agent) => ({
      description: agent.description.trim(),
      model: nonEmptyText(agent.model),
      name: agent.name.trim(),
    }))
}

function claudeSlashCommands(commands: readonly SlashCommand[] | undefined) {
  return namedClaudeEntries(commands).map(claudeSlashCommand)
}

/** A blank name would fail the contract and take the whole catalog with it. */
function namedClaudeEntries(entries: readonly SlashCommand[] | undefined) {
  return (entries ?? []).filter((entry) => entry.name.trim().length > 0)
}

function claudeSlashCommand(command: SlashCommand): ProviderSlashCommand {
  const description = claudeText(command.description)
  const argumentHint = claudeText(command.argumentHint)
  const aliases = (command.aliases ?? []).map((alias) => alias.trim()).filter(Boolean)

  return {
    name: command.name.trim(),
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
  }
}

/** The CLI only reports skills it actually loaded, so a listed skill is enabled. */
function claudeSkill(skill: SlashCommand): ProviderSkill {
  const description = claudeText(skill.description)
  const name = skill.name.trim()
  const scope = claudeSkillScope(name)

  return {
    enabled: true,
    name,
    ...(description ? { description } : {}),
    ...(scope ? { scope } : {}),
  }
}

/** `plugin:skill` names carry their origin in the prefix; bare names have none. */
function claudeSkillScope(name: string) {
  const separator = name.lastIndexOf(':')

  return separator > 0 ? name.slice(0, separator) : null
}

/** Blank provider copy must never reach a trimmed-non-empty contract field. */
function claudeText(value: string | undefined) {
  return nonEmptyText(value)
}

function claudeProbeOptions(
  abortController: AbortController,
  env: NodeJS.ProcessEnv,
  executablePath: string,
): Options {
  return {
    abortController,
    // MCP must be neutralized or the health check becomes heavyweight and flaky.
    // The first three cover filesystem-configured servers; claude.ai connectors
    // are discovered outside filesystem config and need the env flag as well.
    allowedTools: [],
    env: { ...env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
    mcpServers: {},
    pathToClaudeCodeExecutable: executablePath,
    persistSession: false,
    settingSources: ['user', 'project', 'local'],
    stderr: noop,
    strictMcpConfig: true,
  }
}

// oxlint-disable-next-line require-yield -- Keeps the Claude SDK probe open until aborted without sending a turn.
async function* neverYieldingPrompt(signal: AbortSignal): AsyncGenerator<SDKUserMessage> {
  await waitForAbortSignal(signal)
}

function waitForAbortSignal(signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()

  return new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

export async function withClaudeTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(createInternalError(message)), timeoutMs)
  })

  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}
