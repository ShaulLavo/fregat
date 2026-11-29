import type {
  WorktreeSetup,
  OrchestrationCommand,
  SessionWorktreeTarget,
  TerminalLeaseId,
  WorktreeId,
  WorktreeProvisioning,
  WorktreeLifecycle,
  ManagedCheckoutEvidence,
  OrchestrationWorktree,
} from '@workspace/contracts'
import { jsonEqual } from '@workspace/contracts'
import { event, one } from '../event-factory'
import {
  requireProject,
  requireSession,
  requireWorktree,
  type OrchestrationReadModel,
} from '../read-model'
import { worktreeLifecycleErrors } from './worktree-errors'
import { worktreeFacts } from '../utils/decider-facts'
import { worktreeCleanupEligibility } from '../utils/worktree-policy'
import { setupScript } from '../utils/setup-script'

type Command = Extract<
  OrchestrationCommand,
  { type: `worktree.${string}` | `terminal.lease.${string}` | 'session.worktree.release' }
>
type LifecycleCommand = Exclude<Command, { type: 'worktree.register' | 'worktree.revive' }>

export function requireReadyWorktree(model: OrchestrationReadModel, worktreeId: string) {
  const worktree = requireWorktree(model, worktreeId)
  if (worktree.lifecycle.state !== 'ready')
    throw worktreeLifecycleErrors.NOT_READY({
      worktreeId,
      internal: worktreeFacts({ type: 'worktree.require-ready' }, worktree),
    })
  return worktree
}

export function creationTargetEvents(
  command: OrchestrationCommand,
  target: SessionWorktreeTarget,
  provisioning: WorktreeProvisioning | undefined,
  model: OrchestrationReadModel,
  at: string,
) {
  if (target.kind === 'current') {
    requireReadyWorktree(model, target.worktreeId)
    return []
  }
  const base = requireReadyWorktree(model, target.baseWorktreeId)
  const project = requireProject(model, base.projectId)
  if (project.repositoryKind !== 'git')
    throw worktreeLifecycleErrors.UNSUPPORTED_REPOSITORY({
      worktreeId: base.id,
      internal: { projectId: base.projectId, repositoryKind: project.repositoryKind },
    })
  if (model.worktrees.has(target.worktreeId))
    throw worktreeLifecycleErrors.DUPLICATE_ID({
      worktreeId: target.worktreeId,
      internal: {
        collision: 'id',
        ...worktreeFacts(command, model.worktrees.get(target.worktreeId)),
      },
    })
  if (
    !provisioning ||
    provisioning.worktreeId !== target.worktreeId ||
    provisioning.baseWorktreeId !== target.baseWorktreeId ||
    provisioning.projectId !== base.projectId
  )
    throw worktreeLifecycleErrors.INVALID_PREPARATION({
      worktreeId: target.worktreeId,
      internal: {
        mismatch: 'target',
        observed: provisioning
          ? {
              worktreeId: provisioning.worktreeId,
              baseWorktreeId: provisioning.baseWorktreeId,
              projectId: provisioning.projectId,
            }
          : 'absent',
        expected: {
          worktreeId: target.worktreeId,
          baseWorktreeId: target.baseWorktreeId,
          projectId: base.projectId,
        },
      },
    })
  if (provisioning.branch !== `worktree/${target.worktreeId}`)
    throw worktreeLifecycleErrors.INVALID_PREPARATION({
      worktreeId: target.worktreeId,
      internal: {
        mismatch: 'branch',
        observed: provisioning.branch,
        expected: `worktree/${target.worktreeId}`,
      },
    })
  for (const existing of model.worktrees.values()) {
    if (existing.retiredAt || existing.canonicalPath !== provisioning.canonicalPath) continue
    throw worktreeLifecycleErrors.DUPLICATE_ID({
      worktreeId: target.worktreeId,
      internal: { collision: 'canonicalPath', ...worktreeFacts(command, existing) },
    })
  }
  return one(command, at, 'worktree.create-requested', {
    ...provisioning,
    ...(target.skipSetup
      ? {
          setup: {
            name: setupScript(project.scripts)?.name ?? 'Setup',
            state: 'skipped' as const,
            foreground: false,
            exitCode: null,
            output: [
              'Automatic setup skipped for a fork pull request. Run setup after reviewing the checkout.',
            ],
            updatedAt: at,
          },
        }
      : {}),
    operationId: command.commandId,
    createdAt: at,
    updatedAt: at,
  })
}

export function decideWorktreeLifecycle(
  command: LifecycleCommand,
  model: OrchestrationReadModel,
  at: string,
) {
  switch (command.type) {
    case 'terminal.lease.request':
    case 'terminal.lease.claim':
    case 'terminal.lease.activate':
    case 'terminal.lease.terminate':
    case 'terminal.lease.end':
    case 'terminal.lease.mark-unknown':
    case 'terminal.lease.adopt':
      return terminalLeaseChanged(command, model, at)
    case 'session.worktree.release':
      return releaseTurn(command, model, at)
    case 'worktree.orphan.register':
      return registerOrphan(command, model, at)
    case 'worktree.retry':
      return retryCreation(command, model, at)
    case 'worktree.create.complete':
    case 'worktree.create.fail':
      return creationResult(command, model, at)
    case 'worktree.checkout.bind':
      return bindCheckout(command, model, at)
    case 'worktree.cleanup':
    case 'worktree.force-cleanup':
      return requestCleanup(command, model, at)
    case 'worktree.cleanup.complete':
    case 'worktree.cleanup.blocked':
    case 'worktree.cleanup.fail':
      return cleanupResult(command, model, at)
    case 'worktree.retain':
    case 'worktree.adopt':
    case 'worktree.release':
    case 'worktree.resolve-missing':
      return ownershipCommand(command, model, at)
    case 'worktree.mark-missing': {
      const worktree = requireWorktree(model, command.worktreeId)
      if (worktree.lifecycle.state !== 'ready')
        throw worktreeLifecycleErrors.STALE_RESULT({
          worktreeId: command.worktreeId,
          internal: { expected: 'ready', ...worktreeFacts(command, worktree) },
        })
      return withBlockedReferences(
        command,
        model,
        at,
        one(command, at, 'worktree.missing', { worktreeId: command.worktreeId, updatedAt: at }),
      )
    }
    case 'worktree.metadata.refresh': {
      const worktree = requireWorktree(model, command.worktreeId)
      if (worktree.metadataVersion !== command.expectedMetadataVersion)
        throw worktreeLifecycleErrors.STALE_RESULT({
          worktreeId: command.worktreeId,
          internal: {
            expectedMetadataVersion: command.expectedMetadataVersion,
            ...worktreeFacts(command, worktree),
          },
        })
      if (worktree.branch === command.branch && worktree.headCommit === command.headCommit)
        return []
      return one(command, at, 'worktree.metadata-refreshed', {
        worktreeId: command.worktreeId,
        branch: command.branch,
        headCommit: command.headCommit,
        metadataVersion: command.expectedMetadataVersion + 1,
        updatedAt: at,
      })
    }
    case 'worktree.setup.update': {
      const worktree = requireWorktree(model, command.worktreeId)
      if (worktree.setup?.state === 'cancelling' && command.setup.state === 'running') return []
      return setupUpdated(command, command.setup, at)
    }
    case 'worktree.setup.run':
      return setupRequested(command, model, at)
    case 'worktree.setup.cancel': {
      const worktree = requireWorktree(model, command.worktreeId)
      const setup = worktree.setup
      if (setup?.state !== 'running' && setup?.state !== 'queued')
        throw worktreeLifecycleErrors.SETUP_NOT_RUNNING({
          worktreeId: command.worktreeId,
          internal: { setupState: setup?.state ?? null },
        })
      return setupUpdated(command, { ...setup, state: 'cancelling', updatedAt: at }, at)
    }
    case 'worktree.pull-request.sync': {
      const worktree = requireWorktree(model, command.worktreeId)
      // The lookup ran for a branch the worktree may have left since.
      if (worktree.branch !== command.branch)
        throw worktreeLifecycleErrors.STALE_RESULT({
          worktreeId: command.worktreeId,
          internal: { syncedBranch: command.branch, ...worktreeFacts(command, worktree) },
        })
      if (jsonEqual(worktree.pullRequest, command.pullRequest)) return []
      return one(command, at, 'worktree.pull-request-synced', {
        worktreeId: command.worktreeId,
        branch: command.branch,
        pullRequest: command.pullRequest,
        updatedAt: at,
      })
    }
    default: {
      const exhaustive: never = command
      return exhaustive
    }
  }
}

function setupUpdated(
  command: Extract<LifecycleCommand, { type: `worktree.setup.${string}` }>,
  setup: WorktreeSetup,
  at: string,
) {
  return one(command, at, 'worktree.setup-updated', {
    worktreeId: command.worktreeId,
    setup,
    updatedAt: at,
  })
}

/** A rerun never holds a turn: the session is already past its first one. */
function setupRequested(
  command: Extract<LifecycleCommand, { type: 'worktree.setup.run' }>,
  model: OrchestrationReadModel,
  at: string,
) {
  const worktree = requireReadyWorktree(model, command.worktreeId)
  const state = worktree.setup?.state
  if (state === 'queued' || state === 'running' || state === 'cancelling')
    throw worktreeLifecycleErrors.SETUP_RUNNING({
      worktreeId: command.worktreeId,
      internal: { setupState: state },
    })
  const script = setupScript(requireProject(model, worktree.projectId).scripts)
  if (!script)
    throw worktreeLifecycleErrors.SETUP_NOT_CONFIGURED({
      worktreeId: command.worktreeId,
      internal: { projectId: worktree.projectId },
    })
  return setupUpdated(
    command,
    {
      name: script.name,
      foreground: false,
      state: 'queued',
      exitCode: null,
      output: [],
      updatedAt: at,
    },
    at,
  )
}

function retryCreation(
  command: Extract<LifecycleCommand, { type: 'worktree.retry' }>,
  model: OrchestrationReadModel,
  at: string,
) {
  const worktree = requireWorktree(model, command.worktreeId)
  if (worktree.ownership !== 'platform' || worktree.lifecycle.state !== 'creation-failed')
    throw worktreeLifecycleErrors.NOT_RETRYABLE({
      worktreeId: command.worktreeId,
      internal: {
        expected: { ownership: 'platform', lifecycleState: 'creation-failed' },
        ...worktreeFacts(command, worktree),
      },
    })
  if (!worktree.baseWorktreeId || !worktree.baseCommit || !worktree.branch)
    throw worktreeLifecycleErrors.INVALID_PREPARATION({
      worktreeId: command.worktreeId,
      internal: {
        missing: ['baseWorktreeId', 'baseCommit', 'branch'].filter(
          (field) => !worktree[field as 'baseWorktreeId' | 'baseCommit' | 'branch'],
        ),
        ...worktreeFacts(command, worktree),
      },
    })
  return one(command, at, 'worktree.create-requested', {
    worktreeId: worktree.id,
    projectId: worktree.projectId,
    baseWorktreeId: worktree.baseWorktreeId,
    baseBranch: worktree.baseBranch ?? null,
    baseCommit: worktree.baseCommit,
    branch: worktree.branch,
    path: worktree.path,
    canonicalPath: worktree.canonicalPath,
    pullRequestOrigin: worktree.pullRequestOrigin,
    operationId: command.commandId,
    createdAt: worktree.createdAt,
    updatedAt: at,
  })
}

function creationResult(
  command: Extract<LifecycleCommand, { type: 'worktree.create.complete' | 'worktree.create.fail' }>,
  model: OrchestrationReadModel,
  at: string,
) {
  const worktree = requireWorktree(model, command.worktreeId)
  requireOperation(worktree.lifecycle, command, 'provisioning')
  if (command.type === 'worktree.create.complete') {
    const created = one(command, at, 'worktree.created', {
      worktreeId: command.worktreeId,
      operationId: command.operationId,
      headCommit: command.headCommit,
      updatedAt: at,
    })
    if (!worktree.pullRequestOrigin || worktree.lifecycle.state !== 'provisioning') return created
    return created.concat(
      event(command, at, 'worktree.pull-request-synced', {
        worktreeId: worktree.id,
        branch: worktree.lifecycle.branch,
        pullRequest: { ...worktree.pullRequestOrigin.association, ...command.pullRequestState },
        updatedAt: at,
      }),
    )
  }
  return withBlockedReferences(
    command,
    model,
    at,
    one(command, at, 'worktree.creation-failed', {
      worktreeId: command.worktreeId,
      operationId: command.operationId,
      errorCode: command.errorCode,
      updatedAt: at,
    }),
  )
}

function bindCheckout(
  command: Extract<LifecycleCommand, { type: 'worktree.checkout.bind' }>,
  model: OrchestrationReadModel,
  at: string,
) {
  const worktree = requireWorktree(model, command.worktreeId)
  requireOperation(worktree.lifecycle, command, 'provisioning')
  const { evidence } = command
  if (
    worktree.checkout.kind !== 'managed' ||
    !matchesRegistration(evidence, worktree) ||
    (worktree.checkout.evidence && !jsonEqual(worktree.checkout.evidence, evidence))
  )
    throw worktreeLifecycleErrors.STALE_RESULT({
      worktreeId: command.worktreeId,
      internal: { at: command.type, ...worktreeFacts(command, worktree) },
    })
  if (worktree.checkout.evidence) return []
  return one(command, at, 'worktree.checkout-bound', {
    worktreeId: command.worktreeId,
    evidence,
    updatedAt: at,
  })
}

function matchesRegistration(
  evidence: ManagedCheckoutEvidence,
  worktree: Pick<OrchestrationWorktree, 'id' | 'canonicalPath' | 'registrationGeneration'>,
) {
  return (
    evidence.worktreeId === worktree.id &&
    evidence.canonicalPath === worktree.canonicalPath &&
    evidence.registrationGeneration === worktree.registrationGeneration
  )
}

function requestCleanup(
  command: Extract<LifecycleCommand, { type: 'worktree.cleanup' | 'worktree.force-cleanup' }>,
  model: OrchestrationReadModel,
  at: string,
) {
  const worktree = requireWorktree(model, command.worktreeId)
  const eligibility = worktreeCleanupEligibility(worktree, references(model, worktree.id))
  if (eligibility.reason !== 'eligible')
    throw worktreeLifecycleErrors.CLEANUP_INELIGIBLE({
      worktreeId: command.worktreeId,
      reason: eligibility.reason,
      internal: { eligibility, ...worktreeFacts(command, worktree) },
    })
  const common = { worktreeId: command.worktreeId, operationId: command.commandId, updatedAt: at }
  if (command.type === 'worktree.force-cleanup')
    return one(command, at, 'worktree.cleanup-requested', {
      ...common,
      mode: 'discard-changes',
      ...command.authorization,
    })
  return one(command, at, 'worktree.cleanup-requested', { ...common, mode: 'safe' })
}

function cleanupResult(
  command: Extract<
    LifecycleCommand,
    { type: 'worktree.cleanup.complete' | 'worktree.cleanup.blocked' | 'worktree.cleanup.fail' }
  >,
  model: OrchestrationReadModel,
  at: string,
) {
  const worktree = model.worktrees.get(command.worktreeId)
  if (!worktree)
    throw worktreeLifecycleErrors.STALE_RESULT({
      worktreeId: command.worktreeId,
      internal: { missing: 'worktree', ...worktreeFacts(command) },
    })
  requireOperation(worktree.lifecycle, command, 'cleanup-requested')
  if (worktree.lifecycle.state !== 'cleanup-requested' || worktree.lifecycle.mode !== command.mode)
    throw worktreeLifecycleErrors.STALE_RESULT({
      worktreeId: command.worktreeId,
      internal: {
        expected: { lifecycleState: 'cleanup-requested', mode: command.mode },
        ...worktreeFacts(command, worktree),
      },
    })
  const common = { worktreeId: command.worktreeId, operationId: command.operationId, updatedAt: at }
  if (command.type === 'worktree.cleanup.complete')
    return one(command, at, 'worktree.removed', { ...common, removedAt: at })
  if (command.type === 'worktree.cleanup.fail')
    return one(command, at, 'worktree.cleanup-failed', {
      ...common,
      mode: command.mode,
      errorCode: command.errorCode,
    })
  return one(command, at, 'worktree.cleanup-blocked', {
    ...common,
    mode: command.mode,
    reason: command.reason,
    changedFileCount: command.changedFileCount,
  })
}

function ownershipCommand(
  command: Extract<
    LifecycleCommand,
    { type: 'worktree.retain' | 'worktree.adopt' | 'worktree.release' | 'worktree.resolve-missing' }
  >,
  model: OrchestrationReadModel,
  at: string,
) {
  const worktree = requireWorktree(model, command.worktreeId)
  const common = { worktreeId: worktree.id, updatedAt: at }
  if (command.type === 'worktree.release') {
    if (worktree.ownership !== 'platform' && worktree.ownership !== 'unclaimed')
      throw worktreeLifecycleErrors.CLEANUP_INELIGIBLE({
        worktreeId: command.worktreeId,
        reason: worktree.ownership,
        internal: worktreeFacts(command, worktree),
      })
    if (references(model, worktree.id).some((session) => !session.deletedAt))
      throw worktreeLifecycleErrors.CLEANUP_INELIGIBLE({
        worktreeId: command.worktreeId,
        reason: 'referenced',
        internal: {
          referenceCount: references(model, worktree.id).filter((one) => !one.deletedAt).length,
          ...worktreeFacts(command, worktree),
        },
      })
    if (
      worktree.lifecycle.state === 'provisioning' ||
      worktree.lifecycle.state === 'cleanup-requested'
    )
      throw worktreeLifecycleErrors.NOT_RETRYABLE({
        worktreeId: command.worktreeId,
        internal: { refused: 'release-while-in-flight', ...worktreeFacts(command, worktree) },
      })
    return one(command, at, 'worktree.released', common)
  }
  if (!command.verified)
    throw worktreeLifecycleErrors.INVALID_PREPARATION({
      worktreeId: command.worktreeId,
      internal: { missing: 'verified-observation', ...worktreeFacts(command, worktree) },
    })
  if (command.type === 'worktree.adopt') {
    if (worktree.ownership !== 'unclaimed' || worktree.lifecycle.state !== 'orphaned')
      throw worktreeLifecycleErrors.NOT_RETRYABLE({
        worktreeId: command.worktreeId,
        internal: {
          expected: { ownership: 'unclaimed', lifecycleState: 'orphaned' },
          ...worktreeFacts(command, worktree),
        },
      })
    return one(command, at, 'worktree.adopted', {
      ...common,
      branch: command.branch,
      headCommit: command.headCommit,
    })
  }
  if (command.type === 'worktree.retain') {
    if (
      worktree.ownership !== 'platform' ||
      !['cleanup-blocked', 'cleanup-failed'].includes(worktree.lifecycle.state)
    )
      throw worktreeLifecycleErrors.NOT_RETRYABLE({
        worktreeId: command.worktreeId,
        internal: {
          expected: {
            ownership: 'platform',
            lifecycleState: ['cleanup-blocked', 'cleanup-failed'],
          },
          ...worktreeFacts(command, worktree),
        },
      })
    return one(command, at, 'worktree.retained', common)
  }
  const eligibility = worktreeCleanupEligibility(worktree, references(model, worktree.id))
  if (!eligibility.canResolveMissing)
    throw worktreeLifecycleErrors.CLEANUP_INELIGIBLE({
      worktreeId: command.worktreeId,
      reason: eligibility.reason,
      internal: { eligibility, ...worktreeFacts(command, worktree) },
    })
  if (
    command.authorization.canonicalPath !== worktree.canonicalPath ||
    command.authorization.registrationGeneration !== worktree.registrationGeneration
  )
    throw worktreeLifecycleErrors.STALE_RESULT({
      worktreeId: command.worktreeId,
      internal: {
        authorizedGeneration: command.authorization.registrationGeneration,
        ...worktreeFacts(command, worktree),
      },
    })
  return one(command, at, 'worktree.removed', {
    ...common,
    operationId: command.commandId,
    removedAt: at,
  })
}

function registerOrphan(
  command: Extract<LifecycleCommand, { type: 'worktree.orphan.register' }>,
  model: OrchestrationReadModel,
  at: string,
) {
  requireProject(model, command.projectId)
  if (!matchesRegistration(command.evidence, { ...command, id: command.worktreeId }))
    throw worktreeLifecycleErrors.INVALID_PREPARATION({
      worktreeId: command.worktreeId,
      internal: { at: command.type, reason: 'registration-evidence' },
    })
  if (model.worktrees.has(command.worktreeId))
    throw worktreeLifecycleErrors.DUPLICATE_ID({
      worktreeId: command.worktreeId,
      internal: {
        collision: 'id',
        ...worktreeFacts(command, model.worktrees.get(command.worktreeId)),
      },
    })
  for (const worktree of model.worktrees.values()) {
    if (worktree.retiredAt || worktree.canonicalPath !== command.canonicalPath) continue
    throw worktreeLifecycleErrors.DUPLICATE_ID({
      worktreeId: command.worktreeId,
      internal: { collision: 'canonicalPath', ...worktreeFacts(command, worktree) },
    })
  }
  return one(command, at, 'worktree.orphan-registered', {
    worktreeId: command.worktreeId,
    projectId: command.projectId,
    canonicalPath: command.canonicalPath,
    path: command.path,
    branch: command.branch,
    headCommit: command.headCommit,
    registrationGeneration: command.registrationGeneration,
    evidence: command.evidence,
    reason: command.reason,
    createdAt: at,
    updatedAt: at,
  })
}

function releaseTurn(
  command: Extract<LifecycleCommand, { type: 'session.worktree.release' }>,
  model: OrchestrationReadModel,
  at: string,
) {
  const session = requireSession(model, command.sessionId)
  const worktree = requireReadyWorktree(model, session.worktreeId)
  const turn = session.latestTurn
  if (
    !turn ||
    turn.turnId !== command.turnId ||
    turn.providerStartState !== 'blocked-on-worktree' ||
    worktree.operationId !== command.operationId
  )
    throw worktreeLifecycleErrors.STALE_RESULT({ worktreeId: worktree.id })
  return one(command, at, 'session.worktree-released', {
    sessionId: session.id,
    worktreeId: worktree.id,
    turnId: turn.turnId,
    operationId: command.operationId,
    updatedAt: at,
  })
}

function withBlockedReferences(
  command: Extract<LifecycleCommand, { worktreeId: string }>,
  model: OrchestrationReadModel,
  at: string,
  events: ReturnType<typeof one>,
) {
  for (const session of references(model, command.worktreeId)) {
    if (session.deletedAt) continue
    events.push(
      event(command, at, 'session.worktree-blocked', {
        sessionId: session.id,
        worktreeId: session.worktreeId,
        turnId: session.latestTurn?.turnId,
        updatedAt: at,
      }),
    )
  }
  return events
}

function references(model: OrchestrationReadModel, worktreeId: string) {
  return [...model.sessions.values()].filter((session) => session.worktreeId === worktreeId)
}

function requireOperation(
  lifecycle: WorktreeLifecycle,
  command: { worktreeId: string; operationId: string },
  state: 'provisioning' | 'cleanup-requested',
) {
  if (lifecycle.state !== state || lifecycle.operationId !== command.operationId)
    throw worktreeLifecycleErrors.STALE_RESULT({
      worktreeId: command.worktreeId,
      internal: {
        expected: { lifecycleState: state, operationId: command.operationId },
        observed: { lifecycleState: lifecycle.state, operationId: operationIdOf(lifecycle) },
      },
    })
}

const ADOPTABLE_LEASE_STATES: ReadonlySet<import('@workspace/contracts').TerminalLease['state']> =
  new Set(['claimed', 'active', 'termination-requested', 'ownership-unknown'])

function terminalLeaseChanged(
  command: Extract<LifecycleCommand, { type: `terminal.lease.${string}` }>,
  model: OrchestrationReadModel,
  at: string,
) {
  const previous = model.terminalLeases.get(command.terminalLeaseId)
  const common = {
    terminalLeaseId: command.terminalLeaseId,
    worktreeId: command.worktreeId,
    runtimeEpoch: command.runtimeEpoch,
    key:
      previous?.key ?? (command.type === 'terminal.lease.request' ? (command.key ?? null) : null),
    createdAt: previous?.createdAt ?? at,
    updatedAt: at,
  }
  if (command.type === 'terminal.lease.request') {
    requireReadyWorktree(model, command.worktreeId)
    if (previous)
      throw worktreeLifecycleErrors.STALE_RESULT({
        worktreeId: command.worktreeId,
        internal: { refused: 'lease-exists', leaseState: previous.state, ...leaseFacts(command) },
      })
    return one(command, at, 'terminal.lease-updated', { ...common, state: 'requested' })
  }
  if (command.type === 'terminal.lease.adopt') return adoptLease(command, previous, common, at)
  if (
    !previous ||
    previous.worktreeId !== command.worktreeId ||
    previous.runtimeEpoch !== command.runtimeEpoch
  )
    throw worktreeLifecycleErrors.STALE_RESULT({
      worktreeId: command.worktreeId,
      internal: {
        observed: previous
          ? { worktreeId: previous.worktreeId, runtimeEpoch: previous.runtimeEpoch }
          : 'absent',
        ...leaseFacts(command),
      },
    })
  const state = terminalLeaseTransition(command, previous.state)
  if (!state)
    throw worktreeLifecycleErrors.STALE_RESULT({
      worktreeId: command.worktreeId,
      internal: { refused: 'transition', leaseState: previous.state, ...leaseFacts(command) },
    })
  return one(command, at, 'terminal.lease-updated', { ...common, state })
}

function adoptLease(
  command: Extract<LifecycleCommand, { type: 'terminal.lease.adopt' }>,
  previous: import('@workspace/contracts').TerminalLease | undefined,
  common: {
    terminalLeaseId: TerminalLeaseId
    worktreeId: WorktreeId
    runtimeEpoch: string
    key: string | null
    createdAt: string
    updatedAt: string
  },
  at: string,
) {
  if (
    !previous ||
    previous.worktreeId !== command.worktreeId ||
    previous.runtimeEpoch !== command.fromRuntimeEpoch
  )
    throw worktreeLifecycleErrors.STALE_RESULT({
      worktreeId: command.worktreeId,
      internal: {
        observed: previous
          ? { worktreeId: previous.worktreeId, runtimeEpoch: previous.runtimeEpoch }
          : 'absent',
        ...leaseFacts(command),
      },
    })
  if (!ADOPTABLE_LEASE_STATES.has(previous.state))
    throw worktreeLifecycleErrors.STALE_RESULT({
      worktreeId: command.worktreeId,
      internal: { refused: 'transition', leaseState: previous.state, ...leaseFacts(command) },
    })
  return one(command, at, 'terminal.lease-updated', { ...common, state: 'active' })
}

function terminalLeaseTransition(
  command: Exclude<
    Extract<LifecycleCommand, { type: `terminal.lease.${string}` }>,
    { type: 'terminal.lease.request' | 'terminal.lease.adopt' }
  >,
  state: import('@workspace/contracts').TerminalLease['state'],
): import('@workspace/contracts').TerminalLease['state'] | null {
  const type = command.type
  if (type === 'terminal.lease.claim' && state === 'requested') return 'claimed'
  if (type === 'terminal.lease.activate' && state === 'claimed') return 'active'
  if (type === 'terminal.lease.terminate' && ['claimed', 'active'].includes(state))
    return 'termination-requested'
  if (type === 'terminal.lease.end') {
    if (state === 'ended') return null
    // A lease of unknown ownership only ends once the host proves the process is gone.
    if (state === 'ownership-unknown') return command.hostConfirmedGone ? 'ended' : null
    return 'ended'
  }
  if (
    type === 'terminal.lease.mark-unknown' &&
    ['claimed', 'active', 'termination-requested'].includes(state)
  )
    return 'ownership-unknown'
  return null
}

function operationIdOf(lifecycle: WorktreeLifecycle) {
  return 'operationId' in lifecycle ? lifecycle.operationId : undefined
}

function leaseFacts(command: { type: string; terminalLeaseId: string; runtimeEpoch: string }) {
  return {
    commandType: command.type,
    terminalLeaseId: command.terminalLeaseId,
    runtimeEpoch: command.runtimeEpoch,
  }
}
