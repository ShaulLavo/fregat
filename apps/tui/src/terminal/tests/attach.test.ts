import { inProcessServerSocketConstructor } from '@workspace/client-core/test/in-process-server-socket'
import { createSocketProject } from '../../../test/factories/socket-project'
import { recordingAttachHost } from '../../../test/factories/terminal-attach'
import { createInProcessClient } from '../../../test/client'
import { expect, test } from '../../../test/socket-fixtures'
import { createDetachDecoder, runTerminalAttach } from '@/host/attach'
import { openTerminalConnection } from '@/terminal/state/connection'

test.for(['detach', 'abort', 'disconnect'])(
  'raw attach forwards binary I/O and resize and restores host modes after %s',
  async (ending, { socketServer, pty }) => {
    const { worktreeId } = await createSocketProject(socketServer)
    const Socket = inProcessServerSocketConstructor(socketServer)
    const sockets: InstanceType<typeof Socket>[] = []
    const events: Record<string, unknown>[] = []
    const host = recordingAttachHost()
    const signal = new AbortController()
    const task = runTerminalAttach(
      {
        signal: signal.signal,
        open: (output) =>
          openTerminalConnection(
            {
              origin: socketServer.origin,
              createServiceSocket: (url) => {
                const socket = new Socket(url)
                sockets.push(socket)
                return socket
              },
              record: (event) => {
                events.push(event)
              },
            },
            { worktreeId, terminalId: 'raw' },
            output,
          ),
      },
      host.host,
    )
    try {
      await expect.poll(() => pty.processes.length).toBe(1)
      host.input(new Uint8Array([0, 255, 3, 2]))
      expect(pty.processes[0]?.writes).toEqual([new Uint8Array([0, 255, 3, 2])])
      const output = new TextEncoder().encode('\x1b[H😀')
      pty.processes[0]?.emit(output)
      expect(host.writes).toContainEqual(output)
      host.resize(101, 37)
      expect(pty.processes[0]?.resizes).toContainEqual([101, 37])
      if (ending === 'detach') {
        const encoder = new TextEncoder()
        const prefix = encoder.encode('\x1b[31')
        const suffix = encoder.encode('mred\x1b[0m')
        pty.processes[0]?.emit(prefix)
        sockets[0]?.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({ type: 'warning', message: 'History write failed.' }),
          }),
        )
        pty.processes[0]?.emit(suffix)
        expect(host.writes.slice(-2)).toEqual([prefix, suffix])
        const client = createInProcessClient(socketServer)
        const cleared = await client.terminal.clear.post({ worktreeId, terminalId: 'raw' })
        expect(cleared.data).toEqual({ cleared: true })
        expect(sockets[0]?.received).toContain('{"type":"cleared"}')
        expect(host.writes.slice(-2)).toEqual([suffix, encoder.encode('\x1b[2J\x1b[H')])
        const input = encoder.encode('after warning')
        host.input(input)
        expect(pty.processes[0]?.writes.at(-1)).toEqual(input)
        host.input(new Uint8Array([29]))
        host.input(new Uint8Array([100, 120]))
        await task
      }
      if (ending === 'abort') {
        signal.abort()
        await expect(task).rejects.toMatchObject({ name: 'AbortError' })
      }
      if (ending === 'disconnect') {
        sockets[0]?.close(1006, 'lost')
        await expect(task).rejects.toThrow('Terminal disconnected')
      }
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        area: 'terminal',
        operation: 'connection',
        terminalId: 'raw',
        worktreeId,
      })
      expect(pty.processes[0]?.killed).toBe(false)
      expect(host.rawModes).toEqual([true, false])
      expect(host.paused).toBe(true)
      expect(host.listeners).toBe(0)
      expect(new TextDecoder().decode(host.writes.at(-1))).toContain('\x1b[?1049l')
    } finally {
      signal.abort()
      await task.catch(() => {})
    }
  },
)

test('detach prefix handles chunk boundaries and allows a quoted Control+]', () => {
  const bytes: number[] = []
  let detached = false
  const decode = createDetachDecoder(
    (data) => bytes.push(...data),
    () => {
      detached = true
    },
  )
  decode(new Uint8Array([65, 29]))
  decode(new Uint8Array([29, 66, 29, 120]))
  expect(bytes).toEqual([65, 29, 66, 29, 120])
  expect(detached).toBe(false)
  decode(new Uint8Array([29]))
  decode(new Uint8Array([100, 65]))
  expect(detached).toBe(true)
  expect(bytes).toEqual([65, 29, 66, 29, 120])
})

test('raw attach suppresses queries on replay and observer streams while passing live owner queries and stripping ?2048', async ({
  socketServer,
  pty,
}) => {
  const { worktreeId } = await createSocketProject(socketServer)
  const Socket = inProcessServerSocketConstructor(socketServer)
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  // Seed history with queries via an initial embedded viewer.
  const embedded = new Socket(
    `ws://platform-tui.test/terminal?worktreeId=${worktreeId}&terminalId=filter-test`,
  )
  await embedded.opening
  pty.processes[0]?.emit(encoder.encode('HIST\x1b[c\x1b[6n\x1b[18t\x1b]10;?\x07\x1b[?2004h'))

  // Open raw attach as observer (claimReply: false) -> replay and live observer both drop queries!
  const observerHost = recordingAttachHost()
  const observerSignal = new AbortController()
  const observerTask = runTerminalAttach(
    {
      signal: observerSignal.signal,
      open: (output) =>
        openTerminalConnection(
          {
            origin: socketServer.origin,
            createServiceSocket: (url) => new Socket(url),
            record: () => {},
          },
          { worktreeId, terminalId: 'filter-test', claimReply: false },
          output,
        ),
    },
    observerHost.host,
  )
  await expect
    .poll(() => decoder.decode(Buffer.concat(observerHost.writes)))
    .toContain('HIST\x1b[?2004h')
  pty.processes[0]?.emit(encoder.encode('OBS\x1b[c\x1b[6n\x1b[18t\x1b]10;?\x07'))
  await expect.poll(() => decoder.decode(Buffer.concat(observerHost.writes))).toContain('OBS')
  const observerScreen = decoder.decode(Buffer.concat(observerHost.writes))
  expect(observerScreen).not.toContain('\x1b[c')
  expect(observerScreen).not.toContain('\x1b[6n')
  expect(observerScreen).not.toContain('\x1b[18t')
  expect(observerScreen).not.toContain('\x1b]10;?')
  observerSignal.abort()
  await observerTask.catch(() => {})

  // Now open raw attach WITH claimReply: true -> replay strips queries, live 0x02 passes queries through while stripping ?2048!
  const ownerHost = recordingAttachHost()
  const ownerSignal = new AbortController()
  const ownerTask = runTerminalAttach(
    {
      signal: ownerSignal.signal,
      open: (output) =>
        openTerminalConnection(
          {
            origin: socketServer.origin,
            createServiceSocket: (url) => new Socket(url),
            record: () => {},
          },
          { worktreeId, terminalId: 'filter-test', claimReply: true },
          output,
        ),
    },
    ownerHost.host,
  )
  await expect.poll(() => decoder.decode(Buffer.concat(ownerHost.writes))).toContain('OBS')
  const beforeLive = decoder.decode(Buffer.concat(ownerHost.writes))
  expect(beforeLive).not.toContain('\x1b[18t')
  expect(beforeLive).not.toContain('\x1b[6n')

  const writesBeforeLive = ownerHost.writes.length
  pty.processes[0]?.emit(
    encoder.encode('LIVE\x1b[c\x1b[6n\x1b[18t\x1b]10;?\x07\x1b[?2048h\x1b[?2004;2048h'),
  )
  await expect
    .poll(() => decoder.decode(Buffer.concat(ownerHost.writes.slice(writesBeforeLive))))
    .toContain('LIVE')
  const liveOut = decoder.decode(Buffer.concat(ownerHost.writes.slice(writesBeforeLive)))
  expect(liveOut).toContain('\x1b[c')
  expect(liveOut).toContain('\x1b[6n')
  expect(liveOut).toContain('\x1b[18t')
  expect(liveOut).toContain('\x1b]10;?')
  expect(liveOut).not.toContain('2048')
  expect(liveOut).toContain('\x1b[?2004h')

  // When a host gap cancels an unfinished live owner sequence, raw attach forwards CAN + gap + subsequent live text.
  const writesBeforeGap = ownerHost.writes.length
  pty.processes[0]?.emit(encoder.encode('\x1b]0;Unfinished'))
  await expect
    .poll(() => decoder.decode(Buffer.concat(ownerHost.writes.slice(writesBeforeGap))))
    .toContain('\x1b]0;Unfinished')
  // Simulate server observer gap frame with CAN prefix (delivered to raw attach via onOutput with sendReply=null).
  const gapHost = recordingAttachHost()
  const gapSignal = new AbortController()
  let gapCallbacks: Parameters<typeof openTerminalConnection>[2] | null = null
  const gapConn: ReturnType<typeof openTerminalConnection> = {
    getSnapshot: () => ({
      kind: 'open',
      generation: 1,
      cwd: '/tmp',
      shell: '/bin/sh',
      processName: null,
    }),
    subscribe: () => () => {},
    send: () => {},
    resize: () => {},
    close: () => {},
    markRendered: () => {},
  } as unknown as ReturnType<typeof openTerminalConnection>
  const gapTask = runTerminalAttach(
    {
      signal: gapSignal.signal,
      open: (output) => {
        gapCallbacks = output
        return gapConn
      },
    },
    gapHost.host,
  )
  gapCallbacks!.onOutput(encoder.encode('\x1b]0;Unfinished'), () => {})
  gapCallbacks!.onOutput(encoder.encode('\x18\r\nGAP\r\n'), null)
  gapCallbacks!.onOutput(encoder.encode('LIVE_AFTER_GAP'), () => {})
  const gapStream = decoder.decode(Buffer.concat(gapHost.writes))
  expect(gapStream).toContain('\x1b]0;Unfinished\x18\r\nGAP\r\nLIVE_AFTER_GAP')
  gapSignal.abort()
  await gapTask.catch(() => {})

  ownerSignal.abort()
  await ownerTask.catch(() => {})
  embedded.close()
})
