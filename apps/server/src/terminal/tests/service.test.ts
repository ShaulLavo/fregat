import * as v from 'valibot'
import { terminalHistoryChunks, terminalSessionOffsets } from '../../db/schema'
import { mkdir, realpath, rm, symlink, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ElysiaWS } from 'elysia/ws'
import type { WideEvent } from 'evlog'
import { readFsLogs } from 'evlog/fs'
import {
  encodeTerminalClientMessage,
  TERMINAL_MAX_COLS,
  TERMINAL_MIN_ROWS,
  terminalLeaseIdSchema,
  parseTerminalServerMessage,
  type TerminalServerMessage,
  worktreeIdSchema,
  sessionIdSchema,
} from '@workspace/contracts'

import { createOrchestrationFixture } from '../../../test/factories/orchestration'
import { createTestTerminalHost } from '../../terminal-host/tests/fixture'
import { createFakeTerminalHost } from '../../../test/factories/fake-terminal-host'
import {
  createFakePtyFactory,
  terminalOutputBytes,
  terminalOutputText,
} from '../../../test/factories/terminal'
import { requireWorktree } from '../../orchestration/read-model'
import { terminalHostErrors } from '../../terminal-host/protocol'
import { GAP_MESSAGE, HISTORY_FLUSH_BYTES, INTERRUPTION_MESSAGE, TerminalHistory } from '../history'
import { terminalSessionKey } from '../session-key'
import { projectionTerminalLeases } from '../../db/schema'
import { createAuthConfig } from '../../auth'
import { createWorkspacePaths, type WorkspacePaths } from '../../fs/path'
import {
  flushObservability,
  initializeObservability,
  resetObservabilityForTests,
} from '../../observability/runtime'
import { TerminalService, type TerminalPtyFactory, type TerminalServiceOptions } from '../service'

const TRUSTED_ORIGIN = 'http://localhost:5173'
const fixtures = new Map<string, Awaited<ReturnType<typeof createOrchestrationFixture>>>()
const registrations = new Map<string, string>()
const services: TerminalService[] = []

function encodeInput(data: string | Uint8Array): Uint8Array {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  return encodeTerminalClientMessage({ type: 'input', data: bytes }) as Uint8Array
}

const hosts: Awaited<ReturnType<typeof createTestTerminalHost>>[] = []
const fakeHosts: Awaited<ReturnType<typeof createFakeTerminalHost>>[] = []

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.dispose()))
  await Promise.all(hosts.splice(0).map((host) => host.close()))
  await Promise.all(fakeHosts.splice(0).map((host) => host.close()))
  await Promise.all([...fixtures.values()].map((fixture) => fixture.close()))
  fixtures.clear()
  registrations.clear()
})

describe('terminal service', () => {
  // The WS transport shares the origin predicate with HTTP, so it has to reject
  // an off-allowlist loopback origin too - and reject it before spawning a PTY.
  it('closes a websocket opened from an untrusted loopback origin', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { env: {}, ptyFactory: pty.factory })
    const ws = fakeSocket(root, '', undefined, 'http://localhost:9999')

    await service.routes(auth()).open(ws)

    expect(ws.closed).toBe(true)
    expect(ws.closeDetails).toEqual({ code: 1008, reason: 'unauthorized' })
    expect(pty.spawns).toEqual([])
  })

  it('spawns the user shell in the resolved workspace cwd', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, {
      env: { SHELL: '/bin/zsh' },
      ptyFactory: pty.factory,
    })
    const ws = fakeSocket(root, 'project')

    await service.routes(auth()).open(ws)

    expect(pty.spawns).toEqual([
      expect.objectContaining({
        cwd: path.join(root, 'project'),
        command: ['/bin/zsh'],
      }),
    ])
    expect(ws.messages[0]).toEqual({
      cwd: path.join(root, 'project'),
      generation: 1,
      shell: '/bin/zsh',
      type: 'ready',
      restoredHistory: false,
    })
  })

  it('opens a registered canonical checkout beneath a symlinked workspace root', async () => {
    const root = await fixtureRoot()
    const alias = path.join(path.dirname(root), 'workspace-alias')
    await symlink(root, alias, 'dir')
    const pty = createFakePtyFactory()
    const service = testService(root, {
      env: { SHELL: '/bin/sh' },
      paths: createWorkspacePaths(alias),
      ptyFactory: pty.factory,
    })
    const ws = fakeSocket(root, 'project')

    await service.routes(auth()).open(ws)

    const canonicalPath = await realpath(path.join(root, 'project'))
    expect(ws.closed).toBe(false)
    expect(pty.spawns).toEqual([expect.objectContaining({ cwd: canonicalPath })])
    expect(ws.messages[0]).toMatchObject({ type: 'ready', cwd: canonicalPath })
  })

  it('refuses a registered checkout replaced by a symlink outside the real workspace root', async () => {
    const root = await fixtureRoot()
    const outside = await fixtureRoot()
    await rm(path.join(root, 'project'), { recursive: true })
    await symlink(outside, path.join(root, 'project'), 'dir')
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const ws = fakeSocket(root, 'project')

    await service.routes(auth()).open(ws)

    expect(ws.closed).toBe(true)
    expect(ws.closeDetails).toEqual({ code: 1008, reason: 'invalid-root' })
    expect(pty.spawns).toEqual([])
  })

  it('falls back from bash to sh when no user shell is available', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory({
      failShells: new Set(['bash']),
    })
    const service = testService(root, {
      env: {},
      ptyFactory: pty.factory,
    })
    const ws = fakeSocket(root, '')

    await service.routes(auth()).open(ws)

    expect(pty.spawns.map((spawn) => spawn.command[0])).toEqual(['bash', 'sh'])
    expect(ws.messages[0]).toMatchObject({ shell: 'sh', type: 'ready' })
  })

  it('ignores malformed messages and normalizes resize bounds', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const ws = fakeSocket(root, '')

    await routes.open(ws)
    const input = new Uint8Array([0x70, 0x77, 0x64, 0x0d, 0xff, 0x80, 0x00])
    routes.message(ws, encodeInput(input).buffer)
    routes.message(ws, { type: 'input', data: 'legacy input' })
    routes.message(ws, { type: 'input', data: 1 })
    routes.message(ws, '{')
    routes.message(ws, {
      cols: TERMINAL_MAX_COLS + 100,
      rows: TERMINAL_MIN_ROWS - 100,
      type: 'resize',
    })

    expect(pty.ptys[0]?.writes).toEqual([input])
    expect(pty.ptys[0]?.resizes).toEqual([[TERMINAL_MAX_COLS, TERMINAL_MIN_ROWS]])
  })

  it('keeps the PTY alive on socket close and on service disposal', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const ws = fakeSocket(root, '')

    await routes.open(ws)
    routes.close(ws)

    expect(pty.ptys).toHaveLength(1)
    expect(pty.ptys[0]?.killed).toBe(false)

    // Service dispose detaches (Plan 149 D7); only a user kill/restart ends the shell.
    await service.dispose()

    expect(pty.ptys[0]?.killed).toBe(false)
  })

  it('does not spawn a PTY when disposed during worktree resolution', async () => {
    const root = await fixtureRoot()
    const resolution = Promise.withResolvers<void>()
    const pty = createFakePtyFactory()
    const service = testService(root, {
      beforeWorktreeResolution: resolution.promise,
      env: {},
      ptyFactory: pty.factory,
    })
    const ws = fakeSocket(root, '')
    const opening = service.routes(auth()).open(ws)

    await service.dispose()
    resolution.resolve()
    await opening

    expect(pty.spawns).toEqual([])
    expect(ws.closed).toBe(true)
  })

  it('reuses the PTY and replays buffered output on reconnect', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, 'project')

    await routes.open(first)
    pty.ptys[0]?.emit(new TextEncoder().encode('streamed-output\r\n'))
    routes.close(first)

    const second = fakeSocket(root, 'project')
    await routes.open(second)

    expect(pty.ptys).toHaveLength(1)
    expect(pty.ptys[0]?.killed).toBe(false)
    expect(second.messages[0]).toMatchObject({ type: 'ready' })
    expect(terminalOutputText(second.messages)).toContain('streamed-output')
    const marker = second.messages.findIndex((message) => message.type === 'replay-complete')
    const replay = second.messages.findIndex((message) => message.type === 'replay')
    expect(marker).toBeGreaterThan(replay)
    expect(replay).toBeGreaterThan(0)

    await service.dispose()
  })

  it('preserves invalid UTF-8 and split characters through live output and replay', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '')
    await routes.open(first)
    const chunks = [new Uint8Array([0xff, 0x00, 0xf0, 0x9f]), new Uint8Array([0x98, 0x80, 0x80])]

    for (const chunk of chunks) pty.ptys[0]?.emit(chunk)
    routes.close(first)
    const second = fakeSocket(root, '')
    await routes.open(second)

    const expected = new Uint8Array([0xff, 0x00, 0xf0, 0x9f, 0x98, 0x80, 0x80])
    expect(terminalOutputBytes(first.messages)).toEqual(expected)
    expect(terminalOutputBytes(second.messages)).toEqual(expected)
  })

  it('sends byte views as binary and control messages as text through Elysia', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const socket = fakeSocket(root, '')
    const frames: unknown[] = []
    const raw = { send: (frame: unknown) => frames.push(frame) }
    socket.send = (frame) => {
      ElysiaWS.prototype.send.call({ raw }, frame)
    }

    await service.routes(auth()).open(socket)
    const bytes = new Uint8Array([0x11, 0xff, 0x00, 0x80, 0x22]).subarray(1, 4)
    pty.ptys[0]?.emit(bytes)

    expect(typeof frames[0]).toBe('string')
    expect(parseTerminalServerMessage(frames[0])).toMatchObject({ type: 'ready' })
    expect(parseTerminalServerMessage(frames[1])).toEqual({ type: 'replay-complete' })
    expect(Buffer.isBuffer(frames[2])).toBe(true)
    expect(frames[2]).toEqual(Buffer.from([0x02, 0xff, 0x00, 0x80]))
  })

  it('keeps exactly the latest 8 MiB for replay even after one oversized chunk', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '')
    await routes.open(first)
    const oversized = Uint8Array.from({ length: 8 * 1024 * 1024 + 31 }, () => 97)
    const tail = new Uint8Array([0xff, 0x80, 0x00])

    pty.ptys[0]?.emit(oversized)
    pty.ptys[0]?.emit(tail)
    routes.close(first)
    const second = fakeSocket(root, '')
    await routes.open(second)

    expect(terminalOutputBytes(first.messages).length).toBe(oversized.length + tail.length)
    const replay = terminalOutputBytes(second.messages)
    expect(replay.length).toBe(8 * 1024 * 1024)
    expect(
      Buffer.compare(replay.subarray(0, -tail.length), oversized.subarray(31 + tail.length)),
    ).toBe(0)
    expect(replay.subarray(-tail.length)).toEqual(tail)
  })

  it('keeps the PTY and its replay when a disconnected socket throws while sending output', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '')
    await routes.open(first)
    first.send = () => {
      throw new TypeError('Socket disconnected')
    }
    const output = new Uint8Array([0xff, 0x00, 0x80])

    expect(() => pty.ptys[0]?.emit(output)).not.toThrow()
    expect(pty.ptys[0]?.killed).toBe(false)
    const second = fakeSocket(root, '')
    await routes.open(second)

    expect(pty.ptys).toHaveLength(1)
    expect(terminalOutputBytes(second.messages)).toEqual(output)
  })

  it('fans out live output without replaying history to existing viewers', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '')
    await routes.open(first)
    pty.ptys[0]?.emit(new TextEncoder().encode('history'))
    const second = fakeSocket(root, '')
    await routes.open(second)

    expect(first.closed).toBe(false)
    expect(terminalOutputText(first.messages)).toBe('history')
    expect(terminalOutputText(second.messages)).toBe('history')
    expect(pty.ptys[0]?.resizes).toEqual([])
    pty.ptys[0]?.emit(new TextEncoder().encode(' live'))
    expect(terminalOutputText(first.messages)).toBe('history live')
    expect(terminalOutputText(second.messages)).toBe('history live')
    routes.close(first)
    await Bun.sleep(10)
    expect(pty.ptys[0]?.killed).toBe(false)
    routes.message(second, encodeInput('input'))
    expect(pty.ptys[0]?.writes).toEqual([new TextEncoder().encode('input')])
    routes.close(second)
    expect(pty.ptys[0]?.killed).toBe(false)
    await service.dispose()
    expect(pty.ptys[0]?.killed).toBe(false)
  })

  it('reports shared dimensions in band only while mode 2048 is enabled', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const socket = fakeSocket(root, '')
    await routes.open(socket)
    // Plain text inside an OSC title does not enable mode 2048, whereas an ESC interrupting OSC starts the CSI.
    pty.ptys[0]?.emit(new TextEncoder().encode('\x1b]0;title [?2048h\x07'))
    routes.message(socket, { type: 'resize', cols: 90, rows: 30 })
    expect(pty.ptys[0]?.writes).toEqual([])
    pty.ptys[0]?.emit(new TextEncoder().encode('\x1b]0;title \x1b[?2048h'))
    routes.message(socket, { type: 'resize', cols: 92, rows: 31 })
    expect(pty.ptys[0]?.writes).toEqual(['\x1b[48;31;92;0;0t'])
    pty.ptys[0]?.emit(new TextEncoder().encode('\x1b[?2048l'))
    pty.ptys[0]?.emit(new TextEncoder().encode('\x1b[?1004;20'))
    pty.ptys[0]?.emit(new TextEncoder().encode('48h'))
    routes.message(socket, { type: 'resize', cols: 100, rows: 35 })
    expect(pty.ptys[0]?.writes).toEqual(['\x1b[48;31;92;0;0t', '\x1b[48;35;100;0;0t'])
    pty.ptys[0]?.emit(new TextEncoder().encode('\x1b[?2048l'))
    routes.message(socket, { type: 'resize', cols: 110, rows: 40 })
    expect(pty.ptys[0]?.writes).toHaveLength(2)
  })

  it('starts truncated UTF-8 replay at a complete character boundary', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '')
    await routes.open(first)
    const bytes = new TextEncoder().encode('😀' + 'x'.repeat(8 * 1024 * 1024 - 2))
    pty.ptys[0]?.emit(bytes.subarray(0, 3))
    pty.ptys[0]?.emit(bytes.subarray(3))
    const second = fakeSocket(root, '')
    await routes.open(second)

    expect(terminalOutputText(first.messages)).toBe('😀' + 'x'.repeat(8 * 1024 * 1024 - 2))
    expect(terminalOutputText(second.messages)).toBe('x'.repeat(8 * 1024 * 1024 - 2))
  })

  it('keeps terminal tab sessions isolated within the same workspace', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, 'project', 'terminal-1')
    const second = fakeSocket(root, 'project', 'terminal-2')

    await routes.open(first)
    await routes.open(second)
    routes.message(first, encodeInput('echo first\r'))
    routes.message(second, encodeInput('echo second\r'))

    expect(pty.ptys).toHaveLength(2)
    expect(pty.ptys[0]?.writes).toEqual([new TextEncoder().encode('echo first\r')])
    expect(pty.ptys[1]?.writes).toEqual([new TextEncoder().encode('echo second\r')])

    await service.dispose()
  })

  it('kills only the disposed terminal tab session', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '', 'terminal-1')
    const second = fakeSocket(root, '', 'terminal-2')

    await routes.open(first)
    await routes.open(second)
    routes.message(first, { type: 'dispose' })

    await expect.poll(() => pty.ptys[0]?.killed).toBe(true)
    expect(pty.ptys[1]?.killed).toBe(false)

    await service.dispose()
  })

  it('keeps detached jobs past the former timeout and replays output on reconnect', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '', 'retained-job')
    await routes.open(first)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      routes.close(first)
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000)
      expect(pty.ptys[0]?.killed).toBe(false)
    } finally {
      vi.useRealTimers()
    }
    pty.ptys[0]?.emit(new TextEncoder().encode('output while detached'))
    const second = fakeSocket(root, '', 'retained-job')
    await routes.open(second)
    expect(pty.ptys).toHaveLength(1)
    expect(terminalOutputText(second.messages)).toBe('output while detached')
    await service.dispose()
    expect(pty.ptys[0]?.killed).toBe(false)
  })

  it('reports the foreground process name while a viewer is attached', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const names = ['bash', 'bash', 'nvim', 'nvim']
    let reads = 0
    const service = testService(root, {
      foregroundProcess: async () => names[Math.min(reads++, names.length - 1)] ?? null,
      processPollMs: 1,
      ptyFactory: pty.factory,
    })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '', 'terminal-1')

    await routes.open(first)
    await expect.poll(() => processNames(first.messages)).toEqual(['bash', 'nvim'])

    const second = fakeSocket(root, '', 'terminal-1')
    await routes.open(second)
    expect(processNames(second.messages)).toEqual(['nvim'])

    routes.close(first)
    routes.close(second)
    const readsAfterDetach = reads
    await Bun.sleep(10)
    expect(reads).toBe(readsAfterDetach)

    await service.dispose()
  })

  it('kills a session by id without a socket', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const ws = fakeSocket(root, '', 'terminal-1')

    await routes.open(ws)
    routes.close(ws)
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))

    expect(await service.kill({ terminalId: 'missing', worktreeId })).toEqual({ killed: false })
    expect(await service.kill({ terminalId: 'terminal-1', worktreeId })).toEqual({ killed: true })
    expect(pty.ptys[0]?.killed).toBe(true)

    await service.dispose()
  })

  it('logs the signal exit of a shell it killed as closed at info', async () => {
    const root = await fixtureRoot()
    const logDir = observedLogDir(root)
    const pty = createFakePtyFactory({ holdUntilExit: true })
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const ws = fakeSocket(root, '', 'terminal-1')
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))

    try {
      await routes.open(ws)
      const killing = service.kill({ terminalId: 'terminal-1', worktreeId })
      await vi.waitFor(() => expect(pty.ptys[0]?.killed).toBe(true))
      pty.ptys[0]?.exit(129, 'SIGHUP')

      expect(await killing).toEqual({ killed: true })
      expect(await terminalSessionEvents(logDir)).toEqual([
        expect.objectContaining({ exitCode: 129, level: 'info', outcome: 'closed' }),
      ])
    } finally {
      await resetObservabilityForTests()
    }
  })

  it('warns when a shell exits non-zero without being asked to', async () => {
    const root = await fixtureRoot()
    const logDir = observedLogDir(root)
    const pty = createFakePtyFactory({ holdUntilExit: true })
    const service = testService(root, { ptyFactory: pty.factory })
    const ws = fakeSocket(root, '', 'terminal-1')

    try {
      await service.routes(auth()).open(ws)
      pty.ptys[0]?.exit(137, 'SIGKILL')
      await vi.waitFor(() => expect(ws.closed).toBe(true))

      expect(pty.ptys[0]?.killed).toBe(false)
      expect(await terminalSessionEvents(logDir)).toEqual([
        expect.objectContaining({ exitCode: 137, level: 'warn', outcome: 'failed' }),
      ])
    } finally {
      await resetObservabilityForTests()
    }
  })

  it('persists request and claim before the PTY factory can spawn', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const observations: string[] = []
    const pty = createFakePtyFactory({
      onSpawn: () => {
        observations.push(
          ...fixture.database
            .select()
            .from(projectionTerminalLeases)
            .all()
            .map((lease) => lease.state),
        )
      },
    })
    const service = testService(root, { ptyFactory: pty.factory })
    await service.routes(auth()).open(fakeSocket(root, ''))
    expect(observations).toEqual(['claimed'])
  })

  it('holds process ownership after exit until a failed end transaction is retried successfully', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    await service.routes(auth()).open(fakeSocket(root, ''))
    fixture.sqlite
      .exec(`CREATE TEMP TRIGGER terminal_end_failure BEFORE UPDATE ON projection_terminal_leases
      WHEN NEW.state = 'ended' BEGIN SELECT RAISE(FAIL, 'storage failure'); END`)
    pty.ptys[0]?.exit(0)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(service.hasWorktreeRuntime(worktreeId)).toBe(true)
    expect(
      requireWorktree(await fixture.engine.readModelSnapshot(), worktreeId).activeTerminalCount,
    ).toBe(1)
    expect(fixture.engine.worktreeExecutionGate.tryAcquireExclusive(worktreeId)).toEqual({
      acquired: false,
      reason: 'active-terminal',
    })
    fixture.sqlite.exec('DROP TRIGGER terminal_end_failure')
    await expect.poll(() => service.hasWorktreeRuntime(worktreeId)).toBe(false)
    expect(
      requireWorktree(await fixture.engine.readModelSnapshot(), worktreeId).activeTerminalCount,
    ).toBe(0)
  })

  it('keeps its durable lease and gate through service dispose, detached not killed', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const pty = createFakePtyFactory({ holdUntilExit: true })
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const socket = fakeSocket(root, '')
    await routes.open(socket)
    expect(
      requireWorktree(await fixture.engine.readModelSnapshot(), worktreeId).activeTerminalCount,
    ).toBe(1)
    expect(fixture.engine.worktreeExecutionGate.tryAcquireExclusive(worktreeId)).toEqual({
      acquired: false,
      reason: 'active-terminal',
    })
    routes.close(socket)

    // A shutdown detaches (Plan 149 D7): the shell, its lease and the gate all survive.
    await service.dispose()

    expect(pty.ptys[0]?.killed).toBe(false)
    expect(service.hasWorktreeRuntime(worktreeId)).toBe(false)
    expect(
      requireWorktree(await fixture.engine.readModelSnapshot(), worktreeId).activeTerminalCount,
    ).toBe(1)
    expect([...(await fixture.engine.readModelSnapshot()).terminalLeases.values()][0]?.state).toBe(
      'active',
    )
    expect(fixture.engine.worktreeExecutionGate.tryAcquireExclusive(worktreeId)).toEqual({
      acquired: false,
      reason: 'active-terminal',
    })
  })

  it('retains ownership and reports a rejected native exit promise', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const pty = createFakePtyFactory({ holdUntilExit: true })
    const service = testService(root, { ptyFactory: pty.factory })
    const socket = fakeSocket(root, '')
    await service.routes(auth()).open(socket)

    pty.ptys[0]?.fail(new TypeError('Native terminal completion failed'))

    await expect.poll(() => socket.closed).toBe(true)
    expect(socket.messages.some((message) => message.type === 'error')).toBe(true)
    expect(service.hasWorktreeRuntime(worktreeId)).toBe(true)
    expect(
      requireWorktree(await fixture.engine.readModelSnapshot(), worktreeId).activeTerminalCount,
    ).toBe(1)
    expect(fixture.engine.worktreeExecutionGate.tryAcquireExclusive(worktreeId)).toEqual({
      acquired: false,
      reason: 'active-terminal',
    })
    // Dispose detaches; a service that already failed native cleanup still forgets the session.
    await service.dispose()
    expect(service.hasWorktreeRuntime(worktreeId)).toBe(false)
  })

  it('ends a requested lease when cleanup already holds the execution gate', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const exclusive = fixture.engine.worktreeExecutionGate.tryAcquireExclusive(worktreeId)
    expect(exclusive.acquired).toBe(true)
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const socket = fakeSocket(root, '')
    await service.routes(auth()).open(socket)
    expect(socket.closed).toBe(true)
    expect(pty.spawns).toHaveLength(0)
    expect(
      requireWorktree(await fixture.engine.readModelSnapshot(), worktreeId).activeTerminalCount,
    ).toBe(0)
    expect([...(await fixture.engine.readModelSnapshot()).terminalLeases.values()][0]?.state).toBe(
      'ended',
    )
    if (exclusive.acquired) exclusive.release()
  })

  it('never spawns for a socket closed while its durable lease is being claimed', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const claimed = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const pty = createFakePtyFactory()
    const service = testService(root, {
      ptyFactory: pty.factory,
      lifecycle: {
        begin: async (id) => {
          const lease = await fixture.engine.beginTerminalLease(id)
          claimed.resolve()
          await resume.promise
          return lease
        },
      },
    })
    const routes = service.routes(auth())
    const socket = fakeSocket(root, '')
    const opening = routes.open(socket)
    await claimed.promise
    routes.close(socket)
    resume.resolve()
    await opening
    expect(pty.spawns).toHaveLength(0)
    expect(
      requireWorktree(await fixture.engine.readModelSnapshot(), worktreeId).activeTerminalCount,
    ).toBe(0)
  })

  it('ends an immediately completed PTY without activating its ended lease', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const pty = createFakePtyFactory({ immediateExit: 0 })
    const service = testService(root, { ptyFactory: pty.factory })
    const socket = fakeSocket(root, '')
    await service.routes(auth()).open(socket)

    await expect.poll(() => service.hasWorktreeRuntime(worktreeId)).toBe(false)
    const exitIndex = socket.messages.findIndex((message) => message.type === 'exit')
    expect(exitIndex).toBeGreaterThanOrEqual(0)
    expect(socket.messages.slice(exitIndex + 1).some((message) => message.type === 'ready')).toBe(
      false,
    )
    expect([...(await fixture.engine.readModelSnapshot()).terminalLeases.values()][0]?.state).toBe(
      'ended',
    )
    expect(
      requireWorktree(await fixture.engine.readModelSnapshot(), worktreeId).activeTerminalCount,
    ).toBe(0)
  })

  it('reconnects to the same native shell after eleven detached minutes', async () => {
    const root = await fixtureRoot()
    const host = await nativeHost()
    const service = testService(root, {
      env: { HOME: root, PATH: process.env.PATH, SHELL: '/bin/sh' },
      ptyFactory: host.factory,
    })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '', 'native-retained-job')
    await routes.open(first)
    routes.message(first, encodeInput('RETAINED_JOB=survived; echo READY_TO_DETACH\n'))
    await waitForTerminalOutput(first.messages, 'READY_TO_DETACH\r\n')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      routes.close(first)
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000)
    } finally {
      vi.useRealTimers()
    }
    const second = fakeSocket(root, '', 'native-retained-job')
    await routes.open(second)
    routes.message(second, encodeInput('printf "retained:%s\\n" "$RETAINED_JOB"\n'))
    await waitForTerminalOutput(second.messages, 'retained:survived')
    await service.dispose()
  })

  it('restores raw history after service restart', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const firstService = testService(root, { ptyFactory: pty.factory })
    const first = fakeSocket(root, '', 'restart-history')
    await firstService.routes(auth()).open(first)
    const bytes = new Uint8Array([0xff, 0, 0xf0, 0x9f, 0x98, 0x80])
    pty.ptys[0]?.emit(bytes)
    await firstService.dispose()
    expect(pty.ptys[0]?.killed).toBe(false)
    const secondService = testService(root, { ptyFactory: pty.factory })
    const second = fakeSocket(root, '', 'restart-history')
    await secondService.routes(auth()).open(second)
    expect(pty.ptys).toHaveLength(2)
    expect(Buffer.from(terminalOutputBytes(second.messages))).toEqual(
      Buffer.concat([bytes, INTERRUPTION_MESSAGE]),
    )
    expect(second.messages).toContainEqual(
      expect.objectContaining({ type: 'ready', restoredHistory: true }),
    )
  })

  it('clears all viewers and persisted replay without ending the process', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '', 'shared-clear')
    const second = fakeSocket(root, '', 'shared-clear')
    await routes.open(first)
    await routes.open(second)
    pty.ptys[0]?.emit(Buffer.from('private output'))
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    await service.clear({ worktreeId, terminalId: 'shared-clear' })
    expect(first.messages.at(-1)).toEqual({ type: 'cleared' })
    expect(second.messages.at(-1)).toEqual({ type: 'cleared' })
    expect(pty.ptys[0]?.killed).toBe(false)
    expect(pty.ptys[0]?.writes).toEqual([])
    const third = fakeSocket(root, '', 'shared-clear')
    await routes.open(third)
    expect(terminalOutputBytes(third.messages)).toHaveLength(0)
    pty.ptys[0]?.emit(Buffer.from('new output'))
    await service.kill({ worktreeId, terminalId: 'shared-clear' })
    const reopened = fakeSocket(root, '', 'shared-clear')
    await routes.open(reopened)
    expect(terminalOutputBytes(reopened.messages)).toHaveLength(0)
    expect(reopened.messages[0]).toMatchObject({ type: 'ready', restoredHistory: false })
  })

  it('serializes clear behind an opening terminal so stale history cannot return', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const firstService = testService(root, { ptyFactory: pty.factory })
    await firstService.routes(auth()).open(fakeSocket(root, '', 'opening-clear'))
    pty.ptys[0]?.emit(Buffer.from('old output'))
    await firstService.dispose()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const fixture = requiredFixture(root)
    const service = testService(root, {
      ptyFactory: pty.factory,
      lifecycle: {
        begin: async (id) => {
          entered.resolve()
          await release.promise
          return fixture.engine.beginTerminalLease(id)
        },
      },
    })
    const routes = service.routes(auth())
    const socket = fakeSocket(root, '', 'opening-clear')
    const opening = routes.open(socket)
    await entered.promise
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const clearing = service.clear({ worktreeId, terminalId: 'opening-clear' })
    release.resolve()
    await Promise.all([opening, clearing])
    expect(socket.messages.at(-1)).toEqual({ type: 'cleared' })
    pty.ptys[1]?.emit(Buffer.from('after clear'))
    const next = fakeSocket(root, '', 'opening-clear')
    await routes.open(next)
    expect(terminalOutputText(next.messages)).toBe('after clear')
  })

  it('warns about a failed history write and still sends live output', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const socket = fakeSocket(root, '', 'failed-history-write')
    await service.routes(auth()).open(socket)
    fixture.sqlite.run(
      "CREATE TRIGGER refuse_history_append BEFORE INSERT ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'history write failed'); END",
    )
    try {
      pty.ptys[0]?.emit(Buffer.from('live output'))
      await expect
        .poll(() => socket.messages)
        .toContainEqual({
          type: 'warning',
          message: 'Terminal output could not be saved for reconnect.',
        })
      expect(terminalOutputText(socket.messages)).toBe('live output')
      expect(socket.closed).toBe(false)
    } finally {
      fixture.sqlite.run('DROP TRIGGER refuse_history_append')
    }
  })

  it.each(['connected', 'reopened', 'ring gap'] as const)(
    'recovers unsaved terminal bytes after history write failure while %s',
    async (recovery) => {
      const root = await fixtureRoot()
      const fixture = requiredFixture(root)
      const host = await fakeHost()
      const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
      const key = terminalSessionKey(worktreeId, 'storage-recovery')
      const server = testService(root, { hostClient: host.connect() })
      const socket = fakeSocket(root, '', 'storage-recovery')
      await server.routes(auth()).open(socket)
      const session = [...host.sessions.values()][0]!
      const saved = 'saved;'
      const missing = 'missing;'
      const tail = 'x'.repeat(64 * 1024) + 'tail;'
      const offset = saved.length
      const expected = saved + missing + tail
      host.write(session.session, saved)
      const read = () => new TerminalHistory(fixture.database, key)
      await expect.poll(() => read().offset).toBe(offset)

      fixture.sqlite.run(
        "CREATE TRIGGER refuse_storage BEFORE INSERT ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'storage fixture refused'); END",
      )
      try {
        host.write(session.session, missing)
        await expect
          .poll(() => socket.messages)
          .toContainEqual({
            type: 'warning',
            message: 'Terminal output could not be saved for reconnect.',
          })
        host.write(session.session, tail)
        await waitForTerminalOutput(socket.messages, 'tail;')
        expect(read().offset).toBe(offset)
        expect(terminalOutputText(socket.messages)).toBe(expected)
        if (recovery !== 'connected') await server.dispose()
      } finally {
        fixture.sqlite.run('DROP TRIGGER refuse_storage')
      }

      if (recovery === 'ring gap') session.replayFrom = offset + missing.length
      if (recovery !== 'connected') {
        const next = testService(root, { hostClient: host.connect() })
        await next.reattach()
      }
      await expect.poll(() => read().offset).toBe(expected.length)
      const history = Buffer.concat(read().values()).toString()
      if (recovery === 'ring gap') {
        expect(history).toBe(
          saved + '\r\nTerminal output is unavailable for part of this session.\r\n' + tail,
        )
        expect(
          fixture.database
            .select()
            .from(terminalHistoryChunks)
            .all()
            .find((chunk) => chunk.kind === 'gap'),
        ).toMatchObject({ startOffset: offset, endOffset: offset + missing.length })
        return
      }
      expect(history).toBe(expected)
      expect(terminalOutputText(socket.messages)).toBe(expected)
    },
  )

  it('reports failed history cleanup instead of claiming kill succeeded', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    await routes.open(fakeSocket(root, '', 'failed-delete'))
    pty.ptys[0]?.emit(Buffer.from('retained until cleanup'))
    fixture.sqlite.run(
      "CREATE TRIGGER refuse_history_delete BEFORE DELETE ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'history cleanup failed'); END",
    )
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    try {
      await expect(service.kill({ worktreeId, terminalId: 'failed-delete' })).rejects.toMatchObject(
        { code: 'terminal.CLEANUP_UNCONFIRMED' },
      )
    } finally {
      fixture.sqlite.run('DROP TRIGGER refuse_history_delete')
    }
    await routes.open(fakeSocket(root, '', 'failed-delete'))
    await expect.poll(() => service.hasWorktreeRuntime(worktreeId)).toBe(false)
    const reopened = fakeSocket(root, '', 'failed-delete')
    await routes.open(reopened)
    expect(terminalOutputBytes(reopened.messages)).toHaveLength(0)
  })

  it('does not scan completed agent history again after a service restart', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const sessionId = v.parse(sessionIdSchema, '00000000-0000-4000-8000-000000000001')
    await testService(root).closeSessionTerminals(sessionId)
    fixture.sqlite.run(
      "CREATE TRIGGER detect_history_scan BEFORE DELETE ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'history scanned again'); END",
    )
    fixture.database
      .insert(terminalHistoryChunks)
      .values({
        owner: JSON.stringify(['other-worktree', 'agent', sessionId]),
        sequence: 1,
        data: Buffer.from('scan detector'),
      })
      .run()
    try {
      await expect(testService(root).closeSessionTerminals(sessionId)).resolves.toEqual({
        closed: 0,
      })
    } finally {
      fixture.sqlite.run('DROP TRIGGER detect_history_scan')
    }
  })

  it('refuses an agent terminal whose open was in flight when the session was cleaned up', async () => {
    const root = await fixtureRoot()
    const sessionId = v.parse(sessionIdSchema, '00000000-0000-4000-8000-000000000002')
    const pty = createFakePtyFactory()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const service = testService(root, {
      ptyFactory: pty.factory,
      resolveAgentSession: async () => {
        entered.resolve()
        await release.promise
        return { command: ['agent'], env: {}, release() {}, async reconcile() {} }
      },
    })
    const socket = fakeSocket(root, '', 'agent-racing-delete')
    const agentSocket = {
      ...socket,
      data: { ...socket.data, query: { ...socket.data.query, agentSessionId: sessionId } },
    }
    const opening = service.routes(auth()).open(agentSocket)
    await entered.promise
    await expect(service.closeSessionTerminals(sessionId)).resolves.toEqual({ closed: 0 })
    release.resolve()
    await opening
    expect(pty.ptys).toHaveLength(0)
    expect(agentSocket.closeDetails).toEqual({ code: 1008, reason: 'session-deleted' })
  })

  it('refuses unconfirmed agent cleanup and preserves history until retry succeeds', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const sessionId = v.parse(sessionIdSchema, '00000000-0000-4000-8000-000000000001')
    const pty = createFakePtyFactory()
    let failReconcile = true
    const service = testService(root, {
      ptyFactory: pty.factory,
      resolveAgentSession: async () => ({
        command: ['agent'],
        env: {},
        release() {},
        async reconcile() {
          if (failReconcile) throw new Error('reconciliation failed')
        },
      }),
    })
    const socket = fakeSocket(root, '', 'agent-cleanup')
    const agentSocket = {
      ...socket,
      data: { ...socket.data, query: { ...socket.data.query, agentSessionId: sessionId } },
    }
    await service.routes(auth()).open(agentSocket)
    expect(pty.ptys).toHaveLength(1)
    pty.ptys[0]!.emit(Buffer.from('retained agent output'))
    await expect(service.closeSessionTerminals(sessionId)).rejects.toMatchObject({
      code: 'terminal.CLEANUP_UNCONFIRMED',
    })
    expect(fixture.database.select().from(terminalHistoryChunks).all()).not.toHaveLength(0)
    failReconcile = false
    await expect(service.closeSessionTerminals(sessionId)).resolves.toEqual({ closed: 1 })
    expect(fixture.database.select().from(terminalHistoryChunks).all()).toHaveLength(0)
  })

  it('restarts only the selected shell, preserves viewers and dimensions, and removes old replay', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '', 'restart-target')
    const second = fakeSocket(root, '', 'restart-target')
    const other = fakeSocket(root, '', 'other-target')
    await routes.open(first)
    await routes.open(second)
    await routes.open(other)
    pty.ptys[0]?.emit(Buffer.from('before restart'))
    routes.message(first, { type: 'resize', cols: 100, rows: 35 })
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    await expect(service.restart({ worktreeId, terminalId: 'restart-target' })).resolves.toEqual({
      restarted: true,
    })
    expect(pty.ptys).toHaveLength(3)
    expect(pty.ptys[0]?.killed).toBe(true)
    expect(pty.ptys[1]?.killed).toBe(false)
    expect(pty.spawns[2]).toMatchObject({ cols: 100, rows: 35 })
    expect(first.closed).toBe(false)
    expect(second.closed).toBe(false)
    expect(first.messages.filter((message) => message.type === 'cleared')).toHaveLength(1)
    expect(second.messages.filter((message) => message.type === 'cleared')).toHaveLength(1)
    expect(first.messages.some((message) => message.type === 'exit')).toBe(false)
    for (const viewer of [first, second]) {
      const cleared = viewer.messages.findIndex((message) => message.type === 'cleared')
      const replacement = viewer.messages.slice(cleared + 1)
      expect(replacement.filter((message) => message.type === 'replay-complete')).toHaveLength(1)
      expect(replacement.findIndex((message) => message.type === 'ready')).toBeLessThan(
        replacement.findIndex((message) => message.type === 'replay-complete'),
      )
    }
    routes.message(second, encodeInput('replacement input'))
    expect(pty.ptys[2]?.writes).toContainEqual(Buffer.from('replacement input'))
    pty.ptys[2]?.emit(Buffer.from('replacement output'))
    const third = fakeSocket(root, '', 'restart-target')
    await routes.open(third)
    expect(terminalOutputText(third.messages)).toBe('replacement output')
    expect(
      requireWorktree(await requiredFixture(root).engine.readModelSnapshot(), worktreeId)
        .activeTerminalCount,
    ).toBe(2)
  })

  it('restarts an exited detached terminal immediately without requiring a viewer', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    const first = fakeSocket(root, '', 'detached-restart')
    await routes.open(first)
    routes.close(first)
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    await service.restart({ worktreeId, terminalId: 'detached-restart' })
    expect(pty.ptys).toHaveLength(2)
    expect(pty.ptys[0]?.killed).toBe(true)
    expect(pty.ptys[1]?.killed).toBe(false)
    expect(service.hasWorktreeRuntime(worktreeId)).toBe(true)
  })

  it('replaces a real native shell without disconnecting its viewer', async () => {
    const root = await fixtureRoot()
    const host = await nativeHost()
    const service = testService(root, {
      env: { HOME: root, PATH: process.env.PATH, SHELL: '/bin/sh' },
      ptyFactory: host.factory,
    })
    const routes = service.routes(auth())
    const socket = fakeSocket(root, '', 'native-restart')
    await routes.open(socket)
    routes.message(
      socket,
      encodeInput('RESTART_TOKEN=old; printf "before:%s\\n" "$RESTART_TOKEN"\n'),
    )
    await waitForTerminalOutput(socket.messages, 'before:old')
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    await service.restart({ worktreeId, terminalId: 'native-restart' })
    expect(socket.closed).toBe(false)
    expect(socket.messages.filter((message) => message.type === 'ready')).toHaveLength(2)
    routes.message(socket, encodeInput('printf "after:%s\\n" "${RESTART_TOKEN-unset}"\n'))
    await waitForTerminalOutput(socket.messages, 'after:unset')
    await service.dispose()
  })

  it('keeps the original native shell and its history when restart termination is refused', async () => {
    const root = await fixtureRoot()
    const host = await nativeHost()
    const { engine, database } = requiredFixture(root)
    const service = testService(root, {
      env: { HOME: root, PATH: process.env.PATH, SHELL: '/bin/sh' },
      ptyFactory: host.factory,
      lifecycle: {
        begin: async (id, key) => ({
          ...(await engine.beginTerminalLease(id, key)),
          terminate: async () => {
            throw new TypeError('Termination refused by the fixture')
          },
        }),
      },
    })
    const routes = service.routes(auth())
    const terminalId = 'refused-restart'
    const socket = fakeSocket(root, '', terminalId)
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    await routes.open(socket)
    routes.message(
      socket,
      encodeInput('RESTART_TOKEN=original; printf "before:%s\\n" "$RESTART_TOKEN"\n'),
    )
    await waitForTerminalOutput(socket.messages, 'before:original')
    await expect(service.restart({ worktreeId, terminalId })).rejects.toMatchObject({
      code: 'terminal.RESTART_UNCONFIRMED',
    })
    expect(socket.messages).toContainEqual({
      type: 'warning',
      message: 'Termination refused by the fixture',
    })
    expect(socket.closed).toBe(false)
    routes.message(socket, encodeInput('printf "after:%s\\n" "$RESTART_TOKEN"; exit 7\n'))
    await waitForTerminalOutput(socket.messages, 'after:original')
    await expect.poll(() => service.hasWorktreeRuntime(worktreeId)).toBe(false)
    expect(socket.messages.at(-1)).toEqual({ type: 'exit', exitCode: 7 })
    expect(socket.closed).toBe(true)
    const history = new TerminalHistory(database, terminalSessionKey(worktreeId, terminalId))
    expect(Buffer.concat(history.values()).toString()).toContain('after:original')
  })

  it.each([
    'refused during exit',
    'refused after exit',
    'accepted',
    'replacement refused',
  ] as const)('settles the original viewer for restart outcome %s', async (decision) => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const { engine, database } = requiredFixture(root)
    const terminating = Promise.withResolvers<void>()
    const termination = Promise.withResolvers<void>()
    const ending = Promise.withResolvers<void>()
    const finishExit = Promise.withResolvers<void>()
    let first = true
    const service = testService(root, {
      ptyFactory: pty.factory,
      lifecycle: {
        begin: async (id, key) => {
          if (!first && decision === 'replacement refused')
            throw new TypeError('Replacement refused by the fixture')
          const lease = await engine.beginTerminalLease(id, key)
          if (!first) return lease
          first = false
          return {
            ...lease,
            terminate: () => {
              terminating.resolve()
              return termination.promise
            },
            end: async () => {
              ending.resolve()
              await finishExit.promise
              await lease.end()
            },
          }
        },
      },
    })
    const terminalId = 'exit-during-restart'
    const socket = fakeSocket(root, '', terminalId)
    const close = vi.spyOn(socket, 'close')
    const routes = service.routes(auth())
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    await routes.open(socket)
    pty.ptys[0]!.emit(Buffer.from('original history'))
    const restarting = service.restart({ worktreeId, terminalId })
    const result = restarting.catch((error: unknown) => error)
    try {
      await terminating.promise
      pty.ptys[0]!.exit(7)
      await ending.promise
      if (decision === 'refused after exit') {
        finishExit.resolve()
        await expect.poll(() => service.hasWorktreeRuntime(worktreeId)).toBe(false)
      }
      expect(socket.messages.filter((message) => message.type === 'exit')).toEqual([])
      expect(close).not.toHaveBeenCalled()
      if (decision === 'refused during exit' || decision === 'refused after exit')
        termination.reject(new TypeError('Termination refused by the fixture'))
      else termination.resolve()
      if (decision === 'refused during exit') {
        await expect
          .poll(() => socket.messages.at(-1))
          .toEqual({ type: 'warning', message: 'Termination refused by the fixture' })
        expect(close).not.toHaveBeenCalled()
      }
      finishExit.resolve()
      if (decision === 'accepted') {
        expect(await result).toEqual({ restarted: true })
        expect(socket.messages.filter((message) => message.type === 'ready')).toHaveLength(2)
        expect(socket.messages.filter((message) => message.type === 'exit')).toEqual([])
        expect(close).not.toHaveBeenCalled()
        return
      }
      expect(await result).toMatchObject(
        decision === 'replacement refused'
          ? { message: 'Replacement refused by the fixture' }
          : { code: 'terminal.RESTART_UNCONFIRMED' },
      )
      expect(socket.messages.filter((message) => message.type === 'exit')).toEqual([
        { type: 'exit', exitCode: 7 },
      ])
      expect(close).toHaveBeenCalledOnce()
      expect(pty.ptys).toHaveLength(1)
      expect(service.hasWorktreeRuntime(worktreeId)).toBe(false)
      const history = new TerminalHistory(database, terminalSessionKey(worktreeId, terminalId))
      expect(Buffer.concat(history.values()).toString()).toBe('original history')
    } finally {
      termination.resolve()
      finishExit.resolve()
      await result
    }
  })

  it('retries an exited lease on the next restart after finalization was refused', async () => {
    const root = await fixtureRoot()
    const { engine } = requiredFixture(root)
    const pty = createFakePtyFactory()
    let attempts = 0
    const service = testService(root, {
      ptyFactory: pty.factory,
      lifecycle: {
        begin: async (id, key) => {
          const lease = await engine.beginTerminalLease(id, key)
          if (attempts !== 0) return lease
          return {
            ...lease,
            end: async () => {
              attempts += 1
              if (attempts === 1) throw new TypeError('Lease finalization refused by the fixture')
              await lease.end()
            },
          }
        },
      },
    })
    const terminalId = 'retry-exited-lease'
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const original = fakeSocket(root, '', terminalId)
    const close = vi.spyOn(original, 'close')
    const routes = service.routes(auth())
    await routes.open(original)
    await expect(service.restart({ worktreeId, terminalId })).rejects.toMatchObject({
      code: 'terminal.RESTART_UNCONFIRMED',
    })
    expect(attempts).toBe(1)
    expect(original.messages.filter((frame) => frame.type === 'exit')).toHaveLength(1)
    expect(close).toHaveBeenCalledOnce()
    await expect(service.restart({ worktreeId, terminalId })).resolves.toEqual({ restarted: true })
    expect(attempts).toBe(2)
    expect(close).toHaveBeenCalledOnce()
    expect(original.messages.filter((frame) => frame.type === 'exit')).toHaveLength(1)
    expect(pty.ptys).toHaveLength(2)
    const reopened = fakeSocket(root, '', terminalId)
    await routes.open(reopened)
    routes.message(reopened, encodeInput('replacement input'))
    expect(pty.ptys[1]?.writes).toContainEqual(Buffer.from('replacement input'))
  })

  it('disposes the current shell when its tab closes during replacement activation', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const { service, activating, activate } = serviceWithHeldReplacement(root, pty)
    const terminalId = 'close-during-activation'
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const routes = service.routes(auth())
    const viewer = fakeSocket(root, '', terminalId)
    await routes.open(viewer)
    const restarting = service.restart({ worktreeId, terminalId })
    try {
      await activating.promise
      routes.message(viewer, { type: 'dispose' })
      routes.close(viewer)
      activate.resolve()
      await restarting
      await expect.poll(() => pty.ptys[1]?.killed).toBe(true)
      await expect.poll(() => service.hasWorktreeRuntime(worktreeId)).toBe(false)
    } finally {
      activate.resolve()
      await restarting.catch(() => {})
    }
  })

  it('delivers replacement startup output and warnings once even when history rejects an append', async () => {
    const root = await fixtureRoot()
    const { sqlite } = requiredFixture(root)
    const pty = createFakePtyFactory()
    const { service, activating, activate } = serviceWithHeldReplacement(root, pty)
    const terminalId = 'replacement-prompt'
    const pendingPrompt = 'unsaved prompt\n' + 'x'.repeat(HISTORY_FLUSH_BYTES)
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const routes = service.routes(auth())
    const first = fakeSocket(root, '', terminalId)
    const second = fakeSocket(root, '', terminalId)
    const send = first.send.bind(first)
    first.send = (frame) => {
      send(frame)
      if (parseTerminalServerMessage(frame)?.type === 'ready')
        pty.ptys[1]?.emit(Buffer.from('during handoff\n'))
    }
    await routes.open(first)
    await routes.open(second)
    const afterInitialReady = first.messages.length
    const restarting = service.restart({ worktreeId, terminalId })
    try {
      await activating.promise
      sqlite.run(
        "CREATE TRIGGER refuse_startup_append BEFORE INSERT ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'startup append refused'); END",
      )
      try {
        pty.ptys[1]!.emit(Buffer.from(pendingPrompt))
      } finally {
        sqlite.run('DROP TRIGGER refuse_startup_append')
      }
      pty.ptys[1]!.emit(Buffer.from('saved output\n'))
      expect(first.messages.slice(afterInitialReady)).toEqual([])
      activate.resolve()
      await restarting
      pty.ptys[1]!.emit(Buffer.from('live output\n'))
      for (const viewer of [first, second]) {
        const frames = viewer.messages.slice(
          viewer.messages.findIndex((frame) => frame.type === 'cleared'),
        )
        expect(frames.map((frame) => frame.type)).toEqual([
          'cleared',
          'ready',
          'replay-complete',
          'warning',
          'output',
          'output',
          'output',
          'output',
        ])
        expect(terminalOutputText(frames)).toBe(
          pendingPrompt + 'saved output\nduring handoff\nlive output\n',
        )
        expect(viewer.closed).toBe(false)
      }
    } finally {
      activate.resolve()
      await restarting.catch(() => {})
    }
  })

  it('spawns a native shell beneath the terminal host and streams its output', async () => {
    const root = await fixtureRoot()
    const host = await nativeHost()
    const service = testService(root, {
      env: {
        HOME: root,
        PATH: process.env.PATH,
        SHELL: '/bin/sh',
      },
      ptyFactory: host.factory,
    })
    const routes = service.routes(auth())
    const ws = fakeSocket(root, '')

    await routes.open(ws)
    routes.message(
      ws,
      encodeInput('printf \'\\137\\137PTY_PARENT:%s\\137\\137\\n\' "$PPID"; exit\n'),
    )

    const hostPid = (await host.client.host()).pid
    await waitForTerminalOutput(ws.messages, `__PTY_PARENT:${hostPid}__`)
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    await expect.poll(() => service.hasWorktreeRuntime(worktreeId)).toBe(false)
    expect(ws.messages.at(-1)).toEqual({ type: 'exit', exitCode: 0 })
    expect(hostPid).not.toBe(process.pid)
  })

  it('detaches every session on dispose, leaving the shell alive in the host', async () => {
    const root = await fixtureRoot()
    const host = await nativeHost()
    const service = testService(root, {
      env: { HOME: root, PATH: process.env.PATH, SHELL: '/bin/sh' },
      hostClient: host.client,
    })
    const routes = service.routes(auth())
    const socket = fakeSocket(root, '', 'detach-term')
    await routes.open(socket)
    routes.message(socket, encodeInput('printf "PID:%s\\n" "$$"\n'))
    await waitForTerminalOutput(socket.messages, /PID:\d+/)

    await service.dispose()

    const sessions = await host.connect().list()
    expect(sessions.filter((session) => !session.exited)).toHaveLength(1)
  })

  it.each(['after recovery', 'during recovery', 'after clearing history'] as const)(
    'preserves the shell when a browser reconnects %s',
    async (timing) => {
      const root = await fixtureRoot()
      const host = await nativeHost()
      const env = { HOME: root, PATH: process.env.PATH, SHELL: '/bin/sh' }
      const serviceA = testService(root, { env, hostClient: host.client })
      const routesA = serviceA.routes(auth())
      const socketA = fakeSocket(root, '', 'reattach-term')
      await routesA.open(socketA)
      routesA.message(socketA, encodeInput('printf "PID:%s\\n" "$$"\n'))
      await waitForTerminalOutput(socketA.messages, /PID:\d+/)
      const pid = terminalOutputText(socketA.messages).match(/PID:(\d+)/)?.[1]
      if (!pid) throw new TypeError('Missing pid marker in the first shell output')

      if (timing === 'after clearing history') {
        await serviceA.clear({
          worktreeId: v.parse(worktreeIdSchema, registrations.get(root)),
          terminalId: 'reattach-term',
        })
      }
      await serviceA.dispose()

      const serviceB = testService(root, { env, hostClient: host.connect() })
      const recovering = serviceB.reattach()
      if (timing === 'after recovery') await recovering
      const routesB = serviceB.routes(auth())
      const socketB = fakeSocket(root, '', 'reattach-term')
      await Promise.all([recovering, routesB.open(socketB)])
      // Replayed from the persisted history, not from a fresh spawn.
      if (timing !== 'after clearing history')
        await waitForTerminalOutput(socketB.messages, `PID:${pid}`)
      routesB.message(socketB, encodeInput('printf "PID2:%s\\n" "$$"\n'))
      await waitForTerminalOutput(socketB.messages, `PID2:${pid}`)
      if (timing === 'after clearing history')
        expect(terminalOutputText(socketB.messages)).not.toContain(`PID:${pid}`)
    },
  )

  it('continues recovery and admits terminal operations after one lease attachment fails', async () => {
    const root = await fixtureRoot()
    const host = await nativeHost()
    const env = { HOME: root, PATH: process.env.PATH, SHELL: '/bin/sh' }
    const first = testService(root, { env, hostClient: host.client })
    await first.routes(auth()).open(fakeSocket(root, '', 'failed'))
    await first.routes(auth()).open(fakeSocket(root, '', 'survived'))
    await first.dispose()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const next = testService(root, {
      env,
      hostClient: host.connect(),
      resolveAdoptedLease: async (key) => {
        if (key === terminalSessionKey(worktreeId, 'failed'))
          throw new TypeError('Recovery fixture failure')
        return fixtures.get(root)!.engine.adoptedLeaseForKey(key)
      },
    })
    await expect(next.reattach()).resolves.toBeUndefined()
    expect(next.hasWorktreeRuntime(worktreeId)).toBe(true)
    await expect(next.clear({ worktreeId, terminalId: 'failed' })).resolves.toEqual({
      cleared: true,
    })
    const socket = fakeSocket(root, '', 'new-terminal')
    await next.routes(auth()).open(socket)
    expect(socket.messages.some((message) => message.type === 'ready')).toBe(true)
  })

  it('persists the causal error when the boot host listing times out', async () => {
    const root = await fixtureRoot()
    const host = await fakeHost()
    const logDir = observedLogDir(root)
    const service = testService(root, { hostClient: host.connect({ requestTimeoutMs: 100 }) })
    host.unanswered.add('list')

    try {
      expect(await service.listHostSessions()).toBeNull()
      await service.reattach()
      await expect(service.probeHost()).rejects.toMatchObject({
        internal: { reason: 'no-retained-connection' },
      })
      await flushObservability()
      const events: WideEvent[] = []
      for await (const event of readFsLogs({ dir: logDir })) {
        if (event.action === 'terminal.host.list_failed') events.push(event)
      }
      expect(events).toEqual([
        expect.objectContaining({
          area: 'terminal',
          level: 'warn',
          error: expect.objectContaining({
            code: 'terminal.HOST_UNREACHABLE',
            message: 'The terminal host did not answer.',
            internal: { reason: 'request-timeout', operation: 'list', timeoutMs: 100 },
          }),
        }),
      ])
      await expect.poll(() => host.sessions.size).toBe(0)
    } finally {
      await resetObservabilityForTests()
    }
  })

  it('keeps the same unreachable host snapshot for lease adoption and orphan recovery', async () => {
    const root = await fixtureRoot()
    const host = await nativeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const shell = await host.client.spawn({
      key: terminalSessionKey(worktreeId, 'unknown'),
      command: ['/bin/sh'],
      onData: () => {},
    })
    host.client.close()
    const token = await readFile(host.paths.token)
    const service = testService(root, { hostClient: host.connect() })
    await writeFile(host.paths.token, 'wrong-token')
    expect(await service.listHostSessions()).toBeNull()
    await writeFile(host.paths.token, token)
    await service.reattach()
    const observer = host.connect()
    expect((await observer.list()).map((info) => info.pid)).toContain(shell.pid)
    await Bun.sleep(50)
    expect((await observer.list()).find((info) => info.pid === shell.pid)?.exited).toBe(false)
  })

  it('forgets an exited host session after recovery confirms it has no lease', async () => {
    const root = await fixtureRoot()
    const host = await nativeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const exitFile = path.join(host.paths.directory, 'exit')
    await host.client.spawn({
      key: terminalSessionKey(worktreeId, 'exited'),
      command: ['/bin/sh', '-c', 'while [ ! -f "$1" ]; do sleep 0.01; done', 'sh', exitFile],
      onData: () => {},
    })
    host.client.close()
    const observer = host.connect()
    await observer.list()
    await writeFile(exitFile, '')
    await expect.poll(async () => (await observer.list())[0]?.exited).toBe(true)
    const service = testService(root, { hostClient: host.connect() })
    await service.reattach()
    await expect.poll(() => observer.list()).toEqual([])
  })

  it('saves the final output of a real shell that exited while the server was down', async () => {
    const root = await fixtureRoot()
    const host = await nativeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const key = terminalSessionKey(worktreeId, 'exited-native')
    const exitFile = path.join(host.paths.directory, 'exit')
    await host.client.spawn({
      key,
      command: [
        '/bin/sh',
        '-c',
        'while [ ! -f "$1" ]; do sleep 0.01; done; echo LAST_WORDS',
        'sh',
        exitFile,
      ],
      onData: () => {},
    })
    host.client.close()
    const observer = host.connect()
    await observer.list()
    await writeFile(exitFile, '')
    await expect.poll(async () => (await observer.list())[0]?.exited).toBe(true)
    const service = testService(root, { hostClient: host.connect() })

    await service.reattach()

    const history = new TerminalHistory(requiredFixture(root).database, key)
    expect(Buffer.concat(history.values()).toString()).toContain('LAST_WORDS')
    await expect.poll(() => observer.list()).toEqual([])
  })

  it('keeps streaming a shell after the host connection drops', async () => {
    const root = await fixtureRoot()
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const service = testService(root, { hostClient: host.connect() })
    const socket = fakeSocket(root, '', 'dropped')
    await service.routes(auth()).open(socket)
    const [session] = host.sessions.values()
    host.write(session!.session, 'before-drop;')
    await waitForTerminalOutput(socket.messages, 'before-drop;')

    host.drop()
    host.write(session!.session, 'after-drop;')

    await waitForTerminalOutput(socket.messages, 'after-drop;')
    expect(socket.closed).toBe(false)
    expect(service.hasWorktreeRuntime(worktreeId)).toBe(true)
  })

  it('marks ownership unknown and forgets the session when the host cannot be reached again', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const service = testService(root, { hostClient: host.connect() })
    const socket = fakeSocket(root, '', 'stranded')
    await service.routes(auth()).open(socket)

    await host.stop()

    await expect.poll(() => service.hasWorktreeRuntime(worktreeId)).toBe(false)
    expect(socket.closed).toBe(true)
    expect([...(await fixture.engine.readModelSnapshot()).terminalLeases.values()][0]?.state).toBe(
      'ownership-unknown',
    )
    expect(fixture.engine.worktreeExecutionGate.tryAcquireExclusive(worktreeId).acquired).toBe(true)
  })

  it('starts a fresh shell on reopen after the host connection was lost', async () => {
    const root = await fixtureRoot()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const pty = createFakePtyFactory({ holdUntilExit: true })
    const service = testService(root, { ptyFactory: pty.factory })
    const routes = service.routes(auth())
    await routes.open(fakeSocket(root, '', 'lost'))

    pty.ptys[0]?.fail(terminalHostErrors.HOST_UNREACHABLE({ internal: { reason: 'test' } }))
    await expect.poll(() => service.hasWorktreeRuntime(worktreeId)).toBe(false)
    const reopened = fakeSocket(root, '', 'lost')
    await routes.open(reopened)

    expect(pty.spawns).toHaveLength(2)
    expect(reopened.messages.some((message) => message.type === 'ready')).toBe(true)
  })

  it('saves the final output of a shell that exited while the server was down', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const key = terminalSessionKey(worktreeId, 'exited-offline')
    const session = host.add(key, 'seen;last words;')
    const retained = new TerminalHistory(fixture.database, key)
    retained.beginEpoch(session.epoch)
    retained.append(session.epoch, 0, Buffer.from('seen;'))
    retained.flush()
    host.exit(session.session, 0)
    const service = testService(root, { hostClient: host.connect() })

    await service.reattach()

    const history = new TerminalHistory(fixture.database, key)
    expect(Buffer.concat(history.values()).toString()).toBe('seen;last words;')
    expect(history.offset).toBe(16)
    await expect.poll(() => host.sessions.size).toBe(0)
  })

  it.each(['retained', 'evicted'] as const)(
    'retries an exited drain after storage failure with the ring %s',
    async (ring) => {
      const root = await fixtureRoot()
      const fixture = requiredFixture(root)
      const host = await fakeHost()
      const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
      const key = terminalSessionKey(worktreeId, 'drain-retry')
      const session = host.add(key, 'saved;uncommitted;')
      const saved = new TerminalHistory(fixture.database, key)
      saved.beginEpoch(session.epoch)
      saved.append(session.epoch, 0, Buffer.from('saved;'))
      saved.flush()
      host.exit(session.session, 0)
      fixture.sqlite.run(
        "CREATE TRIGGER refuse_drain BEFORE INSERT ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'drain fixture refused'); END",
      )
      const service = testService(root, { hostClient: host.connect() })
      const read = () => new TerminalHistory(fixture.database, key)
      try {
        await service.reattach()
        expect(read().offset).toBe('saved;'.length)
        expect(host.sessions.has(session.session)).toBe(true)
        expect(host.received.some((control) => control.type === 'drained')).toBe(false)
        if (ring === 'evicted') host.sessions.delete(session.session)
      } finally {
        fixture.sqlite.run('DROP TRIGGER refuse_drain')
      }

      await expect.poll(() => read().offset, { timeout: 15_000 }).toBe('saved;uncommitted;'.length)
      await expect.poll(() => host.sessions.has(session.session)).toBe(false)
      const transcript = Buffer.concat(read().values()).toString()
      if (ring === 'retained') {
        expect(transcript).toBe('saved;uncommitted;')
        return
      }
      expect(transcript).toBe(
        'saved;\r\nTerminal output is unavailable for part of this session.\r\n',
      )
    },
  )

  it('recovers uncommitted final output across server restart when storage fails at exit before ACK', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const key = terminalSessionKey(worktreeId, 'exit-before-ack')
    const first = testService(root, { hostClient: host.connect() })
    const socket = fakeSocket(root, '', 'exit-before-ack')
    await first.routes(auth()).open(socket)
    const session = [...host.sessions.values()][0]!
    host.write(session.session, 'before-exit;')
    const read = () => new TerminalHistory(fixture.database, key)
    await expect.poll(() => read().offset).toBe('before-exit;'.length)

    fixture.sqlite.run(
      "CREATE TRIGGER refuse_exit_commit BEFORE INSERT ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'exit commit refused'); END",
    )
    try {
      host.write(session.session, 'final-tail;')
      host.exit(session.session, 0)
      await expect
        .poll(() => socket.messages)
        .toContainEqual({
          type: 'warning',
          message: 'Terminal output could not be saved for reconnect.',
        })
      await first.dispose()
      expect(read().offset).toBe('before-exit;'.length)
      expect(host.sessions.has(session.session)).toBe(true)
      expect(host.received.some((control) => control.type === 'drained')).toBe(false)
    } finally {
      fixture.sqlite.run('DROP TRIGGER refuse_exit_commit')
    }

    const second = testService(root, { hostClient: host.connect() })
    await second.reattach()
    expect(read().offset).toBe('before-exit;final-tail;'.length)
    expect(read().finalOffset).toBe('before-exit;final-tail;'.length)
    expect(Buffer.concat(read().values()).toString()).toBe('before-exit;final-tail;')
    await expect.poll(() => host.sessions.has(session.session)).toBe(false)
    expect(host.received).toContainEqual({
      type: 'drained',
      session: session.session,
      epoch: session.epoch,
      offset: 'before-exit;final-tail;'.length,
    })
  })

  it.each(['exited-first', 'live-first'] as const)(
    'never claims or ends a live replacement adopted lease on behalf of an earlier exited ring (%s)',
    async (order) => {
      const root = await fixtureRoot()
      const fixture = requiredFixture(root)
      const host = await fakeHost()
      const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
      const key = terminalSessionKey(worktreeId, 'duplicate-key')
      const exitedSession = order === 'exited-first' ? host.add(key, 'old;') : null
      const liveSession = host.add(key, 'live;')
      const trailingExit = order === 'live-first' ? host.add(key, 'old;') : null
      const retired = (exitedSession ?? trailingExit)!
      host.exit(retired.session, 0)

      const probeLease = await fixture.engine.beginTerminalLease(worktreeId)
      const runtimeEpoch = probeLease.runtimeEpoch
      await probeLease.end()
      const terminalLeaseId = v.parse(terminalLeaseIdSchema, crypto.randomUUID())
      const leaseShared = { worktreeId, terminalLeaseId, runtimeEpoch }
      await fixture.command({
        ...leaseShared,
        type: 'terminal.lease.request',
        commandId: `req-${order}`,
        key,
      })
      await fixture.command({
        ...leaseShared,
        type: 'terminal.lease.claim',
        commandId: `claim-${order}`,
      })
      await fixture.command({
        ...leaseShared,
        type: 'terminal.lease.activate',
        commandId: `act-${order}`,
      })
      const saved = new TerminalHistory(fixture.database, key)
      saved.beginEpoch(liveSession.epoch)
      saved.flush()

      let leaseLookups = 0
      const service = testService(root, {
        hostClient: host.connect(),
        resolveAdoptedLease: async (lookupKey) => {
          leaseLookups += 1
          return fixture.engine.adoptedLeaseForKey(lookupKey)
        },
      })

      await service.reattach()

      expect(leaseLookups).toBe(1)
      expect(service.hasWorktreeRuntime(worktreeId)).toBe(true)
      expect(
        requireWorktree(await fixture.engine.readModelSnapshot(), worktreeId).activeTerminalCount,
      ).toBe(1)
      expect(fixture.engine.worktreeExecutionGate.tryAcquireExclusive(worktreeId)).toEqual({
        acquired: false,
        reason: 'active-terminal',
      })
      expect(host.sessions.has(retired.session)).toBe(true)

      const socket = fakeSocket(root, '', 'duplicate-key')
      await service.routes(auth()).open(socket)
      expect(terminalOutputText(socket.messages)).toContain('live;')

      // Positive control: ending the live replacement releases the adopted lease and gate cleanly.
      await service.kill({ worktreeId, terminalId: 'duplicate-key' })
      expect(service.hasWorktreeRuntime(worktreeId)).toBe(false)
      expect(
        requireWorktree(await fixture.engine.readModelSnapshot(), worktreeId).activeTerminalCount,
      ).toBe(0)
      const exclusive = fixture.engine.worktreeExecutionGate.tryAcquireExclusive(worktreeId)
      expect(exclusive.acquired).toBe(true)
      if (exclusive.acquired) exclusive.release()
    },
  )

  it('does not invent a gap when over-cap host replay overflows storage before attach resolves', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const key = terminalSessionKey(worktreeId, 'overcap-reattach')
    const payload = 'a'.repeat(HISTORY_FLUSH_BYTES) + 'tail-bytes;'
    const session = host.add(key, payload)
    const saved = new TerminalHistory(fixture.database, key)
    saved.beginEpoch(session.epoch)
    saved.flush()
    const lease = recordingLease()
    const service = testService(root, {
      hostClient: host.connect(),
      resolveAdoptedLease: async () => lease,
    })
    const read = () => new TerminalHistory(fixture.database, key)

    fixture.sqlite.run(
      "CREATE TRIGGER refuse_overcap_reattach BEFORE INSERT ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'reattach overflow refused'); END",
    )
    try {
      await service.reattach()
      expect(read().offset).toBe(0)
      expect(
        fixture.database
          .select()
          .from(terminalHistoryChunks)
          .all()
          .some((chunk) => chunk.kind === 'gap'),
      ).toBe(false)
      expect(Buffer.concat(read().values()).includes(GAP_MESSAGE)).toBe(false)
    } finally {
      fixture.sqlite.run('DROP TRIGGER refuse_overcap_reattach')
    }

    await expect.poll(() => read().offset, { timeout: 10_000 }).toBe(payload.length)
    expect(
      fixture.database
        .select()
        .from(terminalHistoryChunks)
        .all()
        .some((chunk) => chunk.kind === 'gap'),
    ).toBe(false)
    expect(Buffer.concat(read().values()).toString()).toBe(payload)

    // Positive control: a non-host-backed local PTY keeps a bounded suffix with an explicit gap.
    const localKey = terminalSessionKey(worktreeId, 'local-overcap')
    const pty = createFakePtyFactory()
    const localService = testService(root, { ptyFactory: pty.factory })
    const localSocket = fakeSocket(root, '', 'local-overcap')
    await localService.routes(auth()).open(localSocket)
    const localRead = () => new TerminalHistory(fixture.database, localKey)
    fixture.sqlite.run(
      "CREATE TRIGGER refuse_local_overcap BEFORE INSERT ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'local overflow refused'); END",
    )
    try {
      pty.ptys[0]?.emit(Buffer.from(payload))
    } finally {
      fixture.sqlite.run('DROP TRIGGER refuse_local_overcap')
    }
    await expect.poll(() => localRead().offset, { timeout: 10_000 }).toBe(payload.length)
    expect(
      fixture.database
        .select()
        .from(terminalHistoryChunks)
        .all()
        .filter((chunk) => chunk.owner === localKey && chunk.kind === 'gap'),
    ).toHaveLength(1)
  })

  it('detaches an abandoned exited drain without ACK or auto-reconnect while live sessions reconnect', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const exitedKey = terminalSessionKey(worktreeId, 'abandoned-drain')
    const liveKey = terminalSessionKey(worktreeId, 'live-peer')
    const exitedSession = host.add(exitedKey, 'saved;uncommitted;')
    const liveSession = host.add(liveKey, 'live-start;')
    const saved = new TerminalHistory(fixture.database, exitedKey)
    saved.beginEpoch(exitedSession.epoch)
    saved.append(exitedSession.epoch, 0, Buffer.from('saved;'))
    saved.flush()
    host.exit(exitedSession.session, 0)
    const liveLease = recordingLease()
    const service = testService(root, {
      hostClient: host.connect(),
      resolveAdoptedLease: async (key) => (key === liveKey ? liveLease : null),
    })

    fixture.sqlite.run(
      "CREATE TRIGGER refuse_abandoned_drain BEFORE INSERT ON terminal_history_chunks WHEN NEW.owner = '" +
        exitedKey.replaceAll("'", "''") +
        "' BEGIN SELECT RAISE(ABORT, 'drain refused'); END",
    )
    try {
      await service.reattach()
      expect(host.sessions.has(exitedSession.session)).toBe(true)
      expect(host.received.some((control) => control.type === 'drained')).toBe(false)

      const attachesBeforeDrop = (sessionId: number) =>
        host.received.filter(
          (control) => control.type === 'attach' && control.session === sessionId,
        ).length
      const exitedBeforeDrop = attachesBeforeDrop(exitedSession.session)
      const liveBeforeDrop = attachesBeforeDrop(liveSession.session)

      host.drop()
      // Positive control: the live peer auto-reconnects on the same host client.
      await expect.poll(() => attachesBeforeDrop(liveSession.session)).toBe(liveBeforeDrop + 1)
      host.write(liveSession.session, 'after-drop;')
      const liveRead = () => new TerminalHistory(fixture.database, liveKey)
      await expect.poll(() => liveRead().offset).toBe('live-start;after-drop;'.length)

      // The abandoned drain attachment must not auto-reconnect or send a drain ACK.
      expect(attachesBeforeDrop(exitedSession.session)).toBe(exitedBeforeDrop)
      expect(host.received.some((control) => control.type === 'drained')).toBe(false)
    } finally {
      fixture.sqlite.run('DROP TRIGGER refuse_abandoned_drain')
    }
  })

  it.each(['start-epoch-failure', 'activate-failure'] as const)(
    'disposes spawned PTY, lease, and socket registration when normal open fails during %s',
    async (failureKind) => {
      const root = await fixtureRoot()
      const fixture = requiredFixture(root)
      const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
      const pty = createFakePtyFactory()
      let failActivate = failureKind === 'activate-failure'
      const service = testService(root, {
        ptyFactory: pty.factory,
        lifecycle: {
          begin: async (id, key) => {
            const lease = await fixture.engine.beginTerminalLease(id, key)
            return {
              ...lease,
              activate: async () => {
                if (failActivate) {
                  failActivate = false
                  throw new TypeError('injected activate failure')
                }
                await lease.activate()
              },
            }
          },
        },
      })
      const routes = service.routes(auth())
      const first = fakeSocket(root, '', 'failed-open')

      if (failureKind === 'start-epoch-failure') {
        fixture.sqlite.run(
          "CREATE TRIGGER refuse_open_epoch BEFORE INSERT ON terminal_session_offsets BEGIN SELECT RAISE(ABORT, 'epoch open refused'); END",
        )
      }
      try {
        await routes.open(first)
      } finally {
        if (failureKind === 'start-epoch-failure') {
          fixture.sqlite.run('DROP TRIGGER refuse_open_epoch')
        }
      }

      expect(first.closed).toBe(true)
      expect(first.messages.some((message) => message.type === 'error')).toBe(true)
      expect(pty.ptys).toHaveLength(1)
      expect(pty.ptys[0]?.killed).toBe(true)
      expect(service.hasWorktreeRuntime(worktreeId)).toBe(false)
      expect(
        requireWorktree(await fixture.engine.readModelSnapshot(), worktreeId).activeTerminalCount,
      ).toBe(0)
      routes.message(first, encodeInput('stale-input'))
      expect(pty.ptys[0]?.writes).toEqual([])

      // Positive control: a subsequent open on the same key succeeds cleanly.
      const second = fakeSocket(root, '', 'failed-open')
      await routes.open(second)
      expect(second.closed).toBe(false)
      expect(pty.ptys).toHaveLength(2)
      expect(second.messages).toContainEqual(expect.objectContaining({ type: 'ready' }))
      routes.message(second, encodeInput('fresh-input'))
      expect(pty.ptys[1]?.writes).toEqual([new TextEncoder().encode('fresh-input')])
    },
  )

  it('does not reattach a host shell abandoned by a failed epoch start', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const service = testService(root, { hostClient: host.connect() })
    const routes = service.routes(auth())
    const failed = fakeSocket(root, '', 'failed-epoch')

    fixture.sqlite.run(
      "CREATE TRIGGER refuse_host_epoch BEFORE INSERT ON terminal_session_offsets BEGIN SELECT RAISE(ABORT, 'host epoch refused'); END",
    )
    try {
      await routes.open(failed)
    } finally {
      fixture.sqlite.run('DROP TRIGGER refuse_host_epoch')
    }

    const abandoned = Array.from(host.sessions.values()).find(
      (session) => session.key === terminalSessionKey(worktreeId, 'failed-epoch'),
    )
    expect(failed.closed).toBe(true)
    expect(abandoned?.exit).toMatchObject({ exitCode: 129 })
    const peer = fakeSocket(root, '', 'live-peer')
    await routes.open(peer)
    const live = Array.from(host.sessions.values()).find(
      (session) => session.key === terminalSessionKey(worktreeId, 'live-peer'),
    )
    if (!abandoned || !live) throw new TypeError('Expected an exited shell and a live peer')

    host.drop()
    await expect
      .poll(() =>
        host.received.some(
          (message) => message.type === 'attach' && message.session === live.session,
        ),
      )
      .toBe(true)
    host.write(live.session, 'peer reconnected')
    await waitForTerminalOutput(peer.messages, 'peer reconnected')
    expect(
      host.received.some(
        (message) => message.type === 'attach' && message.session === abandoned.session,
      ),
    ).toBe(false)
    expect(
      host.received.some(
        (message) => message.type === 'drained' && message.session === abandoned.session,
      ),
    ).toBe(false)
  })

  it('flushes replay loss even when the automatic retry budget is exhausted', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const lossKey = terminalSessionKey(worktreeId, 'loss-after-exhaustion')
    const service = testService(root, { hostClient: host.connect() })
    const routes = service.routes(auth())
    const lossSocket = fakeSocket(root, '', 'loss-after-exhaustion')
    await routes.open(lossSocket)
    const lossSession = [...host.sessions.values()].find((entry) => entry.key === lossKey)!
    const lossRead = () => new TerminalHistory(fixture.database, lossKey)
    host.write(lossSession.session, 'saved;')
    await expect.poll(() => lossRead().offset).toBe('saved;'.length)

    fixture.sqlite.run(
      "CREATE TRIGGER refuse_loss_flush BEFORE INSERT ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'flush refused'); END",
    )
    host.refused.add('attach')
    try {
      host.write(lossSession.session, 'x'.repeat(HISTORY_FLUSH_BYTES) + 'tail;')
      await waitForTerminalOutput(lossSocket.messages, 'tail;')
    } finally {
      fixture.sqlite.run('DROP TRIGGER refuse_loss_flush')
    }
    const lossAttaches = () =>
      host.received.filter(
        (control) => control.type === 'attach' && control.session === lossSession.session,
      ).length
    // After 8 failed replay attempts, historyRetries is at HISTORY_RETRIES (8) while attempt 9 is queued.
    await expect.poll(lossAttaches, { timeout: 10_000 }).toBe(8)
    host.sessions.delete(lossSession.session)
    host.refused.delete('attach')
    await expect
      .poll(() =>
        fixture.database
          .select()
          .from(terminalHistoryChunks)
          .all()
          .some((chunk) => chunk.owner === lossKey && chunk.kind === 'interruption'),
      )
      .toBe(true)
  })

  it('resets an exhausted replay retry budget on explicit viewer reconnect', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const retryKey = terminalSessionKey(worktreeId, 'explicit-retry-reset')
    const service = testService(root, { hostClient: host.connect() })
    const routes = service.routes(auth())
    const retrySocket = fakeSocket(root, '', 'explicit-retry-reset')
    await routes.open(retrySocket)
    const retrySession = [...host.sessions.values()].find((entry) => entry.key === retryKey)!
    const retryRead = () => new TerminalHistory(fixture.database, retryKey)
    host.write(retrySession.session, 'head;')
    await expect.poll(() => retryRead().offset).toBe('head;'.length)

    fixture.sqlite.run(
      "CREATE TRIGGER refuse_retry_flush BEFORE INSERT ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'flush refused'); END",
    )
    host.refused.add('attach')
    try {
      host.write(retrySession.session, 'y'.repeat(HISTORY_FLUSH_BYTES) + 'after;')
      await waitForTerminalOutput(retrySocket.messages, 'after;')
    } finally {
      fixture.sqlite.run('DROP TRIGGER refuse_retry_flush')
    }
    const retryAttaches = () =>
      host.received.filter(
        (control) => control.type === 'attach' && control.session === retrySession.session,
      ).length
    await expect.poll(retryAttaches, { timeout: 10_000 }).toBe(9)
    const exhaustedCount = retryAttaches()
    await Bun.sleep(400)
    expect(retryAttaches()).toBe(exhaustedCount)

    host.refused.delete('attach')
    const reconnecting = fakeSocket(root, '', 'explicit-retry-reset')
    await routes.open(reconnecting)
    await expect
      .poll(() => retryRead().offset, { timeout: 10_000 })
      .toBe('head;'.length + HISTORY_FLUSH_BYTES + 'after;'.length)
  })

  it('fences already-committed bytes on inactive clear without discarding unread output from a pending drain', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const key = terminalSessionKey(worktreeId, 'inactive-clear-drain')
    const session = host.add(key, 'saved;unread;')
    const saved = new TerminalHistory(fixture.database, key)
    saved.beginEpoch(session.epoch)
    saved.append(session.epoch, 0, Buffer.from('saved;'))
    saved.flush()
    host.exit(session.session, 0)

    const service = testService(root, { hostClient: host.connect() })
    const read = () => new TerminalHistory(fixture.database, key)
    fixture.sqlite.run(
      "CREATE TRIGGER refuse_clear_drain BEFORE INSERT ON terminal_history_chunks BEGIN SELECT RAISE(ABORT, 'initial drain refused'); END",
    )
    try {
      await service.reattach()
      expect(read().offset).toBe('saved;'.length)
    } finally {
      fixture.sqlite.run('DROP TRIGGER refuse_clear_drain')
    }

    await service.clear({ worktreeId, terminalId: 'inactive-clear-drain' })
    expect(read().values()).toEqual([])
    expect(read().offset).toBe('saved;'.length)

    await expect.poll(() => read().offset, { timeout: 10_000 }).toBe('saved;unread;'.length)
    expect(Buffer.concat(read().values()).toString()).toBe('unread;')
    await expect.poll(() => host.sessions.has(session.session)).toBe(false)
  })

  it('kills the host session and ends its lease when reattaching fails', async () => {
    const root = await fixtureRoot()
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const session = host.add(terminalSessionKey(worktreeId, 'unattachable'))
    host.refused.add('attach')
    const lease = recordingLease()
    const service = testService(root, {
      hostClient: host.connect(),
      resolveAdoptedLease: async () => lease,
    })

    await service.reattach()

    await expect
      .poll(() => host.received.filter((message) => message.type === 'kill'))
      .toContainEqual({ type: 'kill', session: session.session })
    expect(lease.ended).toBe(1)
    expect(service.hasWorktreeRuntime(worktreeId)).toBe(false)
  })

  it('kills the host session when its recovery throws', async () => {
    const root = await fixtureRoot()
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const session = host.add(terminalSessionKey(worktreeId, 'throws'))
    const service = testService(root, {
      hostClient: host.connect(),
      resolveAdoptedLease: async () => {
        throw new TypeError('Recovery fixture failure')
      },
    })

    await service.reattach()

    await expect
      .poll(() => host.received.filter((message) => message.type === 'kill'))
      .toContainEqual({ type: 'kill', session: session.session })
  })

  it("closes a deleted session's agent shell that the host kept across a restart", async () => {
    const root = await fixtureRoot()
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const sessionId = v.parse(sessionIdSchema, '00000000-0000-4000-8000-000000000003')
    const session = host.add(terminalSessionKey(worktreeId, sessionId, sessionId), 'agent;')
    const lease = recordingLease()
    const service = testService(root, {
      hostClient: host.connect(),
      resolveAdoptedLease: async () => lease,
    })

    // Recovery is still running when the deletion arrives.
    const recovering = service.reattach()
    await expect(service.closeSessionTerminals(sessionId)).resolves.toEqual({ closed: 1 })
    await recovering

    expect(host.received).toContainEqual(
      expect.objectContaining({ type: 'kill', session: session.session }),
    )
    expect(lease.ended).toBe(1)
    expect(service.hasWorktreeRuntime(worktreeId)).toBe(false)
  })

  it('deletes the output an exited agent shell saves during recovery, with its stream offset', async () => {
    const root = await fixtureRoot()
    const fixture = requiredFixture(root)
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const sessionId = v.parse(sessionIdSchema, '00000000-0000-4000-8000-000000000004')
    const key = terminalSessionKey(worktreeId, sessionId, sessionId)
    const session = host.add(key, 'seen;last words;')
    const retained = new TerminalHistory(fixture.database, key)
    retained.beginEpoch(session.epoch)
    retained.append(session.epoch, 0, Buffer.from('seen;'))
    retained.flush()
    host.exit(session.session, 0)
    const service = testService(root, { hostClient: host.connect() })

    const recovering = service.reattach()
    await expect(service.closeSessionTerminals(sessionId)).resolves.toEqual({ closed: 0 })
    await recovering

    expect(fixture.database.select().from(terminalHistoryChunks).all()).toEqual([])
    expect(fixture.database.select().from(terminalSessionOffsets).all()).toEqual([])
    await expect.poll(() => host.sessions.size).toBe(0)
  })

  it("kills a deleted session's agent shells that recovery skipped for want of a host listing", async () => {
    const root = await fixtureRoot()
    const host = await fakeHost()
    const worktreeId = v.parse(worktreeIdSchema, registrations.get(root))
    const sessionId = v.parse(sessionIdSchema, '00000000-0000-4000-8000-000000000005')
    const agent = host.add(terminalSessionKey(worktreeId, sessionId, sessionId))
    const shell = host.add(terminalSessionKey(worktreeId, 'worktree-shell'))
    const service = testService(root, { hostClient: host.connect() })
    host.refused.add('list')
    expect(await service.listHostSessions()).toBeNull()
    host.refused.delete('list')

    await expect(service.closeSessionTerminals(sessionId)).resolves.toEqual({ closed: 1 })

    await expect.poll(() => host.received).toContainEqual({ type: 'kill', session: agent.session })
    expect(host.received).not.toContainEqual({ type: 'kill', session: shell.session })
  })
})

// Shells run in a real terminal host in a throwaway state root.
async function nativeHost() {
  const host = await createTestTerminalHost()
  hosts.push(host)
  return host
}

// Speaks the host protocol in-process, so recovery runs without a native PTY.
async function fakeHost() {
  const host = await createFakeTerminalHost()
  fakeHosts.push(host)
  return host
}

function recordingLease() {
  const lease = {
    terminalLeaseId: v.parse(terminalLeaseIdSchema, crypto.randomUUID()),
    runtimeEpoch: 'recording',
    ended: 0,
    activate: async () => {},
    terminate: async () => {},
    end: async () => {
      lease.ended += 1
    },
    markUnknown: async () => {},
  }
  return lease
}

function serviceWithHeldReplacement(root: string, pty: ReturnType<typeof createFakePtyFactory>) {
  const { engine } = requiredFixture(root)
  const activating = Promise.withResolvers<void>()
  const activate = Promise.withResolvers<void>()
  const service = testService(root, {
    ptyFactory: pty.factory,
    lifecycle: {
      begin: async (id, key) => {
        const lease = await engine.beginTerminalLease(id, key)
        if (pty.ptys.length === 0) return lease
        return {
          ...lease,
          activate: async () => {
            activating.resolve()
            await activate.promise
            await lease.activate()
          },
        }
      },
    },
  })
  return { service, activating, activate }
}

function testService(
  root: string,
  options: {
    beforeWorktreeResolution?: Promise<void>
    env?: NodeJS.ProcessEnv
    foregroundProcess?: (pid: number) => Promise<string | null>
    paths?: WorkspacePaths
    processPollMs?: number
    ptyFactory?: TerminalPtyFactory
    resolveAgentSession?: import('../agent-launch').AgentTerminalResolver
    lifecycle?: import('../lease').TerminalLeaseBoundary
    hostClient?: import('../host-client').TerminalHostClient
    resolveAdoptedLease?: TerminalServiceOptions['resolveAdoptedLease']
  } = {},
) {
  const fixture = fixtures.get(root)
  if (!fixture) throw new TypeError('Missing fixture')
  const { beforeWorktreeResolution, ...serviceOptions } = options
  const service = new TerminalService({
    database: fixture.database,
    paths: createWorkspacePaths(root),
    resolveWorktree: async (id) => {
      await beforeWorktreeResolution
      return requireWorktree(await fixture.engine.readModelSnapshot(), id).canonicalPath
    },
    lifecycle: { begin: (id, key) => fixture.engine.beginTerminalLease(id, key) },
    resolveAdoptedLease: (key) => fixture.engine.adoptedLeaseForKey(key),
    ...serviceOptions,
  })
  services.push(service)
  return service
}

async function fixtureRoot() {
  const fixture = await createOrchestrationFixture()
  const root = fixture.checkout
  fixtures.set(root, fixture)
  await mkdir(path.join(root, 'project'))
  for (const checkout of [root, path.join(root, 'project')]) {
    const result = (await fixture.register(checkout)).result
    if (!result) throw new TypeError('Missing registration')
    registrations.set(checkout, result.worktreeId)
  }
  return root
}

function auth() {
  return createAuthConfig({ allowedOrigins: [TRUSTED_ORIGIN] })
}

function processNames(messages: readonly TerminalServerMessage[]) {
  return messages.flatMap((message) => (message.type === 'process' ? [message.name] : []))
}

function fakeSocket(
  root: string,
  subdirectory: string,
  session = 'terminal-default',
  origin: string = TRUSTED_ORIGIN,
) {
  const messages: TerminalServerMessage[] = []
  const closeDetails: { code: number | undefined; reason: string | undefined } = {
    code: undefined,
    reason: undefined,
  }
  const raw = {}
  return {
    closed: false,
    closeDetails,
    data: {
      headers: { origin },
      query: { worktreeId: registrations.get(path.join(root, subdirectory)), terminalId: session },
    },
    messages,
    raw,
    close(code?: number, reason?: string) {
      this.closed = true
      this.closeDetails = { code, reason }
    },
    send(message: string | Uint8Array) {
      const parsed = parseTerminalServerMessage(message)
      if (!parsed) throw new TypeError('Invalid terminal frame')
      messages.push(parsed)
    },
  }
}

/** A string also matches the terminal's echo of the typed command; a marker the echo lacks does not. */
async function waitForTerminalOutput(
  messages: readonly TerminalServerMessage[],
  text: string | RegExp,
) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const output = terminalOutputText(messages)
    if (typeof text === 'string' ? output.includes(text) : text.test(output)) return

    await Bun.sleep(25)
  }

  throw new TypeError(
    `Timed out waiting for terminal output: ${text}; received ${JSON.stringify(terminalOutputText(messages))}`,
  )
}

function observedLogDir(root: string) {
  const logDir = path.join(requiredFixture(root).root, 'logs')
  initializeObservability({
    OBSERVABILITY_CONSOLE: 'false',
    OBSERVABILITY_DIR: logDir,
    OBSERVABILITY_ENABLED: 'true',
    OBSERVABILITY_INFO_SAMPLE_RATE: '100',
    NODE_ENV: 'production',
  })
  return logDir
}

async function terminalSessionEvents(logDir: string) {
  await flushObservability()
  const events: WideEvent[] = []
  for await (const event of readFsLogs({ dir: logDir })) {
    if (event.action === 'terminal.session') events.push(event)
  }
  return events
}

function requiredFixture(root: string) {
  const fixture = fixtures.get(root)
  if (!fixture) throw new TypeError('Missing fixture')
  return fixture
}
