import * as v from 'valibot'
import {
  commandIdSchema,
  projectIdSchema,
  sessionIdSchema,
  turnIdSchema,
  worktreeIdSchema,
} from './chat-ids'

const text = v.pipe(v.string(), v.minLength(1))
const count = v.pipe(v.number(), v.integer(), v.minValue(0))
const operation = { operationId: commandIdSchema }
const target = { commandId: commandIdSchema, worktreeId: worktreeIdSchema }

export const managedCheckoutIdentitySchema = v.object({
  repository: text,
  administration: text,
  token: v.pipe(v.string(), v.uuid()),
})

export const managedCheckoutEvidenceSchema = v.object({
  ...managedCheckoutIdentitySchema.entries,
  worktreeId: worktreeIdSchema,
  canonicalPath: text,
  registrationGeneration: count,
})

export const worktreeCheckoutSchema = v.variant('kind', [
  v.object({ kind: v.literal('external') }),
  v.object({ kind: v.literal('managed'), evidence: v.nullable(managedCheckoutEvidenceSchema) }),
])

export const sessionWorktreeTargetSchema = v.variant('kind', [
  v.strictObject({ kind: v.literal('current'), worktreeId: worktreeIdSchema }),
  v.strictObject({
    kind: v.literal('new'),
    worktreeId: worktreeIdSchema,
    baseWorktreeId: worktreeIdSchema,
    /** A local branch to start from; absent means the base worktree's HEAD. */
    baseBranch: v.optional(text),
    skipSetup: v.optional(v.boolean()),
  }),
])

export const worktreeCleanupAuthorizationSchema = v.strictObject({
  expectedHead: text,
  expectedStatusFingerprint: text,
})
export const worktreeMissingAuthorizationSchema = v.strictObject({
  canonicalPath: text,
  registrationGeneration: count,
  pathAbsent: v.literal(true),
  adminAbsent: v.literal(true),
})
export const worktreeCleanupModeSchema = v.picklist(['safe', 'discard-changes'])
export const worktreeCleanupBlockerSchema = v.variant('reason', [
  v.object({ reason: v.literal('dirty'), changedFileCount: count }),
  v.object({ reason: v.literal('needs-reconfirmation'), changedFileCount: v.null() }),
  v.object({ reason: v.literal('active-runtime'), changedFileCount: v.null() }),
  v.object({ reason: v.literal('active-terminal'), changedFileCount: v.null() }),
])
export const worktreeLifecycleSchema = v.variant('state', [
  v.object({ state: v.literal('provisioning'), ...operation, baseCommit: text, branch: text }),
  v.object({ state: v.literal('ready') }),
  v.object({ state: v.literal('creation-failed'), ...operation, errorCode: text }),
  v.object({
    state: v.literal('orphaned'),
    reason: v.picklist(['unprojected-managed-path', 'stale-git-admin']),
  }),
  v.object({ state: v.literal('missing') }),
  v.object({ state: v.literal('retired'), retiredAt: text }),
  v.variant('mode', [
    v.object({ state: v.literal('cleanup-requested'), ...operation, mode: v.literal('safe') }),
    v.object({
      state: v.literal('cleanup-requested'),
      ...operation,
      mode: v.literal('discard-changes'),
      ...worktreeCleanupAuthorizationSchema.entries,
    }),
  ]),
  v.variant(
    'reason',
    worktreeCleanupBlockerSchema.options.map((schema) =>
      v.object({ state: v.literal('cleanup-blocked'), ...operation, ...schema.entries }),
    ),
  ),
  v.object({ state: v.literal('cleanup-failed'), ...operation, errorCode: text }),
  v.object({ state: v.literal('removed'), ...operation, removedAt: text }),
])

export const worktreeCreationCapabilitySchema = v.variant('allowed', [
  v.object({ allowed: v.literal(true) }),
  v.object({
    allowed: v.literal(false),
    reason: v.picklist(['not-git', 'base-not-ready', 'wrong-project']),
  }),
])
type WorktreeCreationCapabilityInput = {
  readonly lifecycle: WorktreeLifecycle
  readonly retiredAt: string | null
}

/** A worktree can seed a new one only while it is ready, not retired, and backed by git. */
export function worktreeCreationCapability(
  worktree: WorktreeCreationCapabilityInput,
  repositoryKind: 'git' | 'directory',
): WorktreeCreationCapability {
  if (worktree.retiredAt || worktree.lifecycle.state !== 'ready')
    return { allowed: false, reason: 'base-not-ready' }
  if (repositoryKind !== 'git') return { allowed: false, reason: 'not-git' }
  return { allowed: true }
}

export const worktreeCleanupEligibilitySchema = v.object({
  reason: v.picklist([
    'eligible',
    'referenced',
    'provider-stop-pending',
    'provider-stop-failed',
    'active-runtime',
    'active-terminal',
    'terminal-ownership-unknown',
    'external-driver-unverified',
    'protected',
    'external',
    'unclaimed',
    'missing',
    'not-ready',
  ]),
  nonDeletedSessionCount: count,
  canResolveMissing: v.boolean(),
})

const foundPullRequestSchema = v.object({
  status: v.literal('found'),
  identity: v.optional(
    v.object({ remoteUrl: text, number: v.pipe(v.number(), v.integer(), v.minValue(1)) }),
  ),
  number: v.pipe(v.number(), v.integer(), v.minValue(1)),
  title: v.string(),
  url: text,
  state: v.picklist(['open', 'closed', 'merged']),
  draft: v.boolean(),
  /** When it was merged or closed; settlement compares it with the session's last request. */
  closedAt: v.optional(v.nullable(v.string()), null),
})

/** The forge's last answer for a worktree branch. `unknown` records a failed lookup. */
export const worktreePullRequestSchema = v.variant('status', [
  v.object({ status: v.literal('none') }),
  v.object({ status: v.literal('unknown') }),
  v.object({
    status: v.literal('unsupported'),
    support: v.picklist(['cli-missing', 'unauthenticated', 'no-forge']),
  }),
  foundPullRequestSchema,
])

export const worktreePullRequestOriginSchema = v.object({
  association: foundPullRequestSchema,
  tracking: v.nullable(v.object({ remote: text, branch: text })),
})

/**
 * The project's setup script in this worktree. `queued` and `cancelling` are requests the
 * lifecycle reactor acts on; a foreground setup holds the first turn until it finishes.
 */
export const worktreeSetupSchema = v.object({
  name: text,
  foreground: v.boolean(),
  state: v.picklist(['queued', 'running', 'cancelling', 'done', 'failed', 'cancelled', 'skipped']),
  exitCode: v.nullable(v.number()),
  /** The last lines it printed, ANSI stripped. */
  output: v.array(v.string()),
  updatedAt: text,
})

export const worktreeLifecycleEntries = {
  lifecycle: worktreeLifecycleSchema,
  operationId: v.nullable(commandIdSchema),
  baseWorktreeId: v.nullable(worktreeIdSchema),
  /** Source branch recorded at creation; unknown for external or detached sources. */
  baseBranch: v.optional(v.nullable(text)),
  baseCommit: v.nullable(text),
  headCommit: v.nullable(text),
  metadataVersion: count,
  checkout: worktreeCheckoutSchema,
  activeTerminalCount: count,
  terminalOwnershipUnknown: v.boolean(),
  externalDriverUnverified: v.boolean(),
  removedAt: v.nullable(text),
  worktreeCreationCapability: worktreeCreationCapabilitySchema,
  cleanupEligibility: worktreeCleanupEligibilitySchema,
} as const

export const worktreeProvisioningSchema = v.object({
  worktreeId: worktreeIdSchema,
  baseWorktreeId: worktreeIdSchema,
  projectId: projectIdSchema,
  baseBranch: v.optional(v.nullable(text)),
  baseCommit: text,
  branch: text,
  path: v.string(),
  canonicalPath: text,
  pullRequestOrigin: v.optional(worktreePullRequestOriginSchema),
})
export const worktreeCleanupPreviewSchema = v.object({
  worktreeId: worktreeIdSchema,
  authorization: worktreeCleanupAuthorizationSchema,
  changedFileCount: count,
})
export const worktreeMissingPreviewSchema = v.object({
  worktreeId: worktreeIdSchema,
  authorization: worktreeMissingAuthorizationSchema,
})

export const worktreeRetryCommandSchema = v.strictObject({
  ...target,
  type: v.literal('worktree.retry'),
})
export const worktreeCleanupCommandSchema = v.strictObject({
  ...target,
  type: v.literal('worktree.cleanup'),
})
export const worktreeForceCleanupCommandSchema = v.strictObject({
  ...target,
  type: v.literal('worktree.force-cleanup'),
  authorization: worktreeCleanupAuthorizationSchema,
})
export const worktreeRetainCommandSchema = v.strictObject({
  ...target,
  type: v.literal('worktree.retain'),
})
export const worktreeAdoptCommandSchema = v.strictObject({
  ...target,
  type: v.literal('worktree.adopt'),
})
export const worktreeReleaseCommandSchema = v.strictObject({
  ...target,
  type: v.literal('worktree.release'),
})
export const worktreeResolveMissingCommandSchema = v.strictObject({
  ...target,
  type: v.literal('worktree.resolve-missing'),
  authorization: worktreeMissingAuthorizationSchema,
})
export const worktreeSetupRunCommandSchema = v.strictObject({
  ...target,
  type: v.literal('worktree.setup.run'),
})
export const worktreeSetupCancelCommandSchema = v.strictObject({
  ...target,
  type: v.literal('worktree.setup.cancel'),
})
export const worktreeClientCommandSchemas = [
  worktreeRetryCommandSchema,
  worktreeCleanupCommandSchema,
  worktreeForceCleanupCommandSchema,
  worktreeRetainCommandSchema,
  worktreeAdoptCommandSchema,
  worktreeReleaseCommandSchema,
  worktreeResolveMissingCommandSchema,
  worktreeSetupRunCommandSchema,
  worktreeSetupCancelCommandSchema,
] as const

const cleanupResult = { ...target, ...operation, mode: worktreeCleanupModeSchema }
const metadata = { branch: v.nullable(text), headCommit: v.nullable(text) }
export const worktreeInternalCommandSchemas = [
  v.object({
    ...target,
    type: v.literal('worktree.create.complete'),
    ...operation,
    headCommit: text,
    pullRequestState: v.optional(
      v.object({
        state: v.picklist(['closed', 'merged']),
        closedAt: v.nullable(v.string()),
      }),
    ),
  }),
  v.object({
    ...target,
    ...operation,
    type: v.literal('worktree.checkout.bind'),
    evidence: managedCheckoutEvidenceSchema,
  }),
  v.object({ ...target, type: v.literal('worktree.create.fail'), ...operation, errorCode: text }),
  v.object({ ...cleanupResult, type: v.literal('worktree.cleanup.complete') }),
  v.variant(
    'reason',
    worktreeCleanupBlockerSchema.options.map((schema) =>
      v.object({
        ...cleanupResult,
        type: v.literal('worktree.cleanup.blocked'),
        ...schema.entries,
      }),
    ),
  ),
  v.object({ ...cleanupResult, type: v.literal('worktree.cleanup.fail'), errorCode: text }),
  v.object({ ...target, type: v.literal('worktree.mark-missing') }),
  v.object({
    ...target,
    type: v.literal('worktree.metadata.refresh'),
    expectedMetadataVersion: count,
    ...metadata,
  }),
  v.object({ ...target, type: v.literal('worktree.setup.update'), setup: worktreeSetupSchema }),
  v.object({
    ...target,
    type: v.literal('worktree.pull-request.sync'),
    branch: text,
    pullRequest: worktreePullRequestSchema,
  }),
  v.object({
    ...target,
    type: v.literal('worktree.orphan.register'),
    projectId: projectIdSchema,
    canonicalPath: text,
    path: v.string(),
    ...metadata,
    registrationGeneration: count,
    evidence: managedCheckoutEvidenceSchema,
    reason: v.picklist(['unprojected-managed-path', 'stale-git-admin']),
  }),
  v.object({ ...worktreeRetainCommandSchema.entries, verified: v.literal(true) }),
  v.object({
    ...worktreeAdoptCommandSchema.entries,
    verified: v.literal(true),
    branch: v.nullable(text),
    headCommit: text,
  }),
  v.object({ ...worktreeResolveMissingCommandSchema.entries, verified: v.literal(true) }),
  v.object({
    commandId: commandIdSchema,
    type: v.literal('session.worktree.release'),
    sessionId: sessionIdSchema,
    turnId: turnIdSchema,
    ...operation,
  }),
] as const

export const terminalLeaseIdSchema = v.pipe(v.string(), v.uuid(), v.brand('TerminalLeaseId'))
export const terminalLeaseStateSchema = v.picklist([
  'requested',
  'claimed',
  'active',
  'termination-requested',
  'ended',
  'ownership-unknown',
])
export const terminalLeaseSchema = v.object({
  terminalLeaseId: terminalLeaseIdSchema,
  worktreeId: worktreeIdSchema,
  runtimeEpoch: text,
  state: terminalLeaseStateSchema,
  /** The host session key this lease belongs to; `recover()` checks host liveness by it. */
  key: v.nullable(text),
  createdAt: text,
  updatedAt: text,
})
const leaseCommand = { ...target, terminalLeaseId: terminalLeaseIdSchema, runtimeEpoch: text }
export const terminalLeaseCommandSchemas = [
  v.object({ ...leaseCommand, type: v.literal('terminal.lease.request'), key: v.optional(text) }),
  v.object({ ...leaseCommand, type: v.literal('terminal.lease.claim') }),
  v.object({ ...leaseCommand, type: v.literal('terminal.lease.activate') }),
  v.object({ ...leaseCommand, type: v.literal('terminal.lease.terminate') }),
  v.object({
    ...leaseCommand,
    type: v.literal('terminal.lease.end'),
    /** Set once the host confirms the process is gone; only then may `end` clear `ownership-unknown`. */
    hostConfirmedGone: v.optional(v.boolean()),
  }),
  v.object({ ...leaseCommand, type: v.literal('terminal.lease.mark-unknown') }),
  v.object({
    ...target,
    type: v.literal('terminal.lease.adopt'),
    terminalLeaseId: terminalLeaseIdSchema,
    /** The new runtime epoch taking ownership. */
    runtimeEpoch: text,
    /** The epoch the lease must currently hold, so a stale adopt cannot hijack a live one. */
    fromRuntimeEpoch: text,
  }),
] as const

const changed = { worktreeId: worktreeIdSchema, updatedAt: text }
export const WORKTREE_EVENT_PAYLOADS = {
  'worktree.create-requested': v.object({
    setup: v.optional(worktreeSetupSchema),
    ...worktreeProvisioningSchema.entries,
    ...operation,
    createdAt: text,
    updatedAt: text,
  }),
  'worktree.created': v.object({ ...changed, ...operation, headCommit: text }),
  'worktree.checkout-bound': v.object({ ...changed, evidence: managedCheckoutEvidenceSchema }),
  'worktree.creation-failed': v.object({ ...changed, ...operation, errorCode: text }),
  'worktree.cleanup-requested': v.variant('mode', [
    v.object({ ...changed, ...operation, mode: v.literal('safe') }),
    v.object({
      ...changed,
      ...operation,
      mode: v.literal('discard-changes'),
      ...worktreeCleanupAuthorizationSchema.entries,
    }),
  ]),
  'worktree.cleanup-blocked': v.variant(
    'reason',
    worktreeCleanupBlockerSchema.options.map((schema) =>
      v.object({ ...changed, ...operation, mode: worktreeCleanupModeSchema, ...schema.entries }),
    ),
  ),
  'worktree.cleanup-failed': v.object({
    ...changed,
    ...operation,
    mode: worktreeCleanupModeSchema,
    errorCode: text,
  }),
  'worktree.removed': v.object({ ...changed, ...operation, removedAt: text }),
  'worktree.retained': v.object(changed),
  'worktree.released': v.object(changed),
  'worktree.adopted': v.object({ ...changed, branch: v.nullable(text), headCommit: text }),
  'worktree.missing': v.object(changed),
  'worktree.metadata-refreshed': v.object({ ...changed, ...metadata, metadataVersion: count }),
  'worktree.setup-updated': v.object({ ...changed, setup: worktreeSetupSchema }),
  'worktree.pull-request-synced': v.object({
    ...changed,
    branch: text,
    pullRequest: worktreePullRequestSchema,
  }),
  'worktree.orphan-registered': v.object({
    ...changed,
    projectId: projectIdSchema,
    canonicalPath: text,
    path: v.string(),
    ...metadata,
    registrationGeneration: v.optional(count, 0),
    evidence: v.optional(v.nullable(managedCheckoutEvidenceSchema), null),
    reason: v.picklist(['unprojected-managed-path', 'stale-git-admin']),
    createdAt: text,
  }),
  'session.worktree-blocked': v.object({
    ...changed,
    sessionId: sessionIdSchema,
    turnId: v.optional(turnIdSchema),
  }),
  'session.worktree-released': v.object({
    ...changed,
    sessionId: sessionIdSchema,
    turnId: turnIdSchema,
    ...operation,
  }),
  'terminal.lease-updated': terminalLeaseSchema,
} as const

export type SessionWorktreeTarget = v.InferOutput<typeof sessionWorktreeTargetSchema>
export type ManagedCheckoutIdentity = v.InferOutput<typeof managedCheckoutIdentitySchema>
export type ManagedCheckoutEvidence = v.InferOutput<typeof managedCheckoutEvidenceSchema>
export type WorktreePullRequestOrigin = v.InferOutput<typeof worktreePullRequestOriginSchema>
export type WorktreeLifecycle = v.InferOutput<typeof worktreeLifecycleSchema>
export type WorktreeProvisioning = v.InferOutput<typeof worktreeProvisioningSchema>
export type WorktreeCleanupEligibility = v.InferOutput<typeof worktreeCleanupEligibilitySchema>
export type WorktreeCreationCapability = v.InferOutput<typeof worktreeCreationCapabilitySchema>
export type WorktreeCleanupPreview = v.InferOutput<typeof worktreeCleanupPreviewSchema>
export type WorktreeMissingPreview = v.InferOutput<typeof worktreeMissingPreviewSchema>
export type TerminalLease = v.InferOutput<typeof terminalLeaseSchema>
export type WorktreePullRequest = v.InferOutput<typeof worktreePullRequestSchema>
export type WorktreeSetup = v.InferOutput<typeof worktreeSetupSchema>
export type TerminalLeaseId = v.InferOutput<typeof terminalLeaseIdSchema>
