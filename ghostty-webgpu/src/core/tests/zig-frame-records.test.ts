import { afterEach, expect, it } from 'vitest'
import { GhosttyRuntime } from '../runtime.js'
import type { ZigFrameBuilder, ZigFrameOptions } from '../zig-frame.js'
import { defaultRendererTheme } from '../../render/instances/types.js'

let runtime: GhosttyRuntime | undefined
let builder: ZigFrameBuilder | undefined

afterEach(() => {
  builder?.dispose()
  builder = undefined
  runtime?.dispose()
  runtime = undefined
})

const options: ZigFrameOptions = {
  cellWidth: 8,
  cellHeight: 16,
  theme: { ...defaultRendererTheme, cursorText: defaultRendererTheme.background },
  full: true,
  overlayRows: new Set(),
}

function build(frameOptions = options): void {
  let status = builder!.build(frameOptions)
  if (status === 2) {
    for (const key of builder!.missingGlyphs) {
      builder!.registerGlyph(key, {
        width: 5,
        height: 9,
        offsetX: 1,
        offsetY: 2,
        atlasWidth: 512,
        atlasHeight: 512,
        generation: 1,
        key: 'record-fixture',
        layer: 0,
        x: 8,
        y: 12,
        kind: 'grayscale',
      })
    }
    status = builder!.build(frameOptions)
  }
  expect(status).toBe(0)
}

it.each(['cell', 'glyph'] as const)(
  'detects every changed word in a retained %s record',
  async (kind) => {
    runtime = await GhosttyRuntime.create()
    const terminal = runtime.createTerminal({ columns: 3, rows: 2 })
    const state = runtime.createRenderState(terminal)
    terminal.write('\x1b[?25lA')
    state.update()
    builder = state.createFrameBuilder(3, 2)
    build()
    state.acknowledge()
    const data = kind === 'cell' ? builder.cellData : builder.glyphData
    const length = kind === 'cell' ? 16 : 24
    const words = new Uint32Array(data.buffer, data.byteOffset, data.length)
    const original = words.slice(0, length)
    const retained = { ...options, full: false, overlayRows: new Set([0]) }
    for (let word = 0; word < length; word++) {
      words[word] = words[word]! ^ 0x80000000
      build(retained)
      expect(words.slice(0, length)).toEqual(original)
      expect(builder.changedRanges()).toEqual([
        {
          row: 0,
          cell: { byteOffset: 0, byteLength: kind === 'cell' ? 64 : 0 },
          glyph: { byteOffset: 0, byteLength: kind === 'glyph' ? 96 : 0 },
        },
      ])
    }
    build(retained)
    expect(builder.changedRanges()).toEqual([
      { row: 0, cell: { byteOffset: 0, byteLength: 0 }, glyph: { byteOffset: 0, byteLength: 0 } },
    ])
  },
)

it('uploads glyph erasure and preserves the clean row through a missing-glyph retry', async () => {
  runtime = await GhosttyRuntime.create()
  const terminal = runtime.createTerminal({ columns: 4, rows: 2 })
  const state = runtime.createRenderState(terminal)
  terminal.write('\x1b[?25lA\r\nB')
  state.update()
  builder = state.createFrameBuilder(4, 2)
  build()
  const clean = builder.glyphData.slice(4 * 24)
  state.acknowledge()
  terminal.write('\x1b[1;1H\x1b[2K')
  state.update()
  build({ ...options, full: false })
  expect(builder.glyphData.slice(0, 4 * 24)).toEqual(new Float32Array(4 * 24))
  expect(builder.glyphData.slice(4 * 24)).toEqual(clean)
  expect(builder.changedRanges()[0]!.glyph).toEqual({ byteOffset: 0, byteLength: 96 })
  state.acknowledge()
  terminal.write('\x1b[1;1H\x1b[31mX')
  state.update()
  expect(builder.build({ ...options, full: false })).toBe(2)
  build({ ...options, full: false })
  expect(builder.changedRanges()).toEqual([
    {
      row: 0,
      cell: { byteOffset: 0, byteLength: 4 * 64 },
      glyph: { byteOffset: 0, byteLength: 4 * 96 },
    },
  ])
  expect(builder.glyphData.slice(4 * 24)).toEqual(clean)
})
