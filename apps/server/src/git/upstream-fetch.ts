import { QueryClient } from '@tanstack/query-core'
import { nodeErrorCode } from '@workspace/contracts'
import { stat } from 'node:fs/promises'
import path from 'node:path'

import { operatorErrorSummary, recordProcessWarning } from '../observability'

export const UPSTREAM_FETCH_INTERVAL_MS = 15_000
const UPSTREAM_FETCH_FAILURE_COOLDOWN_MS = 5_000
const STATUS_UPSTREAM_PREFIX = '# branch.upstream '

export type UpstreamFetcher = (
  rootAbsolutePath: string,
  remote: string,
  signal?: AbortSignal,
) => Promise<boolean | void>

type UpstreamFetchSchedulerOptions = {
  failureCooldownMs?: number
  intervalMs?: number
  repositoryIdentity?: (rootAbsolutePath: string) => Promise<readonly string[] | null>
  resolveCommonDir: (rootAbsolutePath: string) => Promise<string>
  runFetch: UpstreamFetcher
}

/**
 * Keeps upstream ahead/behind counts fresh without hammering the network:
 * every status read schedules a background `git fetch <remote>` that runs at
 * most once per interval per (git common dir, remote). Worktrees share a
 * common dir, so they share one fetch budget. A failed fetch shortens the
 * window to the failure cooldown so a flaky remote retries sooner.
 */
export class UpstreamFetchScheduler {
  private readonly lookups = new QueryClient()
  private readonly nextFetchByKey = new Map<string, number>()
  private readonly failureCooldownMs: number
  private readonly intervalMs: number
  private readonly resolveCommonDir: (rootAbsolutePath: string) => Promise<string>
  private readonly runFetch: UpstreamFetcher
  private readonly repositoryIdentity: (
    rootAbsolutePath: string,
  ) => Promise<readonly string[] | null>

  constructor(options: UpstreamFetchSchedulerOptions) {
    this.failureCooldownMs = options.failureCooldownMs ?? UPSTREAM_FETCH_FAILURE_COOLDOWN_MS
    this.intervalMs = options.intervalMs ?? UPSTREAM_FETCH_INTERVAL_MS
    this.resolveCommonDir = options.resolveCommonDir
    this.runFetch = options.runFetch
    this.repositoryIdentity = options.repositoryIdentity ?? repositoryIdentity
  }

  /** Never rejects. Returns true after a successful fetch in this call. */
  async schedule(
    rootAbsolutePath: string,
    statusOutput: string,
    signal?: AbortSignal,
    runFetch = this.runFetch,
  ) {
    const remote = parseUpstreamRemote(statusOutput)
    if (!remote || signal?.aborted) return false

    const commonDir = await this.commonDir(rootAbsolutePath)
    if (!commonDir || signal?.aborted) return false

    const key = `${commonDir}\u0000${remote}`
    if (Date.now() < (this.nextFetchByKey.get(key) ?? 0)) return false
    this.nextFetchByKey.set(key, Infinity)
    let cooldown = this.intervalMs
    try {
      return (await runFetch(rootAbsolutePath, remote, signal)) !== false
    } catch (error) {
      cooldown = this.failureCooldownMs
      if (signal?.aborted) return false
      recordProcessWarning('git.upstream_fetch.failed', {
        area: 'git',
        error: operatorErrorSummary(error),
        operation: 'upstream_fetch',
        remote,
        root: rootAbsolutePath,
      })
      return false
    } finally {
      this.nextFetchByKey.set(key, Date.now() + cooldown)
    }
  }

  private async commonDir(rootAbsolutePath: string) {
    try {
      const identity = await this.repositoryIdentity(rootAbsolutePath)
      return await this.lookups.query({
        queryKey: ['git', 'common-directory', rootAbsolutePath].concat(identity ?? []),
        queryFn: () => this.resolveCommonDir(rootAbsolutePath),
        staleTime: identity === null ? 0 : 'static',
        gcTime: 60_000,
        networkMode: 'always',
        retry: false,
      })
    } catch (error) {
      recordProcessWarning('git.upstream_fetch.common_dir_failed', {
        area: 'git',
        error: operatorErrorSummary(error),
        operation: 'upstream_fetch',
        root: rootAbsolutePath,
      })
      return null
    }
  }
}

async function repositoryIdentity(root: string): Promise<readonly string[] | null> {
  const [directory, git] = await Promise.all([
    stat(root, { bigint: true }),
    stat(path.join(root, '.git'), { bigint: true }).catch((error: unknown) => {
      if (nodeErrorCode(error) === 'ENOENT') return null
      throw error
    }),
  ])
  // External GIT_DIR/core.worktree metadata has no local identity; ask Git on each status read.
  if (git === null) return null
  return [
    `${directory.dev}:${directory.ino}:${directory.birthtimeNs}`,
    `${git.dev}:${git.ino}:${git.birthtimeNs}`,
    git.isFile() ? `${git.mtimeNs}:${git.ctimeNs}:${git.size}` : '',
  ]
}

export function parseUpstreamRemote(statusOutput: string) {
  for (const record of statusOutput.split('\0')) {
    if (!record.startsWith(STATUS_UPSTREAM_PREFIX)) continue

    const upstream = record.slice(STATUS_UPSTREAM_PREFIX.length)
    const separatorIndex = upstream.indexOf('/')
    if (separatorIndex <= 0) return null

    return upstream.slice(0, separatorIndex)
  }

  return null
}
