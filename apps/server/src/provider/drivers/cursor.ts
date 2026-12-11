import path from 'node:path'
import * as v from 'valibot'
import { DEFAULT_CURSOR_PROVIDER_SETTINGS } from '@workspace/contracts'
import { platformHomePath } from '../../home'
import { CursorProviderAdapter } from '../adapters/cursor'
import { acpErrors } from '../acp/structured-errors'
import type { ProviderDriver } from '../driver'
import { readCursorCatalog } from '../utils/cursor-catalog'
import { nonEmpty } from '@workspace/utils/strings'

const configSchema = v.object({
  configHome: v.optional(
    v.pipe(v.string(), v.check(path.isAbsolute, 'Use an absolute configuration directory')),
  ),
})
type CursorDriverConfig = v.InferOutput<typeof configSchema>

export const cursorDriver: ProviderDriver<CursorDriverConfig> = {
  driverKind: DEFAULT_CURSOR_PROVIDER_SETTINGS.driverKind,
  displayName: DEFAULT_CURSOR_PROVIDER_SETTINGS.displayLabel,
  capabilities: {
    conversationRollback: false,
    sessionModelSwitch: 'in-session',
    signIn: false,
    listCommands: false,
    multiInstance: true,
  },
  defaultConfig: () => ({}),
  parseConfig: (config) => v.parse(configSchema, config ?? {}),
  credentialPaths: ({ env }) => [path.join(resolvedConfigHome(env), 'cursor', 'cli-config.json')],
  environment: (config, providerInstanceId) => [
    {
      name: 'XDG_CONFIG_HOME',
      value: config.configHome ?? platformHomePath('providers', 'cursor', providerInstanceId),
    },
  ],
  create: async (input) => {
    const operationTimeoutMs = input.services.acpOperationTimeoutMs
    if (!operationTimeoutMs)
      throw acpErrors.SERVICE_UNAVAILABLE({
        internal: { driverKind: 'cursor', service: 'operation-timeout' },
      })
    const binaryPath =
      nonEmpty(input.binaryPath) ??
      nonEmpty(Bun.which('cursor-agent', { PATH: input.env.PATH })) ??
      'cursor-agent'
    resolvedConfigHome(input.env)
    const env = input.env
    const adapter = new CursorProviderAdapter({
      settings: {
        ...DEFAULT_CURSOR_PROVIDER_SETTINGS,
        displayLabel: input.displayLabel,
        enabled: input.enabled,
        providerInstanceId: input.providerInstanceId,
      },
      binaryPath,
      env,
      operationTimeoutMs,
      catalog: () =>
        readCursorCatalog({
          executable: binaryPath,
          args: ['acp'],
          cwd: input.services.cwd,
          env,
          operationTimeoutMs,
        }),
    })
    return { adapter, dispose: () => adapter.stopAll() }
  },
}

function resolvedConfigHome(env: NodeJS.ProcessEnv) {
  const home = env.XDG_CONFIG_HOME
  if (!home || !path.isAbsolute(home))
    throw acpErrors.PROFILE_UNAVAILABLE({
      internal: { driverKind: 'cursor', reason: 'absolute-profile-required' },
    })
  return home
}
