import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import * as v from 'valibot'

import { hostPaths, PROTOCOL_VERSION, terminalHostErrors, type HostPaths } from './protocol'

const identitySchema = v.object({
  hostPid: v.pipe(v.number(), v.integer(), v.minValue(2)),
  processStart: v.string(),
  protocolVersion: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
})
export type HostIdentity = v.InferOutput<typeof identitySchema>

/** Kernel start ticks disambiguate reused Linux pids; ps supplies the macOS fallback. */
export function processStart(pid: number): string | null {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null
    }
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return result.status === 0 ? result.stdout.toString().trim() || null : null
  } catch {
    return null
  }
}

export function readHostIdentity(manifest: string): HostIdentity | null {
  try {
    const parsed = v.safeParse(identitySchema, JSON.parse(readFileSync(manifest, 'utf8')))
    return parsed.success ? parsed.output : null
  } catch {
    return null
  }
}

export function hostIdentityMatches(identity: HostIdentity) {
  return processStart(identity.hostPid) === identity.processStart
}

/** Test/desktop teardown must wait for the host's own shell cleanup before deleting its home. */
export async function stopTerminalHost(stateRoot: string, env: NodeJS.ProcessEnv = process.env) {
  await stopHostByPaths(hostPaths(stateRoot, env))
}

function outdatedSocketPaths(directory: string): string[] {
  const outdated: string[] = []
  for (let version = 1; version < PROTOCOL_VERSION; version += 1) {
    outdated.push(path.join(directory, `v${version}.sock`))
  }
  return outdated
}

function isOutdatedHostIdentity(identity: HostIdentity, paths: HostPaths): boolean {
  if (identity.protocolVersion !== undefined) return identity.protocolVersion < PROTOCOL_VERSION
  return outdatedSocketPaths(paths.directory).some((socketPath) => existsSync(socketPath))
}

async function stopHostByPaths(paths: HostPaths): Promise<boolean> {
  const identity = readHostIdentity(paths.manifest)
  if (!identity || !hostIdentityMatches(identity)) return false
  try {
    process.kill(identity.hostPid, 'SIGTERM')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return true
    throw error
  }
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (!hostIdentityMatches(identity)) return true
    await delay(25)
  }
  throw terminalHostErrors.HOST_UNREACHABLE({
    internal: { reason: 'shutdown-timeout', hostPid: identity.hostPid },
  })
}

/**
 * Stops a retained pre-v3 terminal host holding the shared state-root lock so a rolling upgrade
 * to a newer host protocol can acquire the lock and bind its versioned socket cleanly.
 */
export async function stopOutdatedTerminalHostForPaths(paths: HostPaths): Promise<boolean> {
  const identity = readHostIdentity(paths.manifest)
  if (!identity || !isOutdatedHostIdentity(identity, paths) || !hostIdentityMatches(identity)) {
    return false
  }
  await stopHostByPaths(paths)
  for (const socketPath of outdatedSocketPaths(paths.directory)) {
    rmSync(socketPath, { force: true })
  }
  return true
}

export async function stopOutdatedTerminalHost(
  stateRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  return stopOutdatedTerminalHostForPaths(hostPaths(stateRoot, env))
}
