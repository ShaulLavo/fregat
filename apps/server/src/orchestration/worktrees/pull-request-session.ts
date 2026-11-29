import {
  pullRequestReferenceRepository,
  sessionCreateCommandSchema,
  type CommandId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationWorktree,
  type SessionId,
  type WorktreeId,
} from '@workspace/contracts'
import * as v from 'valibot'
import { remoteHost, remoteRepositoryPath } from '../../git/forges/detect'
import { gitCommonDirectory, withGitRepositoryLane } from '../../git/repository-lane'
import type { GitService } from '../../git/service'
import { sessionDomainErrors } from '../structured-errors'
import type { WorktreeCommandPreparation } from './worktree-command-preparation'

export async function commitPullRequestSession(input: {
  git: GitService
  preparation: WorktreeCommandPreparation
  base: OrchestrationWorktree
  number: number
  reference: string
  modelSelection: ModelSelection
  worktreeId: WorktreeId
  sessionId: SessionId
  operationId: CommandId
  signal?: AbortSignal
  hasReceipt: () => boolean
  commit: (command: Extract<OrchestrationCommand, { type: 'session.create' }>) => Promise<void>
}) {
  const { git, base, number, signal } = input
  const common = await gitCommonDirectory(await git.repositoryRunner(base.canonicalPath))
  await withGitRepositoryLane(common, async () => {
    if (input.hasReceipt()) return
    signal?.throwIfAborted()
    const { detail, remoteName, remoteUrl } = await git.resolvePullRequest(base.path, number)
    requireSameRepository(input.reference, remoteUrl)
    signal?.throwIfAborted()
    const branch = `pr/${number}`
    await git.fetchPullRequestHead({
      path: base.path,
      remote: detail.headSource?.url ?? remoteName,
      expectedCommit: detail.headSource?.commit,
      ref: detail.headFetchRef,
      branch,
    })
    const worktreeTarget = {
      kind: 'new' as const,
      worktreeId: input.worktreeId,
      baseWorktreeId: base.id,
      baseBranch: branch,
      skipSetup: detail.crossRepository,
    }
    const session = v.parse(sessionCreateCommandSchema, {
      type: 'session.create',
      commandId: input.operationId,
      sessionId: input.sessionId,
      title: `#${number} ${detail.title}`.slice(0, 200),
      worktreeTarget,
      modelSelection: input.modelSelection,
    })
    const worktreeProvisioning = await input.preparation.prepareCreation(worktreeTarget, {
      association: {
        status: 'found',
        number,
        title: detail.title,
        url: detail.url,
        state: detail.state,
        draft: detail.draft,
        closedAt: detail.closedAt ?? null,
        identity: { remoteUrl, number },
      },
      tracking: detail.crossRepository ? null : { remote: remoteName, branch: detail.headRefName },
    })
    await input.commit({ ...session, worktreeProvisioning })
  })
}

function requireSameRepository(reference: string, remoteUrl: string) {
  const named = pullRequestReferenceRepository(reference)
  if (!named) return
  const host = remoteHost(remoteUrl)
  const path = remoteRepositoryPath(remoteUrl)?.toLowerCase()
  if (named.host === host && named.path === path) return
  throw sessionDomainErrors.PULL_REQUEST_OTHER_REPOSITORY({
    repository: named.path,
    internal: {
      referenceHost: named.host,
      remoteHost: host,
      remotePathMatches: named.path === path,
    },
  })
}
