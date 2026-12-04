import { expect, it } from 'vitest'
import { GhosttyRuntime } from '../../core/runtime.js'
import { TerminalSession } from '../../term/session.js'
import { createGhosttyWebGpuTerminalFromSession } from '../../dom/terminal.js'
import { WebGlTerminalRenderer } from './renderer.js'
import { WebGlTerminalRenderer as BaselineRenderer } from './baseline-renderer.experiment.js'
import { WebGlTextPass } from './text-pass.js'
import { TestClock } from './tests/fixture.js'

it('preserves actual public pixels through glyph, color, erasure and foreign-state transitions', async () => {
  const runtime = await GhosttyRuntime.create()
  const hosts: HTMLElement[] = []
  const terminals = []
  const renderers: (WebGlTerminalRenderer | BaselineRenderer)[] = []
  const clocks: TestClock[] = []
  try {
    for (const factory of [BaselineRenderer.create, WebGlTerminalRenderer.create]) {
      const host = document.createElement('div')
      host.style.width = '480px'
      host.style.height = '160px'
      document.body.append(host)
      hosts.push(host)
      const clock = new TestClock()
      clocks.push(clock)
      const session = await TerminalSession.create({
        runtime: { kind: 'borrowed', runtime },
        appearance: {
          grid: { columns: 24, rows: 4 },
          font: { family: 'monospace', size: 16 },
          cursor: { blink: false },
        },
      })
      const terminal = createGhosttyWebGpuTerminalFromSession(session, {
        autoFit: false,
        accessibility: false,
        rendererFactory: async (options) => {
          const renderer = await factory({ ...options, schedulerClock: clock })
          renderers.push(renderer)
          return renderer
        },
      })
      terminals.push(terminal)
      await terminal.open(host)
    }
    const changes = [
      '',
      '\x1b[?25lHello A0',
      '\x1b[1;1H\x1b[38;2;30;80;200mABCDE',
      '\r\n界 é 🧪 👩‍💻',
      '\r\n\x1b[1;3;2mStyle\x1b[0m',
      '\x1b[1;1H\x1b[48;2;50;60;70m  \x1b[0m',
      '\x1b[2;1H\x1b[K',
      '\x1b[?25h\x1b[1;2H',
      '\x1b[3J\x1b[2J\x1b[H',
      '█ RED\r\n\x1b[31mred\x1b[0m',
      '\r\nscroll\r\nscroll2\r\nscroll3',
    ]
    for (const change of changes) {
      for (const [index, terminal] of terminals.entries()) {
        const gl = terminal.canvas!.getContext('webgl2')!
        gl.clearColor(1, 0, 0, 1)
        gl.clear(gl.COLOR_BUFFER_BIT)
        gl.colorMask(false, false, false, false)
        gl.enable(gl.SCISSOR_TEST)
        gl.scissor(0, 0, 1, 1)
        terminal.write(change)
        terminal.refresh(0, 3)
        while (clocks[index]!.frames.size) clocks[index]!.flushFrame()
      }
      const before = await renderers[0]!.capturePixels()
      const after = await renderers[1]!.capturePixels()
      expect(after).toEqual(before)
    }
    for (const terminal of terminals)
      terminal.setTheme({ ...terminal.appearance.theme, minimumContrast: 7 })
    for (const clock of clocks) while (clock.frames.size) clock.flushFrame()
    expect(await renderers[1]!.capturePixels()).toEqual(await renderers[0]!.capturePixels())
  } finally {
    for (const terminal of terminals) terminal.dispose()
    for (const host of hosts) host.remove()
    runtime.dispose()
  }
})

it('packs bit-exact mapped words in native bounding ranges without changing canonical data', () => {
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2')!
  const pass = new WebGlTextPass({
    context: gl,
    width: 64,
    height: 32,
    instanceCount: 4,
    atlasLayout: { layerCount: 1, pageWidth: 16, pageHeight: 16 },
  })
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 })
  const glyphs = () => new Float32Array(memory.buffer, 256, 4 * 24)
  const source = new Uint32Array(memory.buffer, 256, 4 * 24)
  for (let i = 0; i < source.length; i++) source[i] = i === 24 ? 0x80000000 : 0x3f800000 + i
  const original = source.slice()
  try {
    pass.uploadFrame({ cellData: new Float32Array(4 * 16), glyphData: glyphs() }, [
      { cell: { byteOffset: 0, byteLength: 0 }, glyph: { byteOffset: 96, byteLength: 192 } },
    ])
    const output = new Uint32Array(4 * 20)
    gl.getBufferSubData(gl.ARRAY_BUFFER, 0, output)
    const expected = new Uint32Array(4 * 20)
    for (const slot of [1, 2]) {
      const values = [
        ...original.subarray(slot * 24, slot * 24 + 16),
        original[slot * 24 + 16]!,
        original[slot * 24 + 18]!,
        original[slot * 24 + 20]!,
        original[slot * 24 + 22]!,
      ]
      expected.set(values, slot * 20)
    }
    expect(output).toEqual(expected)
    expect(pass.frameUploadedBytes).toBe(160)
    expect(source).toEqual(original)
    memory.grow(1)
    const next = new Uint32Array(memory.buffer, 256, 4 * 24)
    next.fill(0, 24, 48)
    pass.uploadFrame({ cellData: new Float32Array(4 * 16), glyphData: glyphs() }, [
      { cell: { byteOffset: 0, byteLength: 0 }, glyph: { byteOffset: 96, byteLength: 96 } },
    ])
    gl.getBufferSubData(gl.ARRAY_BUFFER, 0, output)
    expected.fill(0, 20, 40)
    expect(output).toEqual(expected)
    expect(pass.frameUploadedBytes).toBe(80)
    expect(gl.getError()).toBe(gl.NO_ERROR)
  } finally {
    pass.destroy()
  }
})
