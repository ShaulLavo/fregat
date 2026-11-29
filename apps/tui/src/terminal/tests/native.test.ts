import { EmbeddedTerminalRenderable } from '@opentui/core'
import { createTestRenderer } from '@opentui/core/testing'
import { inProcessServerSocketConstructor } from '@workspace/client-core/test/in-process-server-socket'
import { createSocketProject } from '../../../test/factories/socket-project'
import { expect, test } from '../../../test/fixtures'
import { openTerminalConnection } from '@/terminal/state/connection'

test.runIf(Bun.which('nvim'))(
  'native PTY runs Neovim in EmbeddedTerminal and repaints after a second viewer attaches',
  async ({ server }) => {
    const { worktreeId } = await createSocketProject(server)
    const Socket = inProcessServerSocketConstructor(server)
    const session = {
      origin: server.origin,
      createServiceSocket: (url: string) => new Socket(url),
      record: () => {},
    }
    const frame = await createTestRenderer({ width: 80, height: 24 })
    const signal = new AbortController().signal
    const requestRender = () => frame.renderer.requestRender()
    const connection = openTerminalConnection(
      session,
      { worktreeId, terminalId: 'native' },
      { signal, requestRender, onOutput: (bytes) => terminal.write(bytes) },
    )
    const terminal = new EmbeddedTerminalRenderable(frame.renderer, {
      width: 80,
      height: 24,
      onData: (bytes) => connection.send(bytes),
    })
    frame.renderer.root.add(terminal)
    frame.renderer.on('frame', connection.markRendered)
    const replay = new EmbeddedTerminalRenderable(frame.renderer, {
      width: 60,
      height: 20,
      position: 'absolute',
      top: 0,
      left: 0,
      onData: (bytes) => second?.send(bytes),
    })
    frame.renderer.root.add(replay)
    let second: ReturnType<typeof openTerminalConnection> | null = null
    try {
      await expect
        .poll(async () => {
          await frame.renderOnce()
          return connection.getSnapshot().kind
        })
        .toBe('ready')
      connection.send(
        new TextEncoder().encode(
          "nvim --clean -n +'call setline(1, \"NATIVE TUI 😀\")'; printf '\\nRETURNED_TO_SHELL\\n'\r",
        ),
      )
      await expect
        .poll(async () => {
          await frame.renderOnce()
          return terminal.screen().lines[0]
        })
        .toBe('NATIVE TUI 😀')
      second = openTerminalConnection(
        session,
        { worktreeId, terminalId: 'native', cols: 60, rows: 20 },
        { signal, requestRender, onOutput: (bytes) => replay.write(bytes) },
      )
      frame.renderer.on('frame', second.markRendered)
      await expect
        .poll(async () => {
          await frame.renderOnce()
          return replay.screen().lines[0]
        })
        .toBe('NATIVE TUI 😀')
      await expect
        .poll(async () => {
          await frame.renderOnce()
          return terminal.screen().lines[0]
        })
        .toBe('NATIVE TUI 😀')
      second.close()
      connection.resize(80, 24)
      connection.send(new TextEncoder().encode('\x1b:qa!\r'))
      await expect
        .poll(
          async () => {
            await frame.renderOnce()
            return terminal.screen().lines
          },
          { timeout: 5_000 },
        )
        .toContain('RETURNED_TO_SHELL')
    } finally {
      if (second) frame.renderer.off('frame', second.markRendered)
      second?.close()
      frame.renderer.off('frame', connection.markRendered)
      connection.close(true)
      frame.renderer.destroy()
    }
  },
)
