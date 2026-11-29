import { act } from 'react'
import { inProcessServerSocketConstructor } from '@workspace/client-core/test/in-process-server-socket'
import { parseTerminalServerMessage } from '@workspace/contracts'
import { vi } from 'vitest'
import { openTerminalConnection } from '@/terminal/state/connection'
import { test, expect } from '../../../test/socket-fixtures'
import { createWorkbenchFrame } from '../../../test/factories/workbench-frame'
import { createSocketProject } from '../../../test/factories/socket-project'
import { runPaletteCommand } from '../../../test/actions'

test('pre-ready control frames preserve the handshake and replay must paint before input', async ({
  socketServer,
  pty,
}) => {
  const Socket = inProcessServerSocketConstructor(socketServer)
  const replay = Promise.withResolvers<() => void>()
  class HeldReplaySocket extends Socket {
    override dispatchEvent(event: Event) {
      if (!(event instanceof MessageEvent)) return super.dispatchEvent(event)
      const message = parseTerminalServerMessage(event.data)
      if (message?.type === 'ready') {
        for (const type of ['process', 'cleared']) {
          super.dispatchEvent(
            new MessageEvent('message', { data: JSON.stringify({ type, name: 'shell' }) }),
          )
        }
      }
      if (message?.type !== 'replay-complete') return super.dispatchEvent(event)
      replay.resolve(() => super.dispatchEvent(event))
      return true
    }
  }
  const harness = await createWorkbenchFrame(socketServer, {
    location: { kind: 'workbench', rootPath: '', pane: 'terminal' },
    createServiceSocket: (url) => new HeldReplaySocket(url),
  })
  const { frame } = harness
  try {
    const releaseReplay = await replay.promise
    await act(async () => {
      await frame.mockInput.typeText('before replay')
      frame.mockInput.pressEnter()
    })
    expect(pty.processes[0]?.writes).toEqual([])
    await act(async () => {
      pty.processes[0]?.emit(new TextEncoder().encode('replayed terminal output'))
      releaseReplay()
      await frame.mockInput.typeText('before paint')
      frame.mockInput.pressEnter()
    })
    expect(pty.processes[0]?.writes).toEqual([])
    await frame.renderOnce()
    expect(frame.captureCharFrame()).toContain('replayed terminal output')
    await act(async () => {
      await frame.mockInput.typeText('after paint')
      frame.mockInput.pressEnter()
    })
    expect(terminalInput(pty.processes[0]?.writes)).toBe('after paint\r')
  } finally {
    await harness.cleanup()
  }
})

test('reconnect terminal reattaches the existing PTY after a dropped connection', async ({
  socketServer,
  pty,
}) => {
  const Socket = inProcessServerSocketConstructor(socketServer)
  const harness = await createWorkbenchFrame(socketServer, {
    location: { kind: 'workbench', rootPath: '', pane: 'terminal' },
    createServiceSocket: (url) => new Socket(url),
  })
  const { frame } = harness
  try {
    await expect.poll(() => pty.processes.length).toBe(1)
    await expect
      .poll(() =>
        Socket.opened[0]?.received.some(
          (data) => typeof data === 'string' && data.includes('"type":"ready"'),
        ),
      )
      .toBe(true)
    await act(async () => {
      Socket.opened[0]?.close()
    })
    await frame.renderOnce()
    expect(frame.captureCharFrame()).toContain('Reconnect terminal')
    await runPaletteCommand(frame, 'Reconnect terminal')
    await expect.poll(() => Socket.opened.length).toBe(2)
    await expect
      .poll(() =>
        Socket.opened[1]?.received.some(
          (data) => typeof data === 'string' && data.includes('"type":"ready"'),
        ),
      )
      .toBe(true)
    expect(pty.processes.length).toBe(1)
    await frame.renderOnce()
    await act(async () => {
      await frame.mockInput.typeText('echo reconnected')
      frame.mockInput.pressEnter()
    })
    expect(terminalInput(pty.processes[0]?.writes)).toBe('echo reconnected\r')
  } finally {
    await harness.cleanup()
  }
})

test('control traffic cannot cancel the startup deadline when ready never arrives', async ({
  socketServer,
}) => {
  const { worktreeId } = await createSocketProject(socketServer)
  const Socket = inProcessServerSocketConstructor(socketServer)
  class ControlOnlySocket extends Socket {
    override dispatchEvent(event: Event) {
      if (!(event instanceof MessageEvent)) return super.dispatchEvent(event)
      if (parseTerminalServerMessage(event.data)?.type !== 'ready')
        return super.dispatchEvent(event)
      return super.dispatchEvent(new MessageEvent('message', { data: '{"type":"cleared"}' }))
    }
  }
  const signal = new AbortController()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const connection = openTerminalConnection(
      {
        origin: socketServer.origin,
        createServiceSocket: (url) => new ControlOnlySocket(url),
        record: () => {},
      },
      { worktreeId, terminalId: 'control-before-ready' },
      { signal: signal.signal, onOutput: () => {}, requestRender: () => {} },
    )
    const socket = Socket.opened[0]!
    await socket.opening
    expect(connection.getSnapshot().kind).toBe('connecting')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connection.getSnapshot()).toMatchObject({
      kind: 'failed',
      message: 'The terminal did not become ready.',
    })
    expect(socket.closeCalls).toBe(1)
  } finally {
    signal.abort()
    vi.useRealTimers()
  }
})

function terminalInput(writes?: readonly (string | Uint8Array)[]) {
  const decoder = new TextDecoder()
  return writes?.map((data) => (typeof data === 'string' ? data : decoder.decode(data))).join('')
}
