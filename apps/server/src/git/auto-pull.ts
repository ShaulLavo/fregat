import {
  errorMessage,
  type GitAutoPullSkipReason,
  type GitAutoPullState,
  nodeErrorCode,
} from '@workspace/contracts'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { recordProcessInfo, recordProcessWarning } from '../observability'
import type { SettingsStore } from '../settings/store'
import { checkoutNeedsFilters } from './checkout-filters'
import { gitErrorMessage } from './command'
import { parseRepositoryInfo } from './status'
import { parseUpstreamRemote, type UpstreamFetcher } from './upstream-fetch'
import type { GitProcessInput } from './utils/process'

/** Whether automatic pull is on for the checkout at this absolute root. */
export type AutoPullPolicy = (rootAbsolutePath: string) => Promise<boolean>

/** Only registered project checkouts pull; the project override wins over the machine default. */
export async function autoPullEnabled(
  settings: Pick<SettingsStore, 'snapshot'>,
  projectId: () => Promise<string | null>,
) {
  const enabled = autoPullProjectPolicy(settings)
  if (!enabled) return false
  const id = await projectId()
  return id !== null && enabled(id)
}

export function autoPullProjectPolicy(settings: Pick<SettingsStore, 'snapshot'>) {
  const values = settings.snapshot().values
  const overrides = values['git.projectAutoPull']
  if (!values['git.autoPull'] && !Object.values(overrides).includes(true)) return null
  return (id: string) => overrides[id] ?? values['git.autoPull']
}

type Run = (
  root: string,
  args: readonly string[],
  options?: Pick<GitProcessInput, 'signal' | 'autoPullWrite' | 'input'> & {
    allowFailure?: boolean
  },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>

const FAILURE_COOLDOWN_MS = 60_000
const STATUS_UPSTREAM_PREFIX = '# branch.upstream '
const CHECKOUT_STATUS_ARGS = ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']

type Assessment =
  | GitAutoPullState
  | { state: 'eligible'; behind: number; branch: string; upstream: string }
type DefaultTracking = {
  branch: string
  upstream: string
  remote: string
  ahead: number
  behind: number
}

export class AutoPull {
  private readonly pulling = new Set<string>()
  private readonly failures = new Map<string, { at: number; message: string }>()
  private readonly policy: AutoPullPolicy
  private readonly run: Run
  private readonly now: () => number
  private readonly withLane: <T>(
    root: string,
    action: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>
  private readonly onSettled: (root: string) => void

  constructor(options: {
    policy: AutoPullPolicy
    withLane: AutoPull['withLane']
    run: Run
    now?: () => number
    onSettled: (root: string) => void
  }) {
    this.withLane = options.withLane
    this.policy = options.policy
    this.run = options.run
    this.now = options.now ?? Date.now
    this.onSettled = options.onSettled
  }

  private enabled(root: string) {
    return this.policy(root).catch(() => false)
  }

  async status(
    root: string,
    statusOutput: string,
    hasChanges: () => Promise<boolean>,
  ): Promise<GitAutoPullState | null> {
    if (!(await this.enabled(root))) return null
    const active = this.activeState(root)
    if (active) return active
    const tracking = await this.defaultTracking(root, statusOutput)
    if ('state' in tracking) return tracking
    if (await this.hasWriteHooks(root)) return skip('hooks', tracking.branch)
    const assessment = await assessCheckout(tracking, hasChanges)
    if (assessment.state !== 'eligible') return assessment
    if (await this.checkoutNeedsFilters(root, `refs/remotes/${tracking.upstream}`))
      return skip('filters', tracking.branch)
    return { state: 'waiting' }
  }

  async maintain(
    root: string,
    options: {
      isCheckout: () => Promise<boolean>
      fetch: (status: string, runFetch: UpstreamFetcher) => Promise<boolean>
      signal?: AbortSignal
    },
  ) {
    const { signal } = options
    if (signal?.aborted || !(await this.enabled(root)) || !(await options.isCheckout())) return
    try {
      const { stdout } = await this.run(root, CHECKOUT_STATUS_ARGS, { signal })
      const tracking = await this.defaultTracking(root, stdout, signal)
      if ('state' in tracking || (await this.hasWriteHooks(root, signal))) return
      await this.update(root, stdout, tracking, signal)
      if (signal?.aborted || !(await this.enabled(root))) return
      const refreshed = await options.fetch(stdout, () =>
        this.refreshUpstream(root, tracking, signal),
      )
      if (!refreshed) return
      const fetched = await this.run(root, CHECKOUT_STATUS_ARGS, { signal })
      const updated = await this.defaultTracking(root, fetched.stdout, signal)
      if ('state' in updated) return
      await this.update(root, fetched.stdout, updated, signal)
    } catch (error) {
      if (!signal?.aborted) throw error
    }
  }

  private async refreshUpstream(
    root: string,
    { branch, upstream, remote }: DefaultTracking,
    signal?: AbortSignal,
  ) {
    const trackingRef = `refs/remotes/${upstream}`
    const previous = await this.run(root, ['rev-parse', '--verify', trackingRef], { signal })
    const config = await this.run(root, ['config', '--get', `branch.${branch}.merge`], { signal })
    const source = config.stdout.trim()
    const listing = await this.run(root, ['ls-remote', '--refs', remote, source], { signal })
    const [next, matchedRef] = listing.stdout.trimEnd().split('\t')
    if (matchedRef !== source || !next || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(next))
      return false
    if (next === previous.stdout.trim()) return false

    // The cancellable transport writes objects only. A local ref write runs under the lane.
    await this.run(
      root,
      [
        'fetch',
        '--no-write-fetch-head',
        '--no-auto-maintenance',
        '--no-write-commit-graph',
        '--no-tags',
        '--no-prune',
        '--no-recurse-submodules',
        '--refmap=',
        remote,
        next,
      ],
      { signal },
    )
    return this.withLane(
      root,
      () => this.publishUpstream(root, trackingRef, next, previous.stdout.trim(), signal),
      signal,
    )
  }

  private async publishUpstream(
    root: string,
    ref: string,
    next: string,
    previous: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted()
    if (await hasGitHook(this.run, root, 'reference-transaction', signal)) return false
    await this.run(root, ['update-ref', '-m', 'fetch: auto-pull', ref, next, previous], {
      signal,
      autoPullWrite: 'tracking-ref',
    })
    return true
  }

  private async update(
    root: string,
    statusOutput: string,
    tracking: DefaultTracking,
    signal?: AbortSignal,
  ) {
    const assessment = await assessCheckout(tracking, async () => hasChanges(statusOutput))
    if (signal?.aborted || assessment.state !== 'eligible' || this.activeState(root)) return
    this.pulling.add(root)
    await this.pull(root, assessment, signal)
  }

  private activeState(root: string): GitAutoPullState | null {
    if (this.pulling.has(root)) return { state: 'pulling' }
    const failure = this.failures.get(root)
    if (failure && this.now() - failure.at < FAILURE_COOLDOWN_MS)
      return { state: 'failed', message: failure.message }
    return null
  }

  private async defaultTracking(root: string, status: string, signal?: AbortSignal) {
    const { branch, ahead, behind } = parseRepositoryInfo(status, '')
    if (!branch) return skip('detached')
    const upstream = upstreamRef(status)
    const remote = parseUpstreamRemote(status)
    if (!upstream || !remote) return skip('no-upstream')
    const defaultRef = await this.remoteDefault(root, remote, signal)
    if (!defaultRef) return skip('no-default-branch')
    if (upstream !== defaultRef || upstream !== `${remote}/${branch}`)
      return skip('other-branch', defaultRef.slice(remote.length + 1))
    return { branch, upstream, remote, ahead, behind }
  }

  private async hasWriteHooks(root: string, signal?: AbortSignal) {
    const hooks = await Promise.all([
      hasGitHook(this.run, root, 'reference-transaction', signal),
      hasGitHook(this.run, root, 'post-index-change', signal),
    ])
    return hooks.includes(true)
  }

  private checkoutNeedsFilters(root: string, target: string, signal?: AbortSignal) {
    return checkoutNeedsFilters(
      (args, options) => this.run(root, args, { ...options, signal }),
      target,
    )
  }

  private async remoteDefault(root: string, remote: string, signal?: AbortSignal) {
    const result = await this.run(root, ['rev-parse', '--abbrev-ref', `${remote}/HEAD`], {
      allowFailure: true,
      signal,
    })
    const ref = result.stdout.trim()
    return result.exitCode === 0 && ref.startsWith(`${remote}/`) ? ref : null
  }

  private async pullCurrent(root: string, branch: string, upstream: string, signal?: AbortSignal) {
    if (signal?.aborted) return null
    if (!(await this.policy(root))) return null
    const status = await this.run(root, CHECKOUT_STATUS_ARGS, { signal })
    const info = parseRepositoryInfo(status.stdout, '')
    if (info.branch !== branch || upstreamRef(status.stdout) !== upstream) return null
    const remote = parseUpstreamRemote(status.stdout)
    if (!remote || (await this.remoteDefault(root, remote, signal)) !== upstream) return null
    if (info.ahead > 0 || info.behind === 0) return null
    if (hasChanges(status.stdout)) return null
    const target = await this.run(root, ['rev-parse', '--verify', `refs/remotes/${upstream}`], {
      signal,
    })
    const commit = target.stdout.trim()
    if (await this.checkoutNeedsFilters(root, commit, signal)) return null
    if (signal?.aborted || (await this.hasWriteHooks(root, signal))) return null
    return this.run(
      root,
      [
        '-c',
        'maintenance.auto=false',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'submodule.recurse=false',
        'merge',
        '--ff-only',
        '--no-autostash',
        '--no-squash',
        '--no-stat',
        '--no-overwrite-ignore',
        commit,
      ],
      { allowFailure: true, signal, autoPullWrite: 'fast-forward' },
    )
  }

  private async pull(
    root: string,
    { behind, branch, upstream }: Extract<Assessment, { state: 'eligible' }>,
    signal?: AbortSignal,
  ) {
    const startedAt = this.now()
    try {
      const result = await this.withLane(
        root,
        () => this.pullCurrent(root, branch, upstream, signal),
        signal,
      )
      if (!result) return
      if (result.exitCode !== 0) {
        const message = gitErrorMessage(result)
        this.failures.set(root, { at: this.now(), message })
        recordProcessWarning('git.auto_pull.failed', {
          area: 'git',
          root,
          behind,
          exitCode: result.exitCode,
          durationMs: this.now() - startedAt,
        })
        return
      }
      this.failures.delete(root)
      recordProcessInfo('git.auto_pull.pulled', {
        area: 'git',
        root,
        behind,
        durationMs: this.now() - startedAt,
      })
    } catch (error) {
      if (signal?.aborted) return
      this.failures.set(root, { at: this.now(), message: errorMessage(error) })
      recordProcessWarning('git.auto_pull.failed', { area: 'git', root, behind, error })
    } finally {
      this.pulling.delete(root)
      this.onSettled(root)
    }
  }
}

async function assessCheckout(
  { branch, upstream, ahead, behind }: DefaultTracking,
  isDirty: () => Promise<boolean>,
): Promise<Assessment> {
  if (ahead > 0 && behind > 0) return skip('diverged', branch)
  if (ahead > 0) return skip('ahead', branch)
  if (behind === 0) return { state: 'current' }
  if (await isDirty()) return skip('changes', branch)
  return { state: 'eligible', behind, branch, upstream }
}

export async function hasGitHook(
  run: Run,
  root: string,
  hook: 'reference-transaction' | 'post-index-change',
  signal?: AbortSignal,
) {
  const options = { allowFailure: true, signal }
  const listed = await run(root, ['hook', 'list', '-z', hook], options)
  if (listed.exitCode === 0) return true
  if (listed.exitCode !== 1 && listed.exitCode !== 129) return true

  // Older Git versions can only discover executable files in the hooks path.
  const legacy = await run(root, ['rev-parse', '--git-path', `hooks/${hook}`], options)
  if (legacy.exitCode !== 0) return true
  return access(path.resolve(root, legacy.stdout.replace(/\r?\n$/, '')), constants.X_OK).then(
    () => true,
    (error: unknown) => !['EACCES', 'ENOENT', 'ENOTDIR'].includes(nodeErrorCode(error) ?? ''),
  )
}

function hasChanges(statusOutput: string) {
  return statusOutput.split('\0').some((line) => line && !line.startsWith('#'))
}

function skip(reason: GitAutoPullSkipReason, defaultBranch: string | null = null) {
  return { state: 'skipped', reason, defaultBranch } as const
}

function upstreamRef(statusOutput: string) {
  for (const record of statusOutput.split('\0')) {
    if (record.startsWith(STATUS_UPSTREAM_PREFIX))
      return record.slice(STATUS_UPSTREAM_PREFIX.length)
  }
  return null
}
