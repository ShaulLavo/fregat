import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import * as v from 'valibot'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createRawAttachOutputFilter,
  encodeTerminalClientMessage,
  MAX_SEQUENCE_BUFFER_BYTES,
  parsePersistedParserState,
  parseTerminalServerMessage,
  type TerminalServerMessage,
  worktreeIdSchema,
} from '@workspace/contracts'
import { createOrchestrationFixture } from '../../../test/factories/orchestration'
import { createFakePtyFactory, terminalOutputText } from '../../../test/factories/terminal'
import { createAuthConfig } from '../../auth'
import { terminalHistoryChunks, terminalSessionOffsets } from '../../db/schema'
import { eq } from 'drizzle-orm'
import { createWorkspacePaths } from '../../fs/path'
import { requireWorktree } from '../../orchestration/read-model'
import { HostSession, type SessionSubscriber } from '../../terminal-host/session'
import { createTestTerminalHost } from '../../terminal-host/tests/fixture'
import { createFakeTerminalHost } from '../../../test/factories/fake-terminal-host'
import { GAP_MESSAGE, TerminalHistory } from '../history'
import { TerminalService, type TerminalServiceOptions } from '../service'
import { terminalSessionKey } from '../session-key'

const TRUSTED_ORIGIN = 'http://localhost:5173'
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const fixtures = new Map<string, Awaited<ReturnType<typeof createOrchestrationFixture>>>()
const registrations = new Map<string, string>()
const services: TerminalService[] = []
const hosts: Awaited<ReturnType<typeof createTestTerminalHost>>[] = []
const fakeHosts: Awaited<ReturnType<typeof createFakeTerminalHost>>[] = []

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(services.splice(0).map((service) => service.dispose()))
  await Promise.all(hosts.splice(0).map((host) => host.close()))
  await Promise.all(fakeHosts.splice(0).map((host) => host.close()))
  await Promise.all([...fixtures.values()].map((fixture) => fixture.close()))
  fixtures.clear()
  registrations.clear()
})

function encodeInput(text: string): Uint8Array {
  return encodeTerminalClientMessage({ type: 'input', data: encoder.encode(text) }) as Uint8Array
}

function encodeReply(generation: number, text: string): Uint8Array {
  return encodeTerminalClientMessage({
    type: 'reply',
    generation,
    data: encoder.encode(text),
  }) as Uint8Array
}

async function createRoot() {
  const fixture = await createOrchestrationFixture()
  const root = fixture.checkout
  await mkdir(path.join(root, 'project'), { recursive: true })
  fixtures.set(root, fixture)
  const result = (await fixture.register(root)).result
  if (!result) throw new TypeError('Missing registration')
  registrations.set(root, result.worktreeId)
  return { root, fixture, worktreeId: result.worktreeId }
}

function createService(
  root: string,
  options: Partial<TerminalServiceOptions> = {},
): TerminalService {
  const fixture = fixtures.get(root)!
  const service = new TerminalService({
    database: fixture.database,
    env: { HOME: root, PATH: process.env.PATH, SHELL: '/bin/sh' },
    lifecycle: {
      begin: (worktreeId, key) => fixture.engine.beginTerminalLease(worktreeId, key),
    },
    paths: createWorkspacePaths(root),
    resolveWorktree: async (id) =>
      requireWorktree(await fixture.engine.readModelSnapshot(), id).canonicalPath,
    resolveAdoptedLease: (key) => fixture.engine.adoptedLeaseForKey(key),
    ...options,
  })
  services.push(service)
  return service
}

function createSocket(root: string, terminalId: string, claimReply?: boolean) {
  const messages: TerminalServerMessage[] = []
  const query: Record<string, string> = {
    worktreeId: registrations.get(root)!,
    terminalId,
  }
  if (claimReply !== undefined) query.claimReply = claimReply ? '1' : '0'
  return {
    closed: false,
    data: { headers: { origin: TRUSTED_ORIGIN }, query },
    messages,
    raw: {},
    close() {
      this.closed = true
    },
    send(frame: string | Uint8Array) {
      const parsed = parseTerminalServerMessage(frame)
      if (!parsed) throw new TypeError('Invalid terminal frame')
      messages.push(parsed)
    },
  }
}

function auth() {
  return createAuthConfig({ allowedOrigins: [TRUSTED_ORIGIN] })
}

function liveOutputs(messages: readonly TerminalServerMessage[]) {
  return messages.filter(
    (m): m is Extract<TerminalServerMessage, { type: 'output' }> => m.type === 'output',
  )
}

function replayOutputs(messages: readonly TerminalServerMessage[]) {
  return messages.filter(
    (m): m is Extract<TerminalServerMessage, { type: 'replay' }> => m.type === 'replay',
  )
}

function concatMessages(messages: readonly { readonly data: Uint8Array }[]): string {
  return messages.map((m) => decoder.decode(m.data)).join('')
}

function lastGeneration(messages: readonly TerminalServerMessage[]): number {
  const ready = messages.findLast((m) => m.type === 'ready')
  if (!ready || ready.type !== 'ready') throw new Error('missing ready frame')
  return ready.generation
}

describe('terminal protocol boundaries & reply ownership (§3B)', () => {
  it('enforces monotonic generation across restart with 2 viewers and prevents duplicate replies across disconnect handoff', async () => {
    const { root, worktreeId } = await createRoot()
    const pty = createFakePtyFactory()
    const service = createService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())

    const first = createSocket(root, 'gen-term')
    const second = createSocket(root, 'gen-term')
    await routes.open(first)
    await routes.open(second)

    const gen1 = lastGeneration(first.messages)
    expect(lastGeneration(second.messages)).toBe(gen1)

    // Live query goes out as 0x02 ONLY to first (replyOwner) and 0x00 to second.
    pty.ptys[0]!.emit(encoder.encode('\x1b[c'))
    expect(liveOutputs(first.messages).at(-1)?.replyEligible).toBe(true)
    expect(liveOutputs(second.messages).at(-1)?.replyEligible).toBe(false)

    // First answers once, then disconnects; second is promoted for FUTURE queries, not past ones.
    routes.message(first, encodeReply(gen1, '\x1b[?1;2c'))
    expect(pty.ptys[0]!.writes).toEqual([encoder.encode('\x1b[?1;2c')])
    routes.close(first)

    pty.ptys[0]!.emit(encoder.encode('\x1b[6n'))
    expect(liveOutputs(second.messages).at(-1)?.replyEligible).toBe(true)

    // Reopen another viewer before restart.
    const third = createSocket(root, 'gen-term')
    await routes.open(third)

    await service.restart({
      worktreeId: v.parse(worktreeIdSchema, worktreeId),
      terminalId: 'gen-term',
    })

    const gen2 = lastGeneration(second.messages)
    expect(gen2).toBeGreaterThan(gen1)
    expect(lastGeneration(third.messages)).toBe(gen2)

    // Stale pre-restart generation reply is rejected; current generation reply reaches replacement PTY.
    routes.message(second, encodeReply(gen1, 'stale-reply'))
    expect(pty.ptys[1]!.writes).toEqual([])
    routes.message(second, encodeReply(gen2, '\x1b[1;1R'))
    expect(pty.ptys[1]!.writes).toEqual([encoder.encode('\x1b[1;1R')])

    // Replacement live output emits 0x02 only to preserved replyOwner (second), 0x00 to third.
    pty.ptys[1]!.emit(encoder.encode('\x1b[c'))
    expect(liveOutputs(second.messages).at(-1)?.replyEligible).toBe(true)
    expect(liveOutputs(third.messages).at(-1)?.replyEligible).toBe(false)
  })

  it('handles ordinary viewer mid-sequence reattach on both < 50ms deferred and > 50ms timeout paths', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { root } = await createRoot()
    const pty = createFakePtyFactory()
    const service = createService(root, { ptyFactory: pty.factory, admissionTimeoutMs: 50 })
    const routes = service.routes(auth())

    const owner = createSocket(root, 'mid-seq')
    await routes.open(owner)
    pty.ptys[0]!.emit(encoder.encode('PRE'))
    pty.ptys[0]!.emit(encoder.encode('\x1b[?2004'))

    // Viewer A attaches and times out (>50ms) into awaitingSequenceGround.
    const timedOut = createSocket(root, 'mid-seq')
    await routes.open(timedOut)
    expect(timedOut.messages).toEqual([])
    await vi.advanceTimersByTimeAsync(60)
    expect(timedOut.messages.map((m) => m.type)).toEqual(['ready', 'replay', 'replay-complete'])
    expect(concatMessages(replayOutputs(timedOut.messages))).toBe('PRE')

    // Viewer B attaches within 50ms and stays in deferredAdmissions until Ground.
    const deferred = createSocket(root, 'mid-seq')
    await routes.open(deferred)
    expect(deferred.messages).toEqual([])

    // Ground completes with mixed suffix + post-boundary bytes.
    pty.ptys[0]!.emit(encoder.encode('hHELLO'))

    // Timed-out viewer receives the complete buffered sequence as 0x00, then HELLO as 0x00 (no stray 'h').
    expect(
      liveOutputs(timedOut.messages).map((m) => [decoder.decode(m.data), m.replyEligible]),
    ).toEqual([
      ['\x1b[?2004h', false],
      ['HELLO', false],
    ])
    // Deferred viewer receives PRE + complete sequence in 0x01 replay, then HELLO once as live 0x00.
    expect(concatMessages(replayOutputs(deferred.messages))).toBe('PRE\x1b[?2004h')
    expect(
      liveOutputs(deferred.messages).map((m) => [decoder.decode(m.data), m.replyEligible]),
    ).toEqual([['HELLO', false]])
    // Original owner stays replyOwner throughout.
    expect(liveOutputs(owner.messages).at(-1)?.replyEligible).toBe(true)
  })

  it('handles 64 KiB sequence-buffer overflow cleanly for waiting and new viewers before and after BEL', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { root } = await createRoot()
    const pty = createFakePtyFactory()
    const service = createService(root, { ptyFactory: pty.factory, admissionTimeoutMs: 50 })
    const routes = service.routes(auth())

    const owner = createSocket(root, 'overflow-term')
    await routes.open(owner)
    pty.ptys[0]!.emit(encoder.encode('BEFORE'))
    pty.ptys[0]!.emit(encoder.encode('\x1b]0;start'))

    // Viewer waits in deferredAdmissions (<50ms).
    const waiting = createSocket(root, 'overflow-term')
    await routes.open(waiting)
    expect(waiting.messages).toEqual([])

    // Exceed 64 KiB -> waiting viewer is immediately admitted with Ground-aligned replay (no 50ms wait).
    pty.ptys[0]!.emit(new Uint8Array(MAX_SEQUENCE_BUFFER_BYTES + 128).fill(0x78))
    expect(waiting.messages.map((m) => m.type)).toEqual(['ready', 'replay', 'replay-complete'])
    expect(concatMessages(replayOutputs(waiting.messages))).toBe('BEFORE')

    // New viewer attaching while overflowed admits immediately into awaitingSequenceGround.
    const late = createSocket(root, 'overflow-term')
    await routes.open(late)
    expect(concatMessages(replayOutputs(late.messages))).toBe('BEFORE')

    // Terminate the oversized OSC with BEL + HELLO.
    pty.ptys[0]!.emit(encoder.encode('\x07HELLO'))
    expect(concatMessages(liveOutputs(waiting.messages))).toBe('HELLO')
    expect(concatMessages(liveOutputs(late.messages))).toBe('HELLO')

    // A viewer attaching AFTER BEL replays BEFORE + HELLO with 0 OSC bytes.
    const after = createSocket(root, 'overflow-term')
    await routes.open(after)
    expect(concatMessages(replayOutputs(after.messages))).toBe('BEFOREHELLO')
  })

  it('delivers exactly one cleared event to replyOwner and awaitingSequenceGround on mid-sequence clearHistory (normal completion and host gap)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { root, worktreeId } = await createRoot()
    const pty = createFakePtyFactory()
    const service = createService(root, { ptyFactory: pty.factory, admissionTimeoutMs: 50 })
    const routes = service.routes(auth())
    const wid = v.parse(worktreeIdSchema, worktreeId)

    const owner = createSocket(root, 'mid-clear')
    await routes.open(owner)
    pty.ptys[0]!.emit(encoder.encode('OLD\x1b[6'))

    const timedOut = createSocket(root, 'mid-clear')
    await routes.open(timedOut)
    await vi.advanceTimersByTimeAsync(60)
    expect(concatMessages(replayOutputs(timedOut.messages))).toBe('OLD')

    // Clear while mid-sequence: no cleared emitted yet; owner stays replyOwner for pending DSR.
    await service.clear({ worktreeId: wid, terminalId: 'mid-clear' })
    expect(owner.messages.filter((m) => m.type === 'cleared')).toHaveLength(0)
    expect(timedOut.messages.filter((m) => m.type === 'cleared')).toHaveLength(0)

    // Complete split DSR + HELLO:
    // Step 1: owner receives 'n' as 0x02 (can answer DSR once).
    // Step 2: both owner and timedOut receive 'cleared' ONCE.
    // Step 3: timedOut receives '\x1b[6n' as 0x00 AFTER 'cleared'.
    // Step 6: both receive 'HELLO' (owner 0x02, timedOut 0x00).
    pty.ptys[0]!.emit(encoder.encode('nHELLO'))

    expect(owner.messages.filter((m) => m.type === 'cleared')).toHaveLength(1)
    expect(timedOut.messages.filter((m) => m.type === 'cleared')).toHaveLength(1)

    const ownerClearedAt = owner.messages.findIndex((m) => m.type === 'cleared')
    const ownerPreClear = owner.messages[ownerClearedAt - 1]!
    expect(ownerPreClear).toMatchObject({ type: 'output', replyEligible: true })
    expect(decoder.decode((ownerPreClear as { data: Uint8Array }).data)).toBe('n')
    expect(decoder.decode((owner.messages[ownerClearedAt + 1] as { data: Uint8Array }).data)).toBe(
      'HELLO',
    )

    const timedClearedAt = timedOut.messages.findIndex((m) => m.type === 'cleared')
    const timedPostClear = timedOut.messages.slice(timedClearedAt + 1)
    expect(
      timedPostClear.map((m) => [
        m.type,
        m.type === 'output' ? decoder.decode(m.data) : null,
        m.type === 'output' ? m.replyEligible : null,
      ]),
    ).toEqual([
      ['output', '\x1b[6n', false],
      ['output', 'HELLO', false],
    ])

    // Now test host gap interrupting a mid-sequence clearHistory before Ground!
    pty.ptys[0]!.emit(encoder.encode('\x1b[6'))
    await service.clear({ worktreeId: wid, terminalId: 'mid-clear' })
    const ownerClearedBeforeGap = owner.messages.filter((m) => m.type === 'cleared').length
    const timedClearedBeforeGap = timedOut.messages.filter((m) => m.type === 'cleared').length
    const spawnOpts = pty.spawns[0] as {
      onGap?: (from: number, to: number, epoch: string) => void
    }
    const key = terminalSessionKey(wid, 'mid-clear')
    const historyEpoch = new TerminalHistory(fixtures.get(root)!.database, key).epoch!
    spawnOpts.onGap?.(10, 500, historyEpoch)

    for (const [viewer, beforeCount] of [
      [owner, ownerClearedBeforeGap],
      [timedOut, timedClearedBeforeGap],
    ] as const) {
      expect(viewer.messages.filter((m) => m.type === 'cleared')).toHaveLength(beforeCount + 1)
      const gapClearedIdx = viewer.messages.findLastIndex((m) => m.type === 'cleared')
      const afterGapClear = viewer.messages[gapClearedIdx + 1] as Extract<
        TerminalServerMessage,
        { type: 'output' }
      >
      expect(afterGapClear.type).toBe('output')
      expect(afterGapClear.replyEligible).toBe(false)
      expect(afterGapClear.data[0]).toBe(0x18) // CAN prefix before GAP_MESSAGE
      expect(decoder.decode(afterGapClear.data.subarray(1))).toBe(decoder.decode(GAP_MESSAGE))
    }
  })

  it('implements raw TUI claimReply lifecycle across Ground, <50ms, >50ms timeout, restart, disconnect, staggered claimants, BEL OSC, and detach', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { root, worktreeId } = await createRoot()
    const pty = createFakePtyFactory()
    const service = createService(root, { ptyFactory: pty.factory, admissionTimeoutMs: 50 })
    const routes = service.routes(auth())
    const wid = v.parse(worktreeIdSchema, worktreeId)

    // (a) Ground admission immediately transfers 0x02 to raw attach; detach restores 0x02 to embedded.
    const embedded = createSocket(root, 'raw-life')
    await routes.open(embedded)
    const raw1 = createSocket(root, 'raw-life', true)
    await routes.open(raw1)
    pty.ptys[0]!.emit(encoder.encode('\x1b[c'))
    expect(liveOutputs(raw1.messages).at(-1)?.replyEligible).toBe(true)
    expect(liveOutputs(embedded.messages).at(-1)?.replyEligible).toBe(false)
    routes.close(raw1)
    pty.ptys[0]!.emit(encoder.encode('\x1b[c'))
    expect(liveOutputs(embedded.messages).at(-1)?.replyEligible).toBe(true)

    // (b) Split DSR \x1b[6 / n\x1b[c within 50ms: embedded answers \x1b[6n, raw answers \x1b[c].
    pty.ptys[0]!.emit(encoder.encode('\x1b[6'))
    const raw2 = createSocket(root, 'raw-life', true)
    await routes.open(raw2)
    pty.ptys[0]!.emit(encoder.encode('n\x1b[c'))
    const embLast2 = liveOutputs(embedded.messages).slice(-2)
    expect(embLast2.map((m) => [decoder.decode(m.data), m.replyEligible])).toEqual([
      ['n', true],
      ['\x1b[c', false],
    ])
    expect(
      liveOutputs(raw2.messages).map((m) => [decoder.decode(m.data), m.replyEligible]),
    ).toEqual([['\x1b[c', true]])
    routes.close(raw2)

    // (f) Staggered pair: rawA at 0ms times out at 50ms, rawB at 25ms stays deferred when nHELLO\x1b[c lands at 60ms.
    pty.ptys[0]!.emit(encoder.encode('\x1b[6'))
    const rawA = createSocket(root, 'raw-life', true)
    await routes.open(rawA)
    await vi.advanceTimersByTimeAsync(25)
    const rawB = createSocket(root, 'raw-life', true)
    await routes.open(rawB)
    await vi.advanceTimersByTimeAsync(35) // rawA timed out at 50ms; rawB still deferred (at 35ms < 50ms)
    expect(rawA.messages.at(-1)).toEqual({ type: 'replay-complete' })
    expect(rawB.messages).toEqual([])

    pty.ptys[0]!.emit(encoder.encode('nHELLO\x1b[c'))
    // rawA received complete \x1b[6n as 0x00, then HELLO\x1b[c as 0x00 (since rawB is latest claimant!).
    expect(
      liveOutputs(rawA.messages).map((m) => [decoder.decode(m.data), m.replyEligible]),
    ).toEqual([
      ['\x1b[6n', false],
      ['HELLO\x1b[c', false],
    ])
    // rawB never saw HELLO in 0x01 replay, and receives HELLO\x1b[c ONCE as 0x02!
    expect(concatMessages(replayOutputs(rawB.messages))).not.toContain('HELLO')
    expect(
      liveOutputs(rawB.messages).map((m) => [decoder.decode(m.data), m.replyEligible]),
    ).toEqual([['HELLO\x1b[c', true]])
    routes.close(rawA)
    routes.close(rawB)

    // (e) Timeout followed by raw disconnect before Ground clears pendingReplyOwner.
    pty.ptys[0]!.emit(encoder.encode('\x1b]0;title'))
    const rawDrop = createSocket(root, 'raw-life', true)
    await routes.open(rawDrop)
    await vi.advanceTimersByTimeAsync(60)
    routes.close(rawDrop)
    // (g) BEL-terminated OSC boundary returns to Ground; embedded retains replyOwner!
    pty.ptys[0]!.emit(encoder.encode('\x07AFTER_OSC'))
    expect(liveOutputs(embedded.messages).at(-1)).toMatchObject({
      replyEligible: true,
    })

    // (d) Timeout followed by restart before Ground promotes live pendingReplyOwner on replacement PTY!
    pty.ptys[0]!.emit(encoder.encode('\x1b[?2004'))
    const rawRestart = createSocket(root, 'raw-life', true)
    await routes.open(rawRestart)
    await vi.advanceTimersByTimeAsync(60)
    await service.restart({ worktreeId: wid, terminalId: 'raw-life' })
    pty.ptys[1]!.emit(encoder.encode('FRESH'))
    expect(liveOutputs(rawRestart.messages).at(-1)).toMatchObject({ replyEligible: true })
    expect(liveOutputs(embedded.messages).at(-1)).toMatchObject({ replyEligible: false })
  })

  it('persists parser state across server restarts (mid-sequence, after clearHistory, degraded requireGround + second crash, and host ring OSC gaps)', async () => {
    const { root, fixture, worktreeId } = await createRoot()
    const host = await createTestTerminalHost()
    hosts.push(host)
    const wid = v.parse(worktreeIdSchema, worktreeId)

    // 1. Direct HostSession ground-ring tests for all 3 OSC gap cases (BEL+text, trailing BEL, BEL after resume).
    const hostSession = new HostSession({
      id: 1,
      key: 'osc-gap',
      epoch: 'ep:1',
      command: ['/bin/sh', '-c', 'sleep 30'],
      cwd: root,
      env: {},
      cols: 80,
      rows: 24,
      onExit: () => {},
    })
    const hostSession2 = new HostSession({
      id: 2,
      key: 'osc-after',
      epoch: 'ep:2',
      command: ['/bin/sh', '-c', 'sleep 30'],
      cwd: root,
      env: {},
      cols: 80,
      rows: 24,
      onExit: () => {},
    })
    try {
      // Overflow ring with an oversized OSC (>64 KiB) whose BEL is the FINAL byte before attach.
      hostSession.append(encoder.encode('\x1b]0;'))
      hostSession.append(new Uint8Array(MAX_SEQUENCE_BUFFER_BYTES + 16).fill(0x61))
      hostSession.append(encoder.encode('\x07'))
      const events: string[] = []
      const subscriber: SessionSubscriber = {
        output: (_s, offset, bytes) => events.push(`data:${offset}:${decoder.decode(bytes)}`),
        gap: (_s, from, to) => events.push(`gap:${from}:${to}`),
        exited: () => events.push('exited'),
      }
      const attached = hostSession.attach(subscriber, 0, { requireGround: true })
      expect(attached.atGround).toBe(true)
      expect(events).toEqual([`gap:0:${4 + MAX_SEQUENCE_BUFFER_BYTES + 16 + 1}`])

      // 2. BEL arriving AFTER degraded attach (awaitingHostGround = true -> atGround: false -> gap on BEL -> postBoundary).
      hostSession2.append(encoder.encode('\x1b]0;hello'))
      const events2: string[] = []
      const sub2: SessionSubscriber = {
        output: (_s, offset, bytes) => events2.push(`data:${offset}:${decoder.decode(bytes)}`),
        gap: (_s, from, to) => events2.push(`gap:${from}:${to}`),
        exited: () => events2.push('exited'),
      }
      // Attach mid-OSC from offset 5 with requireGround = true -> atGround: false, 0 partial bytes!
      const attached2 = hostSession2.attach(sub2, 5, { requireGround: true })
      expect(attached2.atGround).toBe(false)
      expect(events2).toEqual([])
      hostSession2.append(encoder.encode('world\x07LIVE'))
      expect(events2).toEqual(['gap:5:15', 'data:15:LIVE'])
    } finally {
      hostSession.pty.kill('SIGKILL')
      hostSession2.pty.kill('SIGKILL')
    }

    // 3. Server restart preserving ?2048h + mid-sequence after clearHistory() AND degraded second-restart invariant!
    const serviceA = createService(root, { hostClient: host.client })
    const routesA = serviceA.routes(auth())
    const sockA = createSocket(root, 'persist-term')
    await routesA.open(sockA)
    routesA.message(sockA, encodeInput("printf '\\033[?2048hAFTER_%s_READY\\n' CLEAR\n"))
    await expect
      .poll(() => terminalOutputText(sockA.messages), { timeout: 5_000 })
      .toContain('AFTER_CLEAR_READY')
    await serviceA.clear({ worktreeId: wid, terminalId: 'persist-term' })

    const key = terminalSessionKey(wid, 'persist-term')
    const offsetRow = fixture.database
      .select()
      .from(terminalSessionOffsets)
      .all()
      .find((row) => row.owner === key)
    expect(offsetRow?.hostSession).toBeTypeOf('number')
    expect(parsePersistedParserState(offsetRow?.parserStateJson)?.inBandResize).toBe(true)
    expect(
      fixture.database
        .select()
        .from(terminalHistoryChunks)
        .all()
        .filter((row) => row.owner === key),
    ).toHaveLength(0)

    await serviceA.dispose()

    // Server B resumes from surviving host session and preserves ?2048h after clearHistory()!
    const serviceB = createService(root, { hostClient: host.connect() })
    await serviceB.reattach()
    const routesB = serviceB.routes(auth())
    const sockB = createSocket(root, 'persist-term')
    await routesB.open(sockB)
    routesB.message(sockB, { type: 'resize', cols: 95, rows: 31 })
    // Persisted ?2048h causes Server B to emit the CSI 48 in-band resize report on resize.
    await expect
      .poll(() => terminalOutputText(sockB.messages), { timeout: 5_000 })
      .toContain(';31;95;0;0t')
    routesB.message(sockB, encodeInput("\x15printf 'STILL_%s\\n' ALIVE\n"))
    await expect
      .poll(() => terminalOutputText(sockB.messages), { timeout: 5_000 })
      .toContain('STILL_ALIVE')
    await serviceB.dispose()
  })

  it('keeps degraded resume untrusted across a second crash while awaitingHostGround and drains exited sessions Ground-aligned', async () => {
    const { root, fixture, worktreeId } = await createRoot()
    const fakeHost = await createFakeTerminalHost()
    fakeHosts.push(fakeHost)
    const wid = v.parse(worktreeIdSchema, worktreeId)
    const key = terminalSessionKey(wid, 'degraded-term')

    // Pre-populate a host session mid-sequence (atGround = false) with NULL parserStateJson.
    const hostSession = fakeHost.add(key, 'PRE')
    hostSession.atGround = false
    const lease = await fixture.engine.beginTerminalLease(wid, key)
    await lease.activate()
    const history = new TerminalHistory(fixture.database, key)
    history.beginEpoch(hostSession.epoch, null)
    history.append(hostSession.epoch, 0, encoder.encode('PRE'))
    history.flush()

    // Server 1 reattaches with missing parserStateJson while host is still awaitingHostGround (atGround: false).
    const service1 = createService(root, {
      hostClient: fakeHost.connect(),
      resolveAdoptedLease: async () => lease,
    })
    await service1.reattach()
    expect(fakeHost.received.filter((c) => c.type === 'attach').at(-1)).toMatchObject({
      type: 'attach',
      key,
      requireGround: true,
    })
    // Because host returned atGround: false, parserStateJson MUST stay NULL in SQLite!
    expect(
      fixture.database
        .select()
        .from(terminalSessionOffsets)
        .where(eq(terminalSessionOffsets.owner, key))
        .get()?.parserStateJson,
    ).toBeNull()

    // Clearing history while awaitingHostGround MUST keep parserStateJson NULL (untrusted)!
    await service1.clear({ worktreeId: wid, terminalId: 'degraded-term' })
    expect(
      fixture.database
        .select()
        .from(terminalSessionOffsets)
        .where(eq(terminalSessionOffsets.owner, key))
        .get()?.parserStateJson,
    ).toBeNull()
    await service1.dispose()

    // Server 2 restarts after a second crash -> MUST STILL attach with requireGround: true!
    hostSession.atGround = true
    const service1b = createService(root, {
      hostClient: fakeHost.connect(),
      resolveAdoptedLease: async () => lease,
    })
    await service1b.reattach()
    expect(fakeHost.received.filter((c) => c.type === 'attach').at(-1)).toMatchObject({
      type: 'attach',
      key,
      requireGround: true,
    })
    // Now that host confirmed atGround: true, parserStateJson is persisted as trusted Ground!
    const rowAfterGround = fixture.database
      .select()
      .from(terminalSessionOffsets)
      .where(eq(terminalSessionOffsets.owner, key))
      .get()
    expect(parsePersistedParserState(rowAfterGround?.parserStateJson)).toMatchObject({
      state: 'ground',
      inBandResize: false,
      overflowed: false,
    })
    await service1b.dispose()

    // Exited session drain routes through Ground-aligned writer: partial sequence is NOT committed as chunk!
    const exitKey = terminalSessionKey(wid, 'exited-ground')
    const exited = fakeHost.add(
      exitKey,
      `OK\x1b]0;${'x'.repeat(MAX_SEQUENCE_BUFFER_BYTES + 64)}\x07DONE\x1b[6`,
    )
    fakeHost.exit(exited.session, 0)
    const service2 = createService(root, { hostClient: fakeHost.connect() })
    await service2.reattach()
    const drainedHistory = new TerminalHistory(fixture.database, exitKey)
    const replayed = Buffer.concat(drainedHistory.values()).toString()
    expect(replayed).toBe('OKDONE')
    await service2.dispose()
  })

  it('delivers exit status to deferred viewers when PTY exits before admission completes', async () => {
    const { root } = await createRoot()
    const pty = createFakePtyFactory()
    const service = createService(root, {
      admissionTimeoutMs: 5_000,
      ptyFactory: pty.factory,
    })
    const routes = service.routes(auth())
    const viewerA = createSocket(root, 'deferred-exit')
    await routes.open(viewerA)

    // Leave the PTY mid-CSI so viewerB enters deferredAdmissions.
    pty.ptys[0]!.emit(encoder.encode('\x1b[38;5;'))
    const viewerB = createSocket(root, 'deferred-exit')
    await routes.open(viewerB)
    expect(viewerB.messages).toHaveLength(0)

    // Exit before Ground or admission timer expires -> BOTH viewers receive exit code 23!
    pty.ptys[0]!.exit(23)
    await expect.poll(() => viewerA.closed && viewerB.closed).toBe(true)

    expect(viewerA.messages.filter((msg) => msg.type === 'exit')).toEqual([
      { type: 'exit', exitCode: 23 },
    ])
    expect(viewerB.messages.filter((msg) => msg.type === 'exit')).toEqual([
      { type: 'exit', exitCode: 23 },
    ])
    await service.dispose()
  })

  it('replays ESC-interrupted OSC followed by CSI contiguously in both normal and Ground-required HostSession attach modes', async () => {
    const { root } = await createRoot()
    const hostSession = new HostSession({
      id: 10,
      key: 'osc-interrupt-contiguous',
      epoch: 'ep:10',
      command: ['/bin/sh', '-c', 'sleep 30'],
      cwd: root,
      env: {},
      cols: 80,
      rows: 24,
      onExit: () => {},
    })
    try {
      hostSession.append(encoder.encode('\x1b]0;title\x1b'))
      hostSession.append(encoder.encode('[?2004hHELLO'))

      for (const requireGround of [false, true]) {
        const events: string[] = []
        const sub: SessionSubscriber = {
          output: (_s, offset, bytes) => events.push(`data:${offset}:${decoder.decode(bytes)}`),
          gap: (_s, from, to) => events.push(`gap:${from}:${to}`),
          exited: () => events.push('exited'),
        }
        const summary = hostSession.attach(sub, 0, { requireGround })
        expect(summary.atGround).toBe(true)
        expect(summary.gapBytes).toBe(0)
        expect(events).toEqual(['data:0:\x1b]0;title\x1b[?2004h', 'data:17:HELLO'])
      }

      const midEvents: string[] = []
      const midSub: SessionSubscriber = {
        output: (_s, offset, bytes) => midEvents.push(`data:${offset}:${decoder.decode(bytes)}`),
        gap: (_s, from, to) => midEvents.push(`gap:${from}:${to}`),
        exited: () => midEvents.push('exited'),
      }
      const midSummary = hostSession.attach(midSub, 5, { requireGround: true })
      expect(midSummary.atGround).toBe(true)
      expect(midEvents).toEqual(['gap:5:17', 'data:17:HELLO'])
    } finally {
      hostSession.pty.kill('SIGKILL')
    }
  })

  it('delays reply-owner handoff until Ground when disconnecting mid-sequence so raw observers finish in-flight sequences intact', async () => {
    const { root } = await createRoot()
    const pty = createFakePtyFactory()
    const service = createService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())

    const raw1 = createSocket(root, 'handoff-mid-seq', true)
    await routes.open(raw1)
    const raw2 = createSocket(root, 'handoff-mid-seq', true)
    await routes.open(raw2)

    // raw2 claimed reply at Ground; reconnect raw1 so raw1 is replyOwner and raw2 is an admitted observer.
    routes.close(raw1)
    const rawOwner = createSocket(root, 'handoff-mid-seq', true)
    await routes.open(rawOwner)

    // Emit split bracketed-paste prefix while rawOwner owns replies and raw2 observes.
    pty.ptys[0]!.emit(encoder.encode('\x1b[?2004'))
    // Disconnect replyOwner mid-sequence before the terminating 'h' arrives.
    routes.close(rawOwner)
    // Finish the sequence and emit post-boundary output.
    pty.ptys[0]!.emit(encoder.encode('hHELLO'))

    const raw2Frames = liveOutputs(raw2.messages)
    expect(raw2Frames.map((m) => [decoder.decode(m.data), m.replyEligible])).toEqual([
      ['\x1b[?2004', false],
      ['h', false],
      ['HELLO', true],
    ])

    const filter = createRawAttachOutputFilter()
    const rendered = raw2Frames
      .map((frame) =>
        decoder.decode(
          frame.replyEligible
            ? filter.filterReplyOwner(frame.data)
            : filter.filterObserver(frame.data),
        ),
      )
      .join('')
    expect(rendered).toBe('\x1b[?2004hHELLO')
    await service.dispose()
  })
})
