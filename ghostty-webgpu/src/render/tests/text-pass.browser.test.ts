import { expect, it, onTestFinished, vi } from 'vitest'
import type { CellStyle, RenderCell, RenderRow, RgbColor } from '../../core/types.js'
import type { TerminalFittedFont } from '../../term/types.js'
import { GlyphAtlas } from '../atlas/atlas.js'
import { CanvasGlyphRasterizer } from '../atlas/canvas-rasterizer.js'
import { AtlasGpuTextures } from '../atlas/gpu-textures.js'
import type { GlyphRasterizer } from '../atlas/types.js'
import { canonicalRendererTheme } from '../config.js'
import { fitTerminalFont } from '../../dom/fit.js'
import { createNativeTestState } from './native-state.js'
import { buildZigFrame } from '../atlas/zig-glyphs.js'
import {
  defaultRendererTheme,
  type CursorState,
  type RendererTheme,
  type RowInstanceUpdate,
} from '../instances/types.js'
import { WebGpuTextPass } from '../text-pass.js'

const cellSize = 16
const columns = 7
const rows = 3
const width = columns * cellSize
const height = rows * cellSize
const bytesPerRow = 512

interface RenderedGrid {
  destroy(): void
  pass: WebGpuTextPass
  pixel(x: number, y: number): readonly number[]
}

interface GridFixture {
  atlas?: GlyphAtlas
  rasterizer?: GlyphRasterizer
  renderRows?: readonly RenderRow[]
}

function rgb(r: number, g: number, b: number): RgbColor {
  return { b, g, r }
}

function style(overrides: Partial<CellStyle>): CellStyle {
  return {
    blink: false,
    bold: false,
    faint: false,
    invisible: false,
    inverse: false,
    italic: false,
    overline: false,
    strikethrough: false,
    underline: 0,
    ...overrides,
  }
}

function cell(x: number, overrides: Partial<RenderCell> = {}): RenderCell {
  return { continuation: false, selected: false, text: '', x, ...overrides }
}

function renderRow(y: number, cells: readonly RenderCell[]): RenderRow {
  return { cells, dirty: true, y }
}

function fittedFont(): TerminalFittedFont {
  const settings = {
    boldWeight: 700,
    family: 'monospace',
    letterSpacing: 0,
    lineHeight: 1,
    size: 11,
    weight: 400,
  }
  // Measure the host font so glyphs sit inside the fixed test cell whatever `monospace` resolves to.
  const natural = fitTerminalFont(document, settings, 1)
  const font = fitTerminalFont(
    document,
    {
      ...settings,
      letterSpacing: cellSize - natural.deviceCharWidth,
      lineHeight: (cellSize + 0.5) / natural.deviceCharHeight,
    },
    1,
  )
  if (font.deviceCellWidth !== cellSize || font.deviceCellHeight !== cellSize) {
    throw new Error(`host monospace does not fit a ${cellSize}px cell`)
  }
  return font
}

async function createDevice(): Promise<GPUDevice> {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
  if (!adapter) throw new Error('WebGPU requestAdapter returned null')
  return adapter.requestDevice()
}

function testRows(): readonly RenderRow[] {
  return [
    renderRow(0, [
      cell(0),
      cell(1, { background: rgb(255, 0, 0) }),
      cell(2, { foreground: rgb(255, 255, 255), text: '█' }),
      cell(3),
    ]),
    renderRow(1, [
      cell(0, { style: style({ underline: 1 }) }),
      cell(1, { style: style({ underline: 2 }) }),
      cell(2, { style: style({ underline: 3 }) }),
      cell(3, { style: style({ underline: 4 }) }),
      cell(4, { style: style({ underline: 5 }) }),
      cell(5, { style: style({ strikethrough: true }) }),
      cell(6, { style: style({ overline: true }) }),
    ]),
    renderRow(2, [
      cell(0, {
        background: rgb(0, 255, 0),
        foreground: rgb(255, 0, 0),
        style: style({ inverse: true }),
      }),
      cell(1, { selected: true }),
      cell(2, { style: style({ invisible: true }), text: '█' }),
      cell(3, { background: rgb(128, 128, 128), foreground: rgb(128, 128, 128), text: '█' }),
      cell(4, { style: style({ bold: true }), text: '█' }),
      cell(5, { style: style({ italic: true }), text: '█' }),
      cell(6, { style: style({ faint: true }), text: '█' }),
    ]),
  ]
}

async function renderGrid(
  device: GPUDevice,
  theme: RendererTheme,
  cursor: CursorState,
  fixture: GridFixture = {},
): Promise<RenderedGrid> {
  const atlas = fixture.atlas ?? new GlyphAtlas({ pageHeight: 256, pageWidth: 256 })
  const rasterizer = fixture.rasterizer ?? new CanvasGlyphRasterizer({ font: fittedFont() })
  const native = await createNativeTestState(columns, rows)
  native.writeRows(fixture.renderRows ?? testRows())
  native.state.update()
  const builder = native.state.createFrameBuilder(columns, rows)
  expect(
    buildZigFrame(builder, atlas, rasterizer, {
      cellHeight: cellSize,
      cellWidth: cellSize,
      theme: canonicalRendererTheme(theme),
      cursor,
      full: true,
      overlayRows: new Set(),
    }),
  ).toBe(0)
  const updates = builder.changedRanges()
  const atlasTextures = new AtlasGpuTextures(device, atlas.textureLayout)
  atlasTextures.sync(atlas.consumeUploads())
  const pass = new WebGpuTextPass({
    device,
    format: 'rgba8unorm',
    height,
    instanceCount: columns * rows,
    width,
  })
  pass.syncAtlas(atlasTextures)
  pass.uploadFrame(builder, updates)
  const texture = device.createTexture({
    format: 'rgba8unorm',
    size: [width, height],
    usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const output = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  })
  pass.submit(texture.createView(), {
    buffer: output,
    bytesPerRow,
    size: [width, height],
    texture,
  })
  await output.mapAsync(GPUMapMode.READ)
  const pixels = Uint8Array.from(new Uint8Array(output.getMappedRange()))
  output.unmap()
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const rgba = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1)
    rgba.set(pixels.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4)
  canvas.getContext('2d')!.putImageData(new ImageData(rgba, width, height), 0, 0)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', rgba))
  console.info(
    'TEXT_PASS_PIXELS',
    JSON.stringify({
      sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      png: canvas.toDataURL('image/png'),
    }),
  )
  return {
    destroy() {
      builder.dispose()
      output.destroy()
      texture.destroy()
      pass.destroy()
      atlasTextures.destroy()
    },
    pass,
    pixel(x: number, y: number) {
      const offset = y * bytesPerRow + x * 4
      return [...pixels.subarray(offset, offset + 4)]
    },
  }
}

function regionHasAlpha(grid: RenderedGrid, left: number, top: number, size: number): boolean {
  for (let y = top; y < top + size; y += 1) {
    if (rowHasAlpha(grid, left, y, size)) return true
  }
  return false
}

function rowHasAlpha(grid: RenderedGrid, left: number, y: number, size: number): boolean {
  for (let x = left; x < left + size; x += 1) {
    if ((grid.pixel(x, y)[3] ?? 0) > 0) return true
  }
  return false
}

function regionAlphaCount(grid: RenderedGrid, left: number, top: number, size: number): number {
  let count = 0
  for (let y = top; y < top + size; y += 1) {
    for (let x = left; x < left + size; x += 1) {
      if ((grid.pixel(x, y)[3] ?? 0) > 0) count += 1
    }
  }
  return count
}

function regionCoveredRowCount(
  grid: RenderedGrid,
  left: number,
  top: number,
  size: number,
): number {
  let count = 0
  for (let y = top; y < top + size; y += 1) {
    if (rowHasAlpha(grid, left, y, size)) count += 1
  }
  return count
}

function maximumRegionAlpha(grid: RenderedGrid, left: number, top: number, size: number): number {
  let maximum = 0
  for (let y = top; y < top + size; y += 1) {
    for (let x = left; x < left + size; x += 1) {
      maximum = Math.max(maximum, grid.pixel(x, y)[3] ?? 0)
    }
  }
  return maximum
}

it('renders transparent defaults, opaque explicit colors, glyphs, and an outline cursor', async () => {
  const device = await createDevice()
  const theme = {
    ...defaultRendererTheme,
    minimumContrast: 7,
    selectionBackground: rgb(0, 0, 255),
  }
  device.pushErrorScope('validation')
  const grid = await renderGrid(device, theme, { style: 'outline', visible: true, x: 3, y: 0 })
  const validationError = await device.popErrorScope()

  if (validationError) throw new Error(validationError.message)
  expect(grid.pixel(8, 8)).toEqual([0, 0, 0, 0])
  expect(grid.pixel(24, 8)).toEqual([255, 0, 0, 255])
  expect(regionHasAlpha(grid, 32, 0, cellSize)).toBe(true)
  expect(grid.pixel(56, 8)[3]).toBe(0)
  expect(grid.pixel(48, 8)[3]).toBeGreaterThan(0)
  expect(grid.pass.metrics).toEqual({
    draws: 2,
    submittedFrames: 1,
    uploadedBytes: columns * rows * (64 + 96),
    uploadOperations: 2,
  })
  grid.destroy()
  device.destroy()
})

it('renders explicit cursor text over a WebGPU block cursor', async () => {
  const device = await createDevice()
  const rasterizer: GlyphRasterizer = {
    rasterize() {
      return {
        height: cellSize,
        kind: 'grayscale',
        offsetX: 0,
        offsetY: 0,
        pixels: new Uint8Array(cellSize * cellSize).fill(255),
        width: cellSize,
      }
    },
  }
  const theme: RendererTheme = {
    ...defaultRendererTheme,
    cursor: rgb(0, 255, 0),
    cursorText: rgb(0, 0, 255),
  }
  const grid = await renderGrid(
    device,
    theme,
    { style: 'block', visible: true, x: 0, y: 0 },
    { rasterizer, renderRows: [renderRow(0, [cell(0, { text: 'X' })])] },
  )

  expect(grid.pixel(8, 8)).toEqual([0, 0, 255, 255])
  grid.destroy()
  device.destroy()
})

it('renders decorations, inverse, selection, invisibility, and minimum contrast in shader', async () => {
  const device = await createDevice()
  const theme = {
    ...defaultRendererTheme,
    minimumContrast: 7,
    selectionBackground: rgb(0, 0, 255),
  }
  const grid = await renderGrid(device, theme, { style: 'outline', visible: false, x: 0, y: 0 })

  for (let column = 0; column < 5; column += 1) {
    expect(regionHasAlpha(grid, column * cellSize, cellSize, cellSize)).toBe(true)
  }
  const singleRows = regionCoveredRowCount(grid, 0, cellSize, cellSize)
  const doubleRows = regionCoveredRowCount(grid, cellSize, cellSize, cellSize)
  const curlyRows = regionCoveredRowCount(grid, cellSize * 2, cellSize, cellSize)
  const singlePixels = regionAlphaCount(grid, 0, cellSize, cellSize)
  const curlyPixels = regionAlphaCount(grid, cellSize * 2, cellSize, cellSize)
  const dottedPixels = regionAlphaCount(grid, cellSize * 3, cellSize, cellSize)
  const dashedPixels = regionAlphaCount(grid, cellSize * 4, cellSize, cellSize)
  expect(doubleRows).toBeGreaterThan(singleRows)
  expect(curlyRows).toBeGreaterThanOrEqual(singleRows)
  expect(curlyPixels).not.toBe(singlePixels)
  expect(dottedPixels).toBeLessThan(dashedPixels)
  expect(dashedPixels).toBeLessThan(singlePixels)
  expect(grid.pixel(88, 24)[3]).toBeGreaterThan(0)
  expect(grid.pixel(104, 17)[3]).toBeGreaterThan(0)
  expect(grid.pixel(8, 40)).toEqual([255, 0, 0, 255])
  expect(grid.pixel(24, 40)).toEqual([0, 0, 255, 255])
  expect(grid.pixel(40, 40)).toEqual([0, 0, 0, 0])
  const contrasted = grid.pixel(56, 40)
  expect(contrasted[0]).toBeLessThan(20)
  expect(contrasted[1]).toBeLessThan(20)
  expect(contrasted[2]).toBeLessThan(20)
  expect(contrasted[3]).toBe(255)
  expect(regionHasAlpha(grid, 64, 32, cellSize)).toBe(true)
  expect(regionHasAlpha(grid, 80, 32, cellSize)).toBe(true)
  expect(regionHasAlpha(grid, 96, 32, cellSize)).toBe(true)
  expect(maximumRegionAlpha(grid, 96, 32, cellSize)).toBeLessThan(
    maximumRegionAlpha(grid, 32, 0, cellSize),
  )
  grid.destroy()
  device.destroy()
})

it('renders identical atlas coordinates from two layers in one two-draw frame', async () => {
  const device = await createDevice()
  const atlas = new GlyphAtlas({
    maxLayersPerKind: 2,
    padding: 1,
    pageHeight: 10,
    pageWidth: 8,
  })
  const rasterizer: GlyphRasterizer = {
    rasterize(input) {
      const coverage = input.text === 'A' ? 255 : 128
      return {
        height: 8,
        kind: 'grayscale',
        offsetX: 1,
        offsetY: 4,
        pixels: new Uint8Array(6 * 8).fill(coverage),
        width: 6,
      }
    },
  }
  const grid = await renderGrid(
    device,
    defaultRendererTheme,
    { style: 'outline', visible: false, x: 0, y: 0 },
    {
      atlas,
      rasterizer,
      renderRows: [renderRow(0, [cell(0, { text: 'A' }), cell(1, { text: 'B' })])],
    },
  )

  expect(atlas.pageCount).toBe(2)
  expect(regionHasAlpha(grid, 0, 0, cellSize)).toBe(true)
  expect(regionHasAlpha(grid, cellSize, 0, cellSize)).toBe(true)
  expect(maximumRegionAlpha(grid, cellSize, 0, cellSize)).toBeLessThan(
    maximumRegionAlpha(grid, 0, 0, cellSize),
  )
  expect(grid.pass.metrics.draws).toBe(2)
  expect(grid.pass.glyphBindGroupCreationCount).toBe(1)
  grid.destroy()
  device.destroy()
})

function uploadProbe(device: GPUDevice, instanceCount: number) {
  const buffers: GPUBuffer[] = []
  const createBuffer = device.createBuffer.bind(device)
  // Add COPY_SRC only for diagnostic readback; every upload still reaches the real queue.
  const creation = vi.spyOn(device, 'createBuffer').mockImplementation((descriptor) => {
    if (!(descriptor.usage & GPUBufferUsage.STORAGE)) return createBuffer(descriptor)
    const buffer = createBuffer({
      ...descriptor,
      usage: descriptor.usage | GPUBufferUsage.COPY_SRC,
    })
    buffers.push(buffer)
    return buffer
  })
  const pass = new WebGpuTextPass({ device, instanceCount, width, height, format: 'rgba8unorm' })
  creation.mockRestore()
  onTestFinished(() => pass.destroy())
  const writes = vi.spyOn(device.queue, 'writeBuffer')
  onTestFinished(() => writes.mockRestore())
  return { buffers, pass, writes }
}

async function readStorage(device: GPUDevice, source: GPUBuffer): Promise<Uint8Array> {
  const output = device.createBuffer({
    size: source.size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  })
  const encoder = device.createCommandEncoder()
  encoder.copyBufferToBuffer(source, 0, output, 0, source.size)
  device.queue.submit([encoder.finish()])
  await output.mapAsync(GPUMapMode.READ)
  const bytes = Uint8Array.from(new Uint8Array(output.getMappedRange()))
  output.unmap()
  output.destroy()
  return bytes
}

function applyRanges(
  target: Uint8Array,
  data: Float32Array,
  updates: readonly RowInstanceUpdate[],
  kind: 'cell' | 'glyph',
): void {
  for (const update of updates) {
    const range = update[kind]
    target.set(
      new Uint8Array(data.buffer, data.byteOffset + range.byteOffset, range.byteLength),
      range.byteOffset,
    )
  }
}

function frameOptions(full: boolean) {
  return {
    cellWidth: cellSize,
    cellHeight: cellSize,
    theme: canonicalRendererTheme(defaultRendererTheme),
    full,
    overlayRows: new Set<number>(),
  }
}

it('uploads twelve adjacent native row ranges as two byte-identical GPU writes', async () => {
  const device = await createDevice()
  onTestFinished(() => device.destroy())
  device.pushErrorScope('validation')
  const native = await createNativeTestState(40, 12)
  native.terminal.write('\x1b[42m\x1b[2J')
  native.state.update()
  const builder = native.state.createFrameBuilder(40, 12)
  onTestFinished(() => builder.dispose())
  expect(builder.build(frameOptions(true))).toBe(0)
  const updates = builder.changedRanges()
  expect(updates).toHaveLength(12)
  const probe = uploadProbe(device, 480)
  const operations = probe.pass.uploadFrame(builder, updates)
  expect(await readStorage(device, probe.buffers[0]!)).toEqual(
    new Uint8Array(builder.cellData.buffer, builder.cellData.byteOffset, 30720),
  )
  expect(await readStorage(device, probe.buffers[1]!)).toEqual(
    new Uint8Array(builder.glyphData.buffer, builder.glyphData.byteOffset, 46080),
  )
  expect(await device.popErrorScope()).toBeNull()
  console.info(
    'UPLOAD_SHAPE',
    JSON.stringify({
      operations,
      actualCalls: probe.writes.mock.calls.length,
      uploadedBytes: probe.pass.metrics.uploadedBytes,
      readback: 'exact',
    }),
  )
  expect(probe.pass.metrics.uploadedBytes).toBe(76800)
  expect(operations).toBe(2)
  expect(probe.writes.mock.calls).toHaveLength(2)
  expect(probe.writes.mock.calls.map((call) => [call[1], call[3], call[4]])).toEqual([
    [0, builder.cellData.byteOffset, 30720],
    [0, builder.glyphData.byteOffset, 46080],
  ])
})

it('keeps cell and glyph adjacency independent with gaps, descending spans, and zero ranges', async () => {
  const device = await createDevice()
  onTestFinished(() => device.destroy())
  device.pushErrorScope('validation')
  const native = await createNativeTestState(8, 2)
  native.writeRows([
    renderRow(0, [
      cell(0, { text: 'X', background: rgb(255, 0, 0) }),
      cell(1, { text: 'Y', background: rgb(0, 255, 0) }),
      cell(2, { text: 'Z', background: rgb(0, 0, 255) }),
    ]),
  ])
  native.state.update()
  const builder = native.state.createFrameBuilder(8, 2)
  onTestFinished(() => builder.dispose())
  expect(
    buildZigFrame(
      builder,
      new GlyphAtlas(),
      new CanvasGlyphRasterizer({ font: fittedFont() }),
      frameOptions(true),
    ),
  ).toBe(0)
  // Every selected span is an existing persistent native record; gaps remain untouched on the GPU.
  const updates: readonly RowInstanceUpdate[] = Object.freeze(
    [
      {
        row: 0,
        cell: { byteOffset: 64, byteLength: 64 },
        glyph: { byteOffset: 96, byteLength: 96 },
      },
      {
        row: 0,
        cell: { byteOffset: 128, byteLength: 64 },
        glyph: { byteOffset: 384, byteLength: 96 },
      },
      { row: 0, cell: { byteOffset: 0, byteLength: 0 }, glyph: { byteOffset: 0, byteLength: 0 } },
      {
        row: 0,
        cell: { byteOffset: 320, byteLength: 64 },
        glyph: { byteOffset: 480, byteLength: 96 },
      },
      {
        row: 0,
        cell: { byteOffset: 384, byteLength: 64 },
        glyph: { byteOffset: 0, byteLength: 96 },
      },
      { row: 0, cell: { byteOffset: 0, byteLength: 64 }, glyph: { byteOffset: 0, byteLength: 0 } },
    ].map((update) =>
      Object.freeze({
        ...update,
        cell: Object.freeze(update.cell),
        glyph: Object.freeze(update.glyph),
      }),
    ),
  )
  const probe = uploadProbe(device, 16)
  const expectedCell = new Uint8Array(16 * 64)
  const expectedGlyph = new Uint8Array(16 * 96)
  applyRanges(expectedCell, builder.cellData, updates, 'cell')
  applyRanges(expectedGlyph, builder.glyphData, updates, 'glyph')
  const operations = probe.pass.uploadFrame(builder, updates)
  expect(await readStorage(device, probe.buffers[0]!)).toEqual(expectedCell)
  expect(await readStorage(device, probe.buffers[1]!)).toEqual(expectedGlyph)
  expect(await device.popErrorScope()).toBeNull()
  console.info(
    'UPLOAD_INDEPENDENT',
    JSON.stringify({
      operations,
      actualCalls: probe.writes.mock.calls.length,
      uploadedBytes: probe.pass.metrics.uploadedBytes,
      readback: 'exact',
    }),
  )
  expect(probe.pass.metrics.uploadedBytes).toBe(704)
  expect(operations).toBe(6)
  expect(
    probe.writes.mock.calls.map((call) => [probe.buffers.indexOf(call[0]), call[1], call[4]]),
  ).toEqual([
    [0, 64, 128],
    [0, 320, 128],
    [0, 0, 64],
    [1, 96, 96],
    [1, 384, 192],
    [1, 0, 96],
  ])
})

it('refreshes WASM views after growth, retains no-damage bytes, and recreates larger GPU buffers', async () => {
  const device = await createDevice()
  onTestFinished(() => device.destroy())
  device.pushErrorScope('validation')
  const native = await createNativeTestState(8, 2)
  native.state.update()
  const builder = native.state.createFrameBuilder(8, 2)
  onTestFinished(() => builder.dispose())
  expect(builder.build(frameOptions(true))).toBe(0)
  const probe = uploadProbe(device, 16)
  probe.pass.uploadFrame(builder, builder.changedRanges())
  const expectedCell = Uint8Array.from(
    new Uint8Array(builder.cellData.buffer, builder.cellData.byteOffset, 16 * 64),
  )
  const expectedGlyph = Uint8Array.from(
    new Uint8Array(builder.glyphData.buffer, builder.glyphData.byteOffset, 16 * 96),
  )
  const stale = builder.cellData
  const atlas = new GlyphAtlas()
  const rasterizer = new CanvasGlyphRasterizer({ font: fittedFont() })
  native.state.acknowledge()
  native.runtime.exports.memory.grow(1)
  expect(stale.byteLength).toBe(0)
  native.terminal.write('\x1b[2;6H\x1b[41m ')
  native.state.update()
  expect(buildZigFrame(builder, atlas, rasterizer, frameOptions(false))).toBe(0)
  const updates = builder.changedRanges()
  // Glyph registration can widen damage to full rows; the edited record must still be covered.
  expect(
    updates.some(
      ({ cell }) => cell.byteOffset <= 13 * 64 && cell.byteOffset + cell.byteLength > 13 * 64,
    ),
  ).toBe(true)
  applyRanges(expectedCell, builder.cellData, updates, 'cell')
  applyRanges(expectedGlyph, builder.glyphData, updates, 'glyph')
  probe.pass.uploadFrame(builder, updates)
  expect(await readStorage(device, probe.buffers[0]!)).toEqual(expectedCell)
  expect(await readStorage(device, probe.buffers[1]!)).toEqual(expectedGlyph)
  native.state.acknowledge()
  native.state.update()
  expect(builder.build(frameOptions(false))).toBe(0)
  expect(builder.changedRanges()).toEqual([])
  const metrics = { ...probe.pass.metrics }
  const calls = probe.writes.mock.calls.length
  expect(probe.pass.uploadFrame(builder, builder.changedRanges())).toBe(0)
  expect(
    probe.pass.uploadFrame(builder, [
      { row: 0, cell: { byteOffset: 0, byteLength: 0 }, glyph: { byteOffset: 0, byteLength: 0 } },
    ]),
  ).toBe(0)
  expect(probe.pass.metrics).toEqual(metrics)
  expect(probe.writes.mock.calls).toHaveLength(calls)
  expect(await readStorage(device, probe.buffers[0]!)).toEqual(expectedCell)
  expect(await readStorage(device, probe.buffers[1]!)).toEqual(expectedGlyph)
  probe.writes.mockRestore()
  probe.pass.destroy()
  native.terminal.resize({ columns: 16, rows: 3 })
  native.state.update()
  const larger = native.state.createFrameBuilder(16, 3)
  onTestFinished(() => larger.dispose())
  expect(buildZigFrame(larger, atlas, rasterizer, frameOptions(true))).toBe(0)
  const grown = uploadProbe(device, 48)
  grown.pass.uploadFrame(larger, larger.changedRanges())
  expect(grown.buffers.map((buffer) => buffer.size)).toEqual([48 * 64, 48 * 96])
  expect(await readStorage(device, grown.buffers[0]!)).toEqual(
    new Uint8Array(larger.cellData.buffer, larger.cellData.byteOffset, 48 * 64),
  )
  expect(await readStorage(device, grown.buffers[1]!)).toEqual(
    new Uint8Array(larger.glyphData.buffer, larger.glyphData.byteOffset, 48 * 96),
  )
  expect(await device.popErrorScope()).toBeNull()
  console.info(
    'UPLOAD_GROWTH',
    JSON.stringify({
      staleViewDetached: true,
      emptyCalls: 0,
      grownBytes: grown.pass.metrics.uploadedBytes,
      readback: 'exact',
    }),
  )
})
