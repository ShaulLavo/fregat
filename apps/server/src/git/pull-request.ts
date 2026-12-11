import type {
  GitForge,
  GitForgeKind,
  GitPublishRequest,
  GitPullRequest,
  GitPullRequestActivity,
  GitPullRequestComments,
  GitPullRequestCommentResult,
  GitPullRequestReviewInput,
  GitPullRequestReviewResult,
  GitPullRequestCreateResult,
  GitPullRequestSupport,
} from '@workspace/contracts'

import { detectForge } from './forges/detect'
import { forgeProvider, resolveForgeContext } from './forges/registry'
import type { CreatedRepository, ForgeContext, RunProcess } from './forges/types'
import { gitPullRequestErrors } from './utils/pull-request-errors'
import { runBoundedProcess } from './utils/process'
import { FsError } from '../fs/errors'
import type { GitRepositoryRunner } from './service'
import { nonEmptyText } from '@workspace/utils/strings'

/** A pull request checkout pushes to its differently named upstream. */
export const PUSH_TO_UPSTREAM_KEY = 'platformPushToUpstream'

export async function trackRemoteBranch(
  runner: GitRepositoryRunner,
  input: { remote: string; branch: string; localBranch: string },
) {
  const ref = `refs/heads/${input.branch}`
  try {
    await runner.run(['fetch', '--', input.remote, ref])
  } catch (error) {
    if (!(error instanceof FsError) || error.code !== 'GIT_COMMAND_FAILED') throw error
    const remote = await runner.run(
      ['ls-remote', '--exit-code', '--refs', '--', input.remote, ref],
      { allowFailure: true },
    )
    if (remote.exitCode === 2) return { kind: 'missing' as const, error }
    throw error
  }
  await runner.run([
    'branch',
    `--set-upstream-to=${input.remote}/${input.branch}`,
    '--',
    input.localBranch,
  ])
  await runner.run(['config', `branch.${input.localBranch}.${PUSH_TO_UPSTREAM_KEY}`, 'true'])
  return { kind: 'tracked' as const }
}

/**
 * Whether a forge CLI works here changes when someone installs it or signs in, not between two
 * renders of a header. Caching the verdict keeps the probe processes off every read; the window
 * is short enough that signing in shows up on the next poll.
 */
const SUPPORT_CACHE_TTL_MS = 60_000

const supportByRemote = new Map<string, { at: number; support: GitPullRequestSupport }>()

export type ForgeBoundaries = { run?: RunProcess; fetch?: typeof fetch }
type Boundaries = ForgeBoundaries

type Supported =
  | { support: Exclude<GitPullRequestSupport, 'ready'>; forge: GitForge | null; context: null }
  | { support: 'ready'; forge: GitForge; context: ForgeContext }

export async function readPullRequest(
  input: { branch: string; cwd: string },
  boundaries: Boundaries = {},
): Promise<{
  pullRequest: GitPullRequest | null
  support: GitPullRequestSupport
  forge: GitForge | null
}> {
  const supported = await supportedContext(input.cwd, boundaries)
  if (!supported.context)
    return { pullRequest: null, support: supported.support, forge: supported.forge }
  const found = await openPullRequest(supported.context, input.branch)
  if (found === undefined)
    throw gitPullRequestErrors.PULL_REQUEST_LOOKUP_LIMIT({
      internal: { forge: supported.forge.kind, state: 'open' },
    })
  return { pullRequest: found, support: 'ready', forge: supported.forge }
}

/** The branch's open pull request, null when proven absent, undefined when unknown. */
async function openPullRequest(context: ForgeContext, branch: string) {
  const found = await forgeProvider(context.forge.kind).pullRequests(context, {
    branches: [branch],
    state: 'open',
  })
  return found.has(branch) ? (found.get(branch) ?? null) : undefined
}

export type BranchPullRequests =
  | { kind: 'unsupported'; support: Exclude<GitPullRequestSupport, 'ready'> }
  /** Per branch: its newest pull request in any state, null when proven absent, missing when unknown. */
  | { kind: 'ready'; pullRequests: ReadonlyMap<string, GitPullRequest | null> }

/**
 * The newest pull request of each branch in one repository. GitHub answers every branch in one
 * GraphQL request; the other forges pay one request per branch. Throws on any failed read: a
 * lookup that did not complete never becomes "no pull request".
 */
export async function readBranchPullRequests(
  input: { cwd: string; branches: readonly string[] },
  boundaries: Boundaries = {},
): Promise<BranchPullRequests> {
  const supported = await supportedContext(input.cwd, boundaries)
  if (!supported.context) return { kind: 'unsupported', support: supported.support }
  const pullRequests = await forgeProvider(supported.forge.kind).pullRequests(supported.context, {
    branches: input.branches,
    state: 'all',
  })
  return { kind: 'ready', pullRequests }
}

export async function createPullRequest(
  input: {
    base?: string
    body?: string
    branch: string
    cwd: string
    draft?: boolean
    title: string
  },
  boundaries: Boundaries = {},
): Promise<GitPullRequestCreateResult> {
  const supported = await supportedContext(input.cwd, boundaries)
  if (!supported.context) return { kind: 'unsupported', support: supported.support }
  // A branch carries at most one open pull request, so the honest answer to a
  // second request is the first one — not a second call the forge will reject.
  // An unknown answer still creates: the forge refuses a duplicate itself.
  const existing = await openPullRequest(supported.context, input.branch)
  if (existing) return { kind: 'exists', pullRequest: existing }
  await forgeProvider(supported.forge.kind).createPullRequest(supported.context, {
    branch: input.branch,
    title: input.title,
    body: input.body ?? '',
    draft: input.draft ?? false,
    ...(input.base ? { base: input.base } : {}),
  })

  // Not every forge prints the new pull request; reading the branch back gives one shape.
  const created = await readPullRequest({ branch: input.branch, cwd: input.cwd }, boundaries)
  if (!created.pullRequest)
    throw gitPullRequestErrors.PULL_REQUEST_CREATE_FAILED({
      branch: input.branch,
      forge: supported.forge.name,
      internal: { at: 'read-back' },
    })
  return { kind: 'created', pullRequest: created.pullRequest }
}

async function supportedContext(
  cwd: string,
  boundaries: Boundaries,
  remoteUrl?: string,
): Promise<Supported> {
  const context = await resolveForgeContext({
    cwd,
    remoteUrl,
    run: boundaries.run ?? runBoundedProcess,
    fetch: boundaries.fetch ?? fetch,
  })
  if (!context) return { support: 'no-forge', forge: null, context: null }
  const support = await cachedSupport(context)
  if (support !== 'ready') return { support, forge: context.forge, context: null }
  return { support, forge: context.forge, context }
}

async function cachedSupport(context: ForgeContext) {
  const key = JSON.stringify([
    context.cwd,
    context.forge.kind,
    context.forge.host,
    context.remoteUrl,
  ])
  const cached = supportByRemote.get(key)
  if (cached && Date.now() - cached.at < SUPPORT_CACHE_TTL_MS) return cached.support
  const support = await forgeProvider(context.forge.kind).support(context)
  supportByRemote.set(key, { at: Date.now(), support })
  return support
}

const PUBLIC_HOSTS: Record<GitForgeKind, string> = {
  github: 'github.com',
  gitlab: 'gitlab.com',
  forgejo: 'codeberg.org',
  'azure-devops': 'dev.azure.com',
  bitbucket: 'bitbucket.org',
}

const SUPPORT_REASONS = {
  'cli-missing': 'its command-line tool is not installed',
  unauthenticated: 'nobody is signed in',
} as const

/** Creates the repository a publish names, on the forge the user chose. */
export async function createForgeRepository(
  request: Pick<GitPublishRequest, 'forge' | 'host' | 'repository' | 'visibility'>,
  cwd: string,
  boundaries: Boundaries = {},
): Promise<CreatedRepository> {
  const host = nonEmptyText(request.host)?.toLowerCase() ?? PUBLIC_HOSTS[request.forge]
  const forge = publishForge(request.forge, host)
  const context: ForgeContext = {
    cwd,
    forge,
    remoteUrl: '',
    remoteName: '',
    repository: request.repository.trim().replace(/^\/+|\/+$/g, ''),
    run: boundaries.run ?? runBoundedProcess,
    fetch: boundaries.fetch ?? fetch,
  }
  const provider = forgeProvider(request.forge)
  const support = await provider.support(context)
  if (support !== 'ready')
    throw gitPullRequestErrors.FORGE_NOT_READY({
      forge: context.forge.name,
      reason: SUPPORT_REASONS[support],
      internal: { support },
    })
  return provider.createRepository(context, request.visibility)
}

/** A pull request by reference, from the forge a checkout's remote names, with its remote. */
export async function resolvePullRequest(
  input: { cwd: string; number: number; remoteUrl?: string },
  boundaries: Boundaries = {},
) {
  const supported = await supportedContext(input.cwd, boundaries, input.remoteUrl)
  if (!supported.context) throw forgeNotReady(supported)
  const detail = await forgeProvider(supported.forge.kind).getPullRequest(
    supported.context,
    input.number,
  )
  return {
    detail,
    forge: supported.forge,
    remoteName: supported.context.remoteName,
    remoteUrl: supported.context.remoteUrl,
  }
}

function forgeNotReady(supported: Extract<Supported, { context: null }>) {
  return gitPullRequestErrors.FORGE_NOT_READY({
    forge: supported.forge?.name ?? 'This repository',
    reason:
      supported.support === 'no-forge'
        ? 'no remote points at a known forge'
        : SUPPORT_REASONS[supported.support],
    internal: { support: supported.support },
  })
}

function publishForge(kind: GitForgeKind, host: string): GitForge {
  const detected = detectForge(`https://${host}/`)
  const hostname = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)
  const mismatch = detected && detected.kind !== kind
  const unsupported =
    (kind === 'bitbucket' && host !== 'bitbucket.org') ||
    (kind === 'azure-devops' && detected?.kind !== kind)
  if (!hostname || mismatch || unsupported)
    throw gitPullRequestErrors.FORGE_HOST_INVALID({ internal: { forge: kind } })
  return detected ?? { kind, name: host, host }
}

export async function readPullRequestsByNumber(
  input: { cwd: string; remoteUrl: string; numbers: readonly number[] },
  boundaries: Boundaries = {},
): Promise<ReadonlyMap<number, GitPullRequest>> {
  const supported = await supportedContext(input.cwd, boundaries, input.remoteUrl)
  if (!supported.context) throw forgeNotReady(supported)
  const context = supported.context
  const provider = forgeProvider(context.forge.kind)
  if (provider.pullRequestsByNumber) {
    const found = await provider.pullRequestsByNumber(context, input.numbers)
    if (input.numbers.every((number) => found.has(number))) return found
    throw gitPullRequestErrors.PULL_REQUEST_RESPONSE_INVALID({
      forge: context.forge.name,
      internal: { at: 'missing-pinned-pull-request' },
    })
  }
  const found = new Map<number, GitPullRequest>()
  for (const number of new Set(input.numbers))
    found.set(number, await provider.getPullRequest(context, number))
  return found
}

export async function readPullRequestComments(
  input: { cwd: string; number: number },
  boundaries: Boundaries = {},
): Promise<GitPullRequestComments> {
  const supported = await supportedContext(input.cwd, boundaries)
  if (!supported.context) throw forgeNotReady(supported)
  const provider = forgeProvider(supported.forge.kind)
  const comment = provider.discussion.write
  const review = provider.review
  return {
    kind: 'ready',
    forge: supported.forge,
    ...(await provider.discussion.read(supported.context, input.number)),
    comment: comment.kind === 'supported' ? { kind: 'supported' } : comment,
    review: review.kind === 'supported' ? { kind: 'supported', verdicts: review.verdicts } : review,
  }
}

export async function postPullRequestComment(
  input: { cwd: string; number: number; body: string },
  boundaries: Boundaries = {},
): Promise<GitPullRequestCommentResult> {
  const supported = await supportedContext(input.cwd, boundaries)
  if (!supported.context) throw forgeNotReady(supported)
  const discussion = forgeProvider(supported.forge.kind).discussion.write
  if (discussion.kind === 'unsupported') return { ...discussion, forge: supported.forge }
  await discussion.post(supported.context, input.number, input.body)
  return { kind: 'posted' }
}

export async function submitPullRequestReview(
  input: { cwd: string; number: number } & GitPullRequestReviewInput,
  boundaries: Boundaries = {},
): Promise<GitPullRequestReviewResult> {
  const supported = await supportedContext(input.cwd, boundaries)
  if (!supported.context) throw forgeNotReady(supported)
  const review = forgeProvider(supported.forge.kind).review
  if (review.kind === 'unsupported') return { ...review, forge: supported.forge }
  if (!review.verdicts.includes(input.verdict))
    return {
      kind: 'unsupported',
      forge: supported.forge,
      reason: 'Choose a review verdict available for this Git host.',
    }
  await review.submit(supported.context, input.number, input)
  return { kind: 'submitted', verdict: input.verdict }
}

export async function readPullRequestActivity(
  input: { cwd: string; number: number },
  boundaries: Boundaries = {},
): Promise<GitPullRequestActivity> {
  const supported = await supportedContext(input.cwd, boundaries)
  if (!supported.context) throw forgeNotReady(supported)
  return {
    kind: 'ready',
    forge: supported.forge,
    ...(await forgeProvider(supported.forge.kind).activity(supported.context, input.number)),
  }
}
