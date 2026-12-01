import { createHmac, randomBytes } from 'node:crypto'
import { defineErrorCatalog } from 'evlog'

// A process-local key keeps predictable settings content from being guessed through logs.
const revisionFingerprintKey = randomBytes(32)

/**
 * Settings failures the client has to branch on.
 *
 * Each one is a different answer to "why did my save not take": the value was
 * wrong, the key does not exist, the layer may not carry it, the file is broken,
 * someone else edited it, or an administrator owns it. Collapsing them into one
 * generic failure is what makes a settings page feel haunted.
 */
export const settingsErrors = defineErrorCatalog('settings', {
  WRITE_INVALID: {
    status: 400,
    message: ({ key, reason }: { key: string; reason: string }) => `Cannot set ${key}: ${reason}`,
    why: 'The value does not fit this setting, and saving it would leave a settings file the server cannot read.',
    fix: 'Enter a value of the kind this setting expects.',
  },
  UNKNOWN_KEY: {
    status: 400,
    message: ({ key }: { key: string }) => `Unknown setting: ${key}`,
    why: 'This server does not know that setting. The page may be newer than the server, or the setting was renamed.',
    fix: 'Reload the page. If the setting is still unknown, update the server. A renamed setting keeps its old value in the file until you remove it.',
  },
  SCOPE_NOT_ALLOWED: {
    status: 400,
    message: ({ key, scope, target }: { key: string; scope: string; target: string }) =>
      `${key} is ${scope}-scoped and cannot be written to ${target} settings`,
    why: 'Workspace settings travel with a cloned repository, so settings that run programs or change shortcuts are read only from your own settings file.',
    fix: 'Save this setting in your user settings.',
  },
  FILE_MALFORMED: {
    status: 409,
    message: ({ detail }: { detail: string }) => `Settings file has syntax errors (${detail})`,
    why: 'Changing a file the app cannot fully read could damage the parts it did read.',
    fix: 'Fix the JSON syntax in the named file, or delete the file to start from defaults.',
  },
  SECRETS_UNREADABLE: {
    status: 500,
    message: ({ file, detail }: { file: string; detail: string }) =>
      `Secret store cannot be read: ${file} (${detail})`,
    why: 'Starting with an unreadable secret store would hand every provider spawn an empty credential, which fails later and far from this cause. A reload degrades instead; construction has nothing to keep serving.',
    fix: 'Repair or delete the named file. A secret store that does not exist is the normal empty case and starts fine.',
  },
  RAW_REVISION_STALE: {
    status: 409,
    message: ({ target }: { target: string }) =>
      `The ${target} settings file changed while you were editing it`,
    why: 'Saving replaces the whole file, so saving over the newer version would erase the other change.',
    fix: 'Choose Use the latest version to drop your edits, Keep my changes to save over it, or Compare to see both.',
  },
  KEYBINDINGS_STALE: {
    status: 409,
    message: () => 'Authored bindings changed before this entry was deleted',
    why: 'Another change moved or replaced entries in the binding list.',
    fix: 'Review the refreshed bindings and delete the entry again.',
  },
  WRITE_CONTENDED: {
    status: 503,
    message: () => 'Settings kept changing while this change was being saved',
    why: 'Another program kept rewriting the settings file during the save.',
    fix: 'Close the other program that edits settings, then try again.',
  },
  SERVER_SECRET_CONTENDED: {
    status: 503,
    message: 'The secrets file changed while this server was creating a key',
    why: 'Another process wrote the secrets file while this server created its push signing key.',
    fix: 'Try again. If it repeats, stop the other process that edits the secrets file.',
  },
  ID_COLLISION: {
    status: 409,
    message: () => 'A settings write id was reused for different content',
    why: 'The app reused a save ID for a different change, so the server cannot tell which change it means.',
    fix: 'Reload the app and try again.',
  },
  CREDENTIAL_VALUE_NOT_ALLOWED: {
    status: 400,
    message: () => 'Provider credentials cannot be saved in settings',
    why: 'Settings files stay plain JSON, and provider credentials belong in the restricted secret store.',
    fix: 'Keep the variable value empty in settings JSON, then set the credential in Settings › Providers.',
  },
  PROVIDER_SECRET_UNDECLARED: {
    status: 400,
    message: ({
      providerInstanceId,
      variableName,
    }: {
      providerInstanceId: string
      variableName: string
    }) => `${variableName} is not declared on provider ${providerInstanceId}`,
    why: 'A credential can only be stored for an environment variable declared in user settings.',
    fix: 'Declare the variable with an empty value in user settings.json, then set the credential in Settings › Providers.',
  },
  POLICY_CONTROLLED: {
    status: 403,
    message: ({ key }: { key: string }) => `${key} is managed by policy and cannot be changed`,
    why: 'A policy sets this value, so a change here would not take effect.',
    fix: 'Change the policy configuration, or remove the key from it.',
  },
  FILE_PATH_UNSET: {
    status: 500,
    message: () => 'Settings file path was not configured',
    why: 'The settings store was constructed without a file path. Defaulting to the user’s home directory here would let a test run overwrite real settings.',
    fix: 'Pass `settings.userFilePath` to createApp, or set PLATFORM_HOME.',
  },
})

export function rawRevisionStaleError(metadata: {
  readonly coordinatorWaitMs: number
  readonly foundRevision: string
  readonly target: 'user' | 'workspace'
}) {
  return Object.assign(settingsErrors.RAW_REVISION_STALE({ target: metadata.target }), metadata)
}

export type SettingsRevisionMismatch = {
  readonly source: 'settings' | 'secrets'
  readonly expectedRevision: string | null
  readonly observedRevision: string | null
}

export type SettingsWriteContentionContext = {
  readonly reason:
    | 'attempt-limit'
    | 'time-budget'
    | 'aborted'
    | 'coordinator-held'
    | 'revision-mismatch'
    | 'secret-binding-conflict'
    | 'prune-protected'
  readonly attemptLimit: number | null
  readonly budgetMs: number | null
  readonly elapsedMs: number
  readonly lastRevisionMismatch: SettingsRevisionMismatch | null
}

export function settingsWriteContendedError(
  attempts: number,
  coordinatorWaitMs: number,
  context: SettingsWriteContentionContext,
) {
  return Object.assign(
    settingsErrors.WRITE_CONTENDED({
      internal: {
        ...context,
        attempts,
        coordinatorWaitMs,
        lastRevisionMismatch: context.lastRevisionMismatch
          ? {
              source: context.lastRevisionMismatch.source,
              expectedRevision: revisionFingerprint(context.lastRevisionMismatch.expectedRevision),
              observedRevision: revisionFingerprint(context.lastRevisionMismatch.observedRevision),
            }
          : null,
      },
    }),
    { attempts, coordinatorWaitMs },
  )
}

function revisionFingerprint(revision: string | null): string | null {
  if (revision === null) return null

  return createHmac('sha256', revisionFingerprintKey).update(revision).digest('hex').slice(0, 8)
}
