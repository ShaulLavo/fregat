import { defineErrorCatalog } from 'evlog'

import { FsError } from '../../fs/errors'
import { limitText, recordGitCommand } from '../../observability'
import { gitErrorMessage, writeProcessInput } from '../command'
import type { GitCommandResult } from '../types'
import { gitAction } from './command-kind'

/**
 * Per-command output budget. 10 MB is the largest patch or listing we are
 * willing to hold in memory for one request; past that the reader stops, the
 * partial output is dropped, and the caller gets a typed failure instead of a
 * diff that looks complete but is not.
 */
export const MAX_OUTPUT_BYTES = 10_000_000

/**
 * Local commands (status, diff, rev-parse, cat-file) only touch the working
 * tree and the object store, so 30s already means something is wedged — a
 * stale `index.lock`, a hung hook, or a filesystem that stopped answering.
 */
export const LOCAL_TIMEOUT_MS = 30_000

/**
 * Network commands wait on a remote: DNS, TLS, SSH auth, then a pack transfer.
 * 2 minutes covers a cold fetch on a slow link while still guaranteeing an
 * unreachable remote cannot pin a request (and its git process) forever.
 */
export const NETWORK_TIMEOUT_MS = 120_000

/**
 * Commands that run the repository's hooks run arbitrary user code: a pre-commit
 * that typechecks a monorepo takes minutes and is healthy the whole time. Their
 * output streams to the user, so a slow hook is visible rather than silent; this
 * only bounds one that never returns.
 */
export const HOOK_TIMEOUT_MS = 15 * 60_000

const NETWORK_ACTIONS = new Set(['clone', 'fetch', 'ls-remote', 'pull', 'remote'])
const HOOK_ACTIONS = new Set(['am', 'cherry-pick', 'commit', 'merge', 'push', 'rebase', 'revert'])

// The maintenance sweep can retry later. A protected write gives a busy ref back to its owner.
const AUTO_PULL_REF_LOCK_ARGS = [
  '-c',
  'core.filesRefLockTimeout=0',
  '-c',
  'core.packedRefsTimeout=0',
  '-c',
  'reftable.lockTimeout=0',
]

export const gitProcessErrors = defineErrorCatalog('git', {
  COMMAND_TIMED_OUT: {
    status: 504,
    message: ({ action, timeoutMs }: { action: string; timeoutMs: number }) =>
      `git ${action} did not finish within ${formatTimeout(timeoutMs)} and was stopped`,
    why: 'Commands that reach a remote usually wait on a connection or a sign-in. Local commands usually wait on a leftover Git lock file or a slow hook.',
    fix: 'Check your connection and sign-in to the remote, or delete a leftover .git/index.lock, then try again.',
  },
  OUTPUT_LIMIT_EXCEEDED: {
    status: 413,
    message: ({ action, maxBytes, stream }: { action: string; maxBytes: number; stream: string }) =>
      `git ${action} wrote more than ${maxBytes} bytes to ${stream}`,
    why: 'The output is too large to hold in memory, so the command was stopped.',
    fix: 'Run it on fewer files or a shorter range of commits.',
  },
})

export type GitProcessLimit =
  | {
      kind: 'output-limit'
      maxBytes: number
      observedBytes: number
      stream: 'stdout' | 'stderr'
    }
  | { kind: 'timeout'; timeoutMs: number }

/** A finished command, plus the limit that cut it short when one did. */
export type GitProcessResult = GitCommandResult & { limit?: GitProcessLimit }

export type GitProcessSettlement = { kind: 'exited'; exitCode: number } | { kind: 'interrupted' }

export type GitProcessLease = {
  readonly fd: number
  processStarted: () => void
  processSettled: (settlement: GitProcessSettlement) => void
}

export type GitProcessInput = {
  args: readonly string[]
  cwd: string
  /**
   * Extra environment for this command only, merged over the server's own env.
   * Checkpoint capture relies on it for `GIT_INDEX_FILE`: the whole point is to
   * stage into a throwaway index without ever touching the user's real one.
   */
  env?: Readonly<Record<string, string>>
  input?: string
  processLease?: GitProcessLease
  maxOutputBytes?: number
  timeoutMs?: number
  signal?: AbortSignal
  autoPullWrite?: 'tracking-ref' | 'fast-forward'
}

export function reportGitCommand(
  outcome: GitProcessResult,
  {
    action,
    allowFailure,
    durationMs,
  }: { action: string; allowFailure: boolean; durationMs: number },
): GitCommandResult {
  const limitError = outcome.limit ? processLimitError(outcome.limit, action) : null
  recordGitCommand({
    action,
    allowFailure,
    durationMs,
    exitCode: outcome.exitCode,
    stderrTail: commandFailureTail(outcome, limitError),
  })
  if (limitError) throw limitError

  const { exitCode, stderr, stdout } = outcome
  if (allowFailure || exitCode === 0) return { exitCode, stderr, stdout }
  throw new FsError('GIT_COMMAND_FAILED', gitErrorMessage(outcome))
}

function commandFailureTail(outcome: GitProcessResult, limitError: Error | null) {
  if (limitError) return limitError.message
  if (outcome.exitCode === 0) return undefined
  return limitText(outcome.stderr, 500)
}

/**
 * Runs `git` with an output budget and deadline. Auto-pull defers termination
 * until its local writes finish. If the command hits a limit, callers receive
 * the limit and empty output.
 */
export async function runProcess(input: GitProcessInput): Promise<GitProcessResult> {
  input.signal?.throwIfAborted()
  const git = ['git', '-C', input.cwd]
  return runBoundedProcess({
    ...input,
    argv: input.autoPullWrite
      ? git.concat(AUTO_PULL_REF_LOCK_ARGS, input.args)
      : git.concat(input.args),
    env: input.autoPullWrite ? { ...input.env, GIT_NO_LAZY_FETCH: '1' } : input.env,
    processGroup: input.signal !== undefined || input.autoPullWrite === 'fast-forward',
    timeoutMs: input.timeoutMs ?? defaultTimeoutMs(input.args),
  })
}

/**
 * The same two closed edges for a command that is not `git`. `gh` is the only
 * other binary we shell out to, and it waits on GitHub, so it needs the byte
 * budget and the deadline for exactly the reasons git's network commands do.
 */
export async function runBoundedProcess(
  input: Omit<GitProcessInput, 'args'> & {
    argv: readonly string[]
    /** Kills the whole process group, so grandchildren (a spawned `tsc`) die with the child. */
    processGroup?: boolean
  },
): Promise<GitProcessResult> {
  const maxBytes = input.maxOutputBytes ?? MAX_OUTPUT_BYTES
  const timeoutMs = input.timeoutMs ?? NETWORK_TIMEOUT_MS
  const protectedWrite = input.autoPullWrite !== undefined
  const observeMerge = input.autoPullWrite === 'fast-forward'
  const commandEnv = observeMerge
    ? {
        ...input.env,
        GIT_TRACE2_EVENT: '2',
        GIT_TRACE2_EVENT_NESTING: '0',
        GIT_TRACE2_CONFIG_PARAMS: '',
        GIT_TRACE2_ENV_VARS: '',
      }
    : input.env
  const stdin = input.input === undefined ? 'ignore' : 'pipe'
  const child = Bun.spawn(input.argv.slice(), {
    cwd: input.cwd,
    // Bun replaces the environment wholesale when `env` is set, so an override
    // has to be layered over the inherited one or git loses PATH and HOME.
    ...(commandEnv ? { env: { ...process.env, ...commandEnv } } : {}),
    stdio:
      input.processLease === undefined
        ? [stdin, 'pipe', 'pipe']
        : [stdin, 'pipe', 'pipe', input.processLease.fd],
    ...(input.processGroup ? { detached: true } : {}),
  })
  input.processLease?.processStarted()
  const control = createReadControl()
  let stoppedWhileRunning = false
  const stop = () => {
    stoppedWhileRunning ||= child.exitCode === null && child.signalCode === null
    if (input.processGroup) killGroup(child)
    else killIfRunning(child)
  }
  // The unattended policy excludes write hooks. Let Git finish local writes before applying limits.
  let canStop = !protectedWrite
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  // Aborting the readers matters as much as the kill: git's own children (ssh,
  // git-remote-https) inherit the pipes, so waiting for EOF after killing git
  // would hang exactly as long as the command we are trying to bound.
  const startTimer = () => {
    timer = setTimeout(() => {
      timedOut = true
      control.abort()
      stop()
    }, timeoutMs)
  }
  if (canStop) startTimer()
  const onAbort = () => {
    if (!canStop) return
    control.abort()
    stop()
  }
  const observeStderr = observeMerge
    ? watchPostMerge(() => {
        if (canStop) return
        canStop = true
        startTimer()
        if (input.signal?.aborted) onAbort()
      })
    : undefined
  const drainPastLimit = protectedWrite ? () => !canStop : undefined
  input.signal?.addEventListener('abort', onAbort, { once: true })
  if (input.signal?.aborted) onAbort()

  try {
    if (input.input !== undefined) await writeProcessInput(child.stdin, input.input)

    const [stdout, stderr] = await Promise.all([
      readCapped(child.stdout, maxBytes, control, { drainPastLimit }),
      readCapped(child.stderr, maxBytes, control, {
        drainPastLimit,
        onText: observeStderr,
      }),
    ])
    // A writer blocked on a full pipe never exits, so stop it before waiting.
    if (canStop && (stdout.truncated || stderr.truncated)) stop()

    const exitCode = await child.exited
    input.signal?.throwIfAborted()
    const limit = processLimit({ maxBytes, stderr, stdout, timedOut, timeoutMs })
    if (!limit)
      return {
        exitCode,
        stderr: observeMerge
          ? stderr.text
              .split('\n')
              .filter((line) => !traceEvent(line))
              .join('\n')
          : stderr.text,
        stdout: stdout.text,
      }

    return { exitCode, limit, stderr: '', stdout: '' }
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener('abort', onAbort)
    if (canStop || child.exitCode !== null) stop()
    // A descendant can hold a pipe open after the original Git process exits.
    input.processLease?.processSettled(
      !stoppedWhileRunning && child.signalCode === null && child.exitCode !== null
        ? { kind: 'exited', exitCode: child.exitCode }
        : { kind: 'interrupted' },
    )
  }
}

// Git invokes post-merge after updating HEAD, the index, and the worktree.
function watchPostMerge(reached: () => void) {
  let remainder = ''
  let session: string | undefined
  let postMergeStarted = false
  return (chunk: string) => {
    if (postMergeStarted) return
    const lines = (remainder + chunk).split('\n')
    remainder = (lines.pop() ?? '').slice(-MAX_OUTPUT_BYTES)
    for (const line of lines) {
      const event = traceEvent(line)
      if (!event) continue
      if (event.event === 'version') session ??= event.sid
      if (event.sid !== session || event.event !== 'child_start') continue
      if (event.hook !== 'post-merge') continue
      postMergeStarted = true
      reached()
      return
    }
  }
}

function traceEvent(line: string) {
  if (!line.startsWith('{')) return null
  try {
    const event: unknown = JSON.parse(line)
    if (!event || typeof event !== 'object' || !('event' in event) || !('sid' in event)) return null
    if (typeof event.sid !== 'string' || typeof event.event !== 'string' || !('thread' in event))
      return null
    return {
      event: event.event,
      sid: event.sid,
      hook: 'hook_name' in event ? event.hook_name : null,
    }
  } catch {
    return null
  }
}

export function processLimitError(limit: GitProcessLimit, action: string) {
  if (limit.kind === 'timeout') {
    return gitProcessErrors.COMMAND_TIMED_OUT({ action, timeoutMs: limit.timeoutMs })
  }

  return gitProcessErrors.OUTPUT_LIMIT_EXCEEDED({
    action,
    internal: { observedBytes: limit.observedBytes },
    maxBytes: limit.maxBytes,
    stream: limit.stream,
  })
}

export function defaultTimeoutMs(args: readonly string[]) {
  const action = gitAction(args)
  if (HOOK_ACTIONS.has(action)) return HOOK_TIMEOUT_MS
  if (NETWORK_ACTIONS.has(action)) return NETWORK_TIMEOUT_MS

  return LOCAL_TIMEOUT_MS
}

type StreamRead = { bytes: number; text: string; truncated: boolean }

type ReadControl = { aborted: Promise<typeof ABORTED>; abort: () => void }

const ABORTED = Symbol('git.read.aborted')

// Bun chooses the chunk size. Retain at most the budget plus one raw chunk,
// and stop before decoding that chunk when it crosses the budget.
export async function readCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  control: ReadControl,
  {
    drainPastLimit,
    onText,
  }: { drainPastLimit?: () => boolean; onText?: (chunk: string) => void } = {},
): Promise<StreamRead> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''

  while (true) {
    const chunk = await Promise.race([reader.read(), control.aborted])
    if (chunk === ABORTED) return abandonRead(reader, bytes, maxBytes)
    if (chunk.done) {
      const truncated = bytes > maxBytes
      return { bytes, text: truncated ? '' : text + decoder.decode(), truncated }
    }

    bytes += chunk.value.byteLength
    if (bytes <= maxBytes) {
      const decoded = decoder.decode(chunk.value, { stream: true })
      onText?.(decoded)
      text += decoded
      continue
    }
    if (drainPastLimit?.()) onText?.(decoder.decode(chunk.value, { stream: true }))
    if (drainPastLimit?.()) continue
    control.abort()
    return abandonRead(reader, bytes, maxBytes)
  }
}

/** Drops what was read: a partial diff is worse than no diff. */
function abandonRead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  bytes: number,
  maxBytes: number,
): StreamRead {
  void reader.cancel()

  return { bytes, text: '', truncated: bytes > maxBytes }
}

export function createReadControl(): ReadControl {
  let resolveAborted: (value: typeof ABORTED) => void = () => {}
  const aborted = new Promise<typeof ABORTED>((resolve) => {
    resolveAborted = resolve
  })

  return { abort: () => resolveAborted(ABORTED), aborted }
}

function processLimit(input: {
  maxBytes: number
  stderr: StreamRead
  stdout: StreamRead
  timedOut: boolean
  timeoutMs: number
}): GitProcessLimit | null {
  if (input.timedOut) return { kind: 'timeout', timeoutMs: input.timeoutMs }
  if (input.stdout.truncated) return outputLimit(input.stdout, input.maxBytes, 'stdout')
  if (input.stderr.truncated) return outputLimit(input.stderr, input.maxBytes, 'stderr')

  return null
}

function outputLimit(
  read: StreamRead,
  maxBytes: number,
  stream: 'stdout' | 'stderr',
): GitProcessLimit {
  return { kind: 'output-limit', maxBytes, observedBytes: read.bytes, stream }
}

// The group outlives its leader, so it is signalled even after the child exited.
function killGroup(child: Bun.Subprocess) {
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // ESRCH: every member already exited.
  }
}

function killIfRunning(child: Bun.Subprocess) {
  if (child.exitCode !== null) return
  if (child.signalCode !== null) return

  child.kill('SIGKILL')
}

/** One line of a running command's output, tagged with the pipe it came from. */
type GitProcessLine = {
  readonly stream: 'stderr' | 'stdout'
  readonly text: string
}

type StreamBudget = {
  readonly maxBytes: number
  observedBytes: number
  limit?: GitProcessLimit
}

export type GitProcessEvent =
  | { readonly kind: 'line'; readonly line: GitProcessLine }
  | {
      readonly kind: 'exit'
      readonly exitCode: number
      readonly limit?: GitProcessLimit
    }

/**
 * The same command as `runProcess`, reported line by line as it runs.
 *
 * A commit runs the repository's hooks, and a hook that takes forty seconds is
 * indistinguishable from a wedged one when its output only arrives at the end —
 * which is the whole reason this exists. Both of `runProcess`'s bounds still
 * apply: lines are counted against the same byte budget, and the deadline still
 * kills the process, so streaming does not reopen either unbounded edge.
 */
export async function* streamProcess(input: GitProcessInput): AsyncGenerator<GitProcessEvent> {
  const maxBytes = input.maxOutputBytes ?? MAX_OUTPUT_BYTES
  const timeoutMs = input.timeoutMs ?? defaultTimeoutMs(input.args)
  const child = Bun.spawn(['git', '-C', input.cwd].concat(input.args), {
    ...(input.env ? { env: { ...process.env, ...input.env } } : {}),
    stderr: 'pipe',
    stdin: input.input === undefined ? 'ignore' : 'pipe',
    stdout: 'pipe',
    detached: true,
  })
  const control = createReadControl()
  const budget: StreamBudget = { maxBytes, observedBytes: 0 }
  const stop = (limit?: GitProcessLimit) => {
    if (limit && !budget.limit) budget.limit = limit
    control.abort()
    killGroup(child)
  }
  const timer = setTimeout(() => stop({ kind: 'timeout', timeoutMs }), timeoutMs)

  try {
    if (input.input !== undefined) await writeProcessInput(child.stdin, input.input)

    // Interleaved rather than sequential: hooks write progress to stderr while
    // git writes its summary to stdout, and draining one pipe at a time lets
    // the other fill and block the process we are trying to watch.
    yield* mergeProcessLines(
      [
        readProcessLines(child.stdout, 'stdout', budget, control, stop),
        readProcessLines(child.stderr, 'stderr', budget, control, stop),
      ],
      stop,
    )

    const exitCode = await child.exited
    if (budget.limit) {
      yield { exitCode, kind: 'exit', limit: budget.limit }
      return
    }

    yield { exitCode, kind: 'exit' }
  } finally {
    clearTimeout(timer)
    stop()
    await child.exited
  }
}

/**
 * Reads a pipe into whole lines, stopping once the shared budget is spent. The
 * budget is shared so one runaway pipe cannot spend the other's allowance.
 */
async function* readProcessLines(
  stream: ReadableStream<Uint8Array> | undefined,
  name: 'stderr' | 'stdout',
  budget: StreamBudget,
  control: ReadControl,
  onLimit: (limit: GitProcessLimit) => void,
): AsyncGenerator<GitProcessLine> {
  if (!stream) return

  const reader = stream.getReader()
  try {
    yield* decodeProcessLines(reader, name, budget, control, onLimit)
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

async function* decodeProcessLines(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  name: 'stderr' | 'stdout',
  budget: StreamBudget,
  control: ReadControl,
  onLimit: (limit: GitProcessLimit) => void,
): AsyncGenerator<GitProcessLine> {
  const decoder = new TextDecoder()
  let buffered = ''

  while (true) {
    const chunk = await Promise.race([reader.read(), control.aborted])
    if (chunk === ABORTED || budget.limit) return
    if (chunk.done) break

    const observedBytes = budget.observedBytes + chunk.value.byteLength
    if (observedBytes > budget.maxBytes) {
      onLimit({ kind: 'output-limit', maxBytes: budget.maxBytes, observedBytes, stream: name })
      return
    }
    budget.observedBytes = observedBytes
    buffered += decoder.decode(chunk.value, { stream: true })
    const lines = buffered.split('\n')
    buffered = lines.pop() ?? ''
    for (const text of lines) yield { stream: name, text }
  }
  buffered += decoder.decode()
  if (buffered.length > 0) yield { stream: name, text: buffered }
}

/** Yields from every generator as it produces, rather than one after another. */
async function* mergeProcessLines(sources: AsyncGenerator<GitProcessLine>[], onClose: () => void) {
  const pending = new Map(sources.map((source, index) => [index, nextProcessLine(source, index)]))
  let completed = false

  try {
    yield* mergePendingLines(sources, pending)
    completed = true
  } finally {
    if (!completed) onClose()
    await Promise.allSettled(sources.map((source) => source.return(undefined)))
    await Promise.allSettled(pending.values())
  }
}

async function* mergePendingLines(
  sources: AsyncGenerator<GitProcessLine>[],
  pending: Map<number, ReturnType<typeof nextProcessLine>>,
) {
  while (pending.size > 0) {
    const { index, result } = await Promise.race(pending.values())
    if (result.done) {
      pending.delete(index)
      continue
    }
    yield { kind: 'line' as const, line: result.value }
    pending.set(index, nextProcessLine(sources[index]!, index))
  }
}

function nextProcessLine(source: AsyncGenerator<GitProcessLine>, index: number) {
  return source.next().then((result) => ({ index, result }))
}

function formatTimeout(timeoutMs: number) {
  if (timeoutMs >= 60_000) return `${Math.round(timeoutMs / 60_000)} min`

  return `${Math.round(timeoutMs / 1000)}s`
}
