import {
  worktreeCreationCapability,
  type OrchestrationEvent,
  type OrchestrationWorktreeShell,
  type RepositoryKind,
  type WorktreeLifecycle,
} from '@workspace/contracts'

type WorktreeEvent = Extract<OrchestrationEvent, { type: `worktree.${string}` }>
type Registration = Extract<WorktreeEvent, { type: 'worktree.registered' }>['payload']

export function projectWorktreeEvent(
  held: OrchestrationWorktreeShell | undefined,
  event: WorktreeEvent,
  repositoryKind: RepositoryKind,
): OrchestrationWorktreeShell | undefined {
  if (event.type === 'worktree.registered' || event.type === 'worktree.revived')
    return registeredWorktree(event.payload, repositoryKind)
  if (event.type === 'worktree.create-requested') {
    const payload = event.payload
    const base =
      held ??
      registeredWorktree(
        {
          ...payload,
          kind: 'linked',
          ownership: 'platform',
          checkout: { kind: 'managed', evidence: null },
          registrationGeneration: 0,
          retiredAt: null,
        },
        repositoryKind,
      )
    return {
      ...base,
      setup: payload.setup ?? base.setup,
      operationId: payload.operationId,
      baseCommit: payload.baseCommit,
      baseBranch: payload.baseBranch ?? null,
      baseWorktreeId: payload.baseWorktreeId,
      lifecycle: {
        state: 'provisioning',
        operationId: payload.operationId,
        baseCommit: payload.baseCommit,
        branch: payload.branch,
      },
      worktreeCreationCapability: { allowed: false, reason: 'base-not-ready' },
      updatedAt: payload.updatedAt,
    }
  }
  if (event.type === 'worktree.orphan-registered') {
    const payload = event.payload
    const base = registeredWorktree(
      {
        ...payload,
        kind: 'linked',
        ownership: 'unclaimed',
        registrationGeneration: payload.registrationGeneration,
        checkout: { kind: 'managed', evidence: payload.evidence },
        retiredAt: null,
      },
      repositoryKind,
    )
    return {
      ...base,
      headCommit: payload.headCommit,
      lifecycle: { state: 'orphaned', reason: payload.reason },
      worktreeCreationCapability: { allowed: false, reason: 'base-not-ready' },
    }
  }
  if (!held) return undefined
  if (event.type === 'worktree.checkout-bound')
    return {
      ...held,
      checkout: { kind: 'managed', evidence: event.payload.evidence },
      updatedAt: event.payload.updatedAt,
    }
  if (event.type === 'worktree.meta-updated')
    return {
      ...held,
      branch: event.payload.branch,
      updatedAt: event.payload.updatedAt,
    }
  if (event.type === 'worktree.setup-updated')
    return { ...held, setup: event.payload.setup, updatedAt: event.payload.updatedAt }
  if (event.type === 'worktree.pull-request-synced')
    return { ...held, pullRequest: event.payload.pullRequest, updatedAt: event.payload.updatedAt }
  if (event.type === 'worktree.metadata-refreshed')
    return {
      ...held,
      pullRequest: held.branch === event.payload.branch ? held.pullRequest : null,
      branch: event.payload.branch,
      headCommit: event.payload.headCommit,
      metadataVersion: event.payload.metadataVersion,
      updatedAt: event.payload.updatedAt,
    }
  const lifecycle = nextLifecycle(held.lifecycle, event)
  const retiredAt = lifecycle.state === 'retired' ? lifecycle.retiredAt : held.retiredAt
  let ownership = held.ownership
  if (event.type === 'worktree.released') ownership = 'external'
  if (event.type === 'worktree.adopted') ownership = 'platform'
  return {
    ...held,
    ownership,
    checkout: event.type === 'worktree.released' ? { kind: 'external' } : held.checkout,
    baseBranch: event.type === 'worktree.released' ? null : held.baseBranch,
    ...(event.type === 'worktree.adopted'
      ? {
          branch: event.payload.branch,
          baseCommit: event.payload.headCommit,
        }
      : {}),
    lifecycle,
    retiredAt,
    operationId: 'operationId' in lifecycle ? lifecycle.operationId : null,
    headCommit:
      event.type === 'worktree.created' || event.type === 'worktree.adopted'
        ? event.payload.headCommit
        : held.headCommit,
    removedAt: event.type === 'worktree.removed' ? event.payload.removedAt : held.removedAt,
    worktreeCreationCapability: worktreeCreationCapability(
      { lifecycle, retiredAt },
      repositoryKind,
    ),
    updatedAt: event.occurredAt,
  }
}

function registeredWorktree(
  payload: Registration,
  repositoryKind: RepositoryKind,
): OrchestrationWorktreeShell {
  // A registered/revived worktree carries its own retiredAt: a revival that races a later
  // retirement must not read `ready` on the client while the server already reads `base-not-ready`.
  const lifecycle: WorktreeLifecycle = payload.retiredAt
    ? { state: 'retired', retiredAt: payload.retiredAt }
    : { state: 'ready' }
  return {
    ...payload,
    id: payload.worktreeId,
    operationId: null,
    lifecycle,
    baseBranch: null,
    baseWorktreeId: null,
    baseCommit: null,
    headCommit: null,
    metadataVersion: 0,
    checkout: payload.checkout ?? { kind: 'external' },
    activeTerminalCount: 0,
    terminalOwnershipUnknown: false,
    externalDriverUnverified: false,
    removedAt: null,
    pullRequest: null,
    setup: null,
    worktreeCreationCapability: worktreeCreationCapability(
      { lifecycle, retiredAt: payload.retiredAt },
      repositoryKind,
    ),
    cleanupEligibility: {
      reason: 'not-ready',
      nonDeletedSessionCount: 0,
      canResolveMissing: false,
    },
  }
}

function nextLifecycle(held: WorktreeLifecycle, event: WorktreeEvent): WorktreeLifecycle {
  switch (event.type) {
    case 'worktree.created':
    case 'worktree.retained':
    case 'worktree.adopted':
      return { state: 'ready' }
    case 'worktree.creation-failed':
      return {
        state: 'creation-failed',
        operationId: event.payload.operationId,
        errorCode: event.payload.errorCode,
      }
    case 'worktree.cleanup-requested':
      return { ...event.payload, state: 'cleanup-requested' }
    case 'worktree.cleanup-blocked':
      return { ...event.payload, state: 'cleanup-blocked' }
    case 'worktree.cleanup-failed':
      return {
        state: 'cleanup-failed',
        operationId: event.payload.operationId,
        errorCode: event.payload.errorCode,
      }
    case 'worktree.removed':
      return {
        state: 'removed',
        operationId: event.payload.operationId,
        removedAt: event.payload.removedAt,
      }
    case 'worktree.missing':
      return { state: 'missing' }
    case 'worktree.retired':
      return { state: 'retired', retiredAt: event.payload.retiredAt }
    default:
      return held
  }
}
