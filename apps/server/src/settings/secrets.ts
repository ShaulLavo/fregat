import { type CollaborationSecretRef, REDACTED_SETTINGS_VALUE } from '@workspace/contracts'
import { isRecord } from '@workspace/utils/objects'
import {
  discardStagedSettingsFile,
  parseSettingsDocument,
  readSettingsFile,
  readSettingsFileSync,
  stageSettingsFile,
  tryCommitStagedSettingsFile,
  type SettingsFileContents,
} from './json-document'
import { settingsErrors } from './structured-errors'

export const SECRET_FILE_MODE = 0o600

/**
 * Identifies one provider secret by instance id and variable name so reordering
 * or removing rows never moves a secret onto another variable.
 */
type ProviderSecretRef = `provider.${string}.env.${string}`

/** The Web Push signing key (VAPID, P-256), base64url. The server creates it; no client reads it. */
export const VAPID_PRIVATE_KEY_REF = 'push.vapid.privateKey'
export const PROXY_USAGE_MANAGEMENT_KEY_REF = 'usage.cliproxy.management'

/** A secret the server generates for itself and never hands to a client. */
export type ServerSecretRef = typeof VAPID_PRIVATE_KEY_REF | typeof PROXY_USAGE_MANAGEMENT_KEY_REF

export type SecretRef = ProviderSecretRef | ServerSecretRef | CollaborationSecretRef

export type SubmittedProviderCredential = {
  readonly providerInstanceId: string | null
  readonly variableName: string | null
}

export function providerEnvSecretRef(instanceId: string, variableName: string): SecretRef {
  return `provider.${instanceId}.env.${variableName}`
}

/**
 * Secrets, kept out of the settings document on purpose.
 *
 * Redaction protects the wire. It does nothing for the disk, and the settings
 * file is served raw (`GET /settings/raw`), opened as an editor tab, and copied
 * by export — three paths that would hand the disk straight back to the channel
 * redaction exists to close. Keeping values here instead makes all three safe by
 * construction rather than by a filter someone has to remember.
 *
 * Deliberately dumber than the settings store: no layers, no registry, no
 * watcher, no scope filter. Not encrypted at rest either — `0600` in `$HOME` is
 * what an SSH private key gets, and matching the OS keychain is its own project.
 * If a keychain lands later it replaces these two functions and nothing else.
 */
export class SecretStore {
  private readonly filePath: string

  constructor(filePath: string) {
    this.filePath = filePath
  }

  readSync(): Map<SecretRef, string> {
    return this.toSecrets(readSettingsFileSync(this.filePath))
  }

  async read(): Promise<Map<SecretRef, string>> {
    return this.toSecrets(await readSettingsFile(this.filePath))
  }

  private toSecrets(source: SettingsFileContents): Map<SecretRef, string> {
    const { values, parseErrors } = parseSettingsDocument(source.text)
    const emptyDocument = source.revision !== null && source.text.trim() === ''
    const invalidValueCount = Object.values(values).filter(
      (value) => typeof value !== 'string',
    ).length
    // A missing file is empty; a partial existing file must preserve accepted credentials.
    if (emptyDocument || parseErrors.length > 0 || invalidValueCount > 0)
      throw settingsErrors.SECRETS_UNREADABLE({
        file: this.filePath,
        detail: 'expected a complete JSON object with string values',
        internal: { emptyDocument, parseErrorCount: parseErrors.length, invalidValueCount },
      })
    const secrets = new Map<SecretRef, string>()

    for (const [ref, value] of Object.entries(values)) {
      if (typeof value !== 'string') continue
      secrets.set(ref as SecretRef, value)
    }

    return secrets
  }

  async prepare(edits: ReadonlyMap<SecretRef, string | null>): Promise<{
    readonly changed: boolean
    readonly expectedRevision: string | null
    readonly text: string
  }> {
    const source = await readSettingsFile(this.filePath)
    const current = this.toSecrets(source)
    const next = new Map(current)
    for (const [ref, value] of edits) {
      if (value === null || value === '') {
        next.delete(ref)
        continue
      }

      next.set(ref, value)
    }

    return {
      changed: !secretMapsEqual(current, next),
      expectedRevision: source.revision,
      text: serializeSecrets(next),
    }
  }

  async write(
    edits: ReadonlyMap<SecretRef, string | null>,
  ): Promise<'committed' | 'unchanged' | 'revision-mismatch'> {
    const prepared = await this.prepare(edits)
    if (!prepared.changed) return 'unchanged'

    const staged = await stageSettingsFile(this.filePath, prepared.text, SECRET_FILE_MODE)
    try {
      const outcome = await tryCommitStagedSettingsFile(staged, prepared.expectedRevision)
      if (outcome.kind === 'committed') return 'committed'

      await discardStagedSettingsFile(staged)
      return 'revision-mismatch'
    } catch (error) {
      await discardStagedSettingsFile(staged)
      throw error
    }
  }
}

/**
 * Rewrites every environment variable of every instance, keyed by instance id
 * and variable name.
 *
 * Matching on the pair rather than on position is the rule the wire protocol
 * already follows: reordering or removing rows must never move a secret onto a
 * different variable.
 */
function mapEnvironment(
  instances: unknown,
  rewrite: (ref: SecretRef, value: string) => string,
): unknown {
  if (!Array.isArray(instances)) return instances

  return instances.map((instance) => {
    if (!isRecord(instance) || !Array.isArray(instance.environment)) return instance

    const id = typeof instance.providerInstanceId === 'string' ? instance.providerInstanceId : ''
    const environment = instance.environment.map((variable) => {
      if (!isRecord(variable) || typeof variable.name !== 'string') return variable

      const value = typeof variable.value === 'string' ? variable.value : ''

      return { ...variable, value: rewrite(providerEnvSecretRef(id, variable.name), value) }
    })

    return { ...instance, environment }
  })
}

/**
 * Detects a literal credential submitted inside raw `providers.instances` JSON.
 * Empty strings and the redaction placeholder are allowed so clean and masked
 * round-trips preserve existing stored secrets.
 */
export function findSubmittedProviderCredential(
  instances: unknown,
): SubmittedProviderCredential | null {
  if (!Array.isArray(instances)) return null

  for (const instance of instances) {
    const found = findCredentialInEnvironment(instance, true)
    if (found) return found
  }

  return null
}

/** Detects any non-empty environment value in a semantic provider seed. */
export function findSubmittedSeedCredential(
  environment: unknown,
  providerInstanceId?: unknown,
): SubmittedProviderCredential | null {
  return findCredentialInEnvironment({ environment, providerInstanceId }, false)
}

function findCredentialInEnvironment(
  instance: unknown,
  allowRedactedPlaceholder: boolean,
): SubmittedProviderCredential | null {
  if (!isRecord(instance) || !Array.isArray(instance.environment)) return null
  const providerInstanceId =
    typeof instance.providerInstanceId === 'string' && instance.providerInstanceId.trim()
      ? instance.providerInstanceId.trim()
      : null

  for (const variable of instance.environment) {
    if (!isRecord(variable) || typeof variable.value !== 'string') continue
    if (variable.value === '') continue
    if (allowRedactedPlaceholder && variable.value === REDACTED_SETTINGS_VALUE) continue
    const variableName =
      typeof variable.name === 'string' && variable.name.trim() ? variable.name.trim() : null
    return { providerInstanceId, variableName }
  }

  return null
}

/** Puts stored values back on their variables, for the spawn path only. */
export function applyProviderSecrets<T>(instances: T, secrets: ReadonlyMap<SecretRef, string>): T {
  return mapEnvironment(instances, (ref) => secrets.get(ref) ?? '') as T
}

/**
 * What a client sees: the mask where a secret exists, empty where none does.
 * Never the value — this is the only shape that leaves the process.
 */
export function maskProviderSecrets<T>(instances: T, secrets: ReadonlySet<SecretRef>): T {
  return mapEnvironment(instances, (ref) => (secrets.has(ref) ? REDACTED_SETTINGS_VALUE : '')) as T
}

function serializeSecrets(secrets: ReadonlyMap<SecretRef, string>): string {
  // This file is not hand-edited. Stable key order makes recovery hashes and
  // operator diffs deterministic without exposing any value to telemetry.
  const entries = [...secrets.entries()].sort(([a], [b]) => a.localeCompare(b))

  return `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`
}

function secretMapsEqual(
  left: ReadonlyMap<SecretRef, string>,
  right: ReadonlyMap<SecretRef, string>,
): boolean {
  if (left.size !== right.size) return false

  for (const [ref, value] of left) {
    if (right.get(ref) !== value) return false
  }

  return true
}
