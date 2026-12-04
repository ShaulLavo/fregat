import { afterEach, expect, it, vi } from 'vitest'
import type { TerminalFittedFont } from '../../term/types.js'
import { fittedFont } from '../webgl/tests/fixture.js'
import { CanvasGlyphRasterizer } from './canvas-rasterizer.js'
import { acquireDefaultBitmaps, type DefaultBitmapLease } from './default-bitmaps.js'
import type { GlyphRasterizationInput } from './types.js'

const leases: DefaultBitmapLease[] = []
const faces: FontFace[] = []

afterEach(() => {
  for (const lease of leases) lease.release()
  leases.length = 0
  for (const face of faces) document.fonts.delete(face)
  faces.length = 0
  vi.restoreAllMocks()
})

function owner(font: TerminalFittedFont = fittedFont(20, 40, 30)) {
  const canvas = document.createElement('canvas')
  const lease = acquireDefaultBitmaps(canvas, font)
  leases.push(lease)
  return { lease, rasterizer: new CanvasGlyphRasterizer({ font }, lease.cache) }
}

function input(text = 'M', foreground = { r: 255, g: 255, b: 255 }): GlyphRasterizationInput {
  return { cellSpan: 2, foreground, italic: false, text, weight: 'normal' }
}

it('shares default bitmap bytes while retaining a private scratch canvas per owner', () => {
  const first = owner()
  const second = owner()
  const readback = vi.spyOn(OffscreenCanvasRenderingContext2D.prototype, 'getImageData')
  const bitmap = first.rasterizer.rasterize(input())!
  const calls = readback.mock.calls.length
  expect(calls).toBeGreaterThan(0)
  expect(second.rasterizer.rasterize(input())).toBe(bitmap)
  expect(readback).toHaveBeenCalledTimes(calls)
  expect(Object.isFrozen(bitmap)).toBe(true)
  expect(Reflect.get(first.rasterizer, 'canvas')).not.toBe(Reflect.get(second.rasterizer, 'canvas'))
  expect(first.lease.cache).toBe(second.lease.cache)
})

it('keeps standalone rasterizers private and independent of shared-owner disposal', () => {
  const first = owner()
  const standalone = new CanvasGlyphRasterizer({ font: fittedFont(20, 40, 30) })
  const shared = first.rasterizer.rasterize(input())!
  const privateBitmap = standalone.rasterize(input())!
  expect(privateBitmap).not.toBe(shared)
  expect(privateBitmap).toEqual(shared)
  expect(Object.isFrozen(privateBitmap)).toBe(false)
  first.lease.release()
  expect(standalone.rasterize(input())).toBe(privateBitmap)
})

it('preserves peer bytes until the last release and rerasterizes after reopening', () => {
  const first = owner()
  const second = owner()
  const bitmap = first.rasterizer.rasterize(input())!
  first.lease.release()
  first.lease.release()
  expect(second.rasterizer.rasterize(input())).toBe(bitmap)
  expect(second.lease.cache.retainedBytes).toBeGreaterThan(0)
  second.lease.release()
  expect(second.lease.cache.size).toBe(0)
  expect(second.lease.cache.retainedBytes).toBe(0)
  const reopened = owner()
  expect(reopened.lease.cache).not.toBe(second.lease.cache)
  expect(reopened.rasterizer.rasterize(input())).toEqual(bitmap)
  expect(reopened.rasterizer.rasterize(input())).not.toBe(bitmap)
})

it('removes resource listeners only after the final owner releases', () => {
  const add = vi.spyOn(document.fonts, 'addEventListener')
  const remove = vi.spyOn(document.fonts, 'removeEventListener')
  const first = owner()
  const second = owner()
  expect(add.mock.calls.map(([name]) => name)).toEqual(['loading', 'loadingdone', 'loadingerror'])
  first.lease.release()
  expect(remove).not.toHaveBeenCalled()
  second.lease.release()
  expect(remove.mock.calls.map(([name]) => name)).toEqual([
    'loading',
    'loadingdone',
    'loadingerror',
  ])
})

it('joins one fresh generation as peers explicitly clear their retired entry', () => {
  const first = owner()
  const second = owner()
  const old = first.rasterizer.rasterize(input())!
  first.lease.retire()
  const fresh = owner()
  const bitmap = fresh.rasterizer.rasterize(input())!
  expect(bitmap).not.toBe(old)
  second.lease.retire()
  const peer = owner()
  expect(peer.lease.cache).toBe(fresh.lease.cache)
  expect(peer.rasterizer.rasterize(input())).toBe(bitmap)
  expect(second.rasterizer.rasterize(input())).toBe(old)
})

it('isolates every fitted configuration, including DPR, style, family and geometry', () => {
  const font = fittedFont(20, 40, 30)
  const first = owner(font)
  const variants = [
    { ...font, pixelRatio: 2 },
    { ...font, deviceBaseline: font.deviceBaseline + 1 },
    { ...font, deviceCellWidth: font.deviceCellWidth + 1 },
    { ...font, settings: { ...font.settings, family: 'serif' } },
    { ...font, settings: { ...font.settings, weight: 300 } },
    { ...font, settings: { ...font.settings, boldWeight: 900 } },
    { ...font, settings: { ...font.settings, letterSpacing: 1 } },
  ]
  for (const variant of variants) expect(owner(variant).lease.cache).not.toBe(first.lease.cache)
  expect(owner({ ...font, settings: { ...font.settings } }).lease.cache).toBe(first.lease.cache)
})

it.each(['loading', 'loadingdone', 'loadingerror'])(
  'retires font resource generations on %s without invalidating a peer lease',
  (event) => {
    const first = owner()
    const old = first.rasterizer.rasterize(input())!
    document.fonts.dispatchEvent(new Event(event))
    const fresh = owner()
    expect(fresh.lease.cache).not.toBe(first.lease.cache)
    expect(first.rasterizer.rasterize(input())).toBe(old)
    expect(fresh.rasterizer.rasterize(input())).toEqual(old)
  },
)

it('detects preloaded same-metric font replacement even without a loading event', async () => {
  const family = 'SharedBitmapReplacement'
  const urls = ['before.woff2', 'replacement.woff2'].map(
    (name) => new URL(`../../dom/tests/fixtures/font-resource/${name}`, import.meta.url).href,
  )
  for (const url of urls) faces.push(await new FontFace(family, `url(${url})`).load())
  document.fonts.add(faces[0]!)
  const font = {
    ...fittedFont(20, 40, 30),
    settings: { ...fittedFont().settings, family, size: 30 },
  }
  const first = owner(font)
  const before = first.rasterizer.rasterize(input('A'))!
  document.fonts.delete(faces[0]!)
  document.fonts.add(faces[1]!)
  const fresh = owner(font)
  const after = fresh.rasterizer.rasterize(input('A'))!
  expect(fresh.lease.cache).not.toBe(first.lease.cache)
  expect(after.pixels).not.toEqual(before.pixels)
  expect(first.rasterizer.rasterize(input('A'))).toBe(before)
})

it.each([
  ['ascentOverride', '80%'],
  ['descentOverride', '20%'],
  ['lineGapOverride', '10%'],
  ['display', 'swap'],
])('retires acquisition identity after changing FontFace %s', async (descriptor, value) => {
  const url = new URL('../../dom/tests/fixtures/font-resource/before.woff2', import.meta.url).href
  const face = await new FontFace('SharedBitmapDescriptor', `url(${url})`).load()
  faces.push(face)
  document.fonts.add(face)
  const first = owner()
  expect(descriptor in face).toBe(true)
  expect(Reflect.set(face, descriptor, value)).toBe(true)
  expect(Reflect.get(face, descriptor)).toBe(value)
  expect(owner().lease.cache).not.toBe(first.lease.cache)
})

it('retires acquisition identity after changing an available FontFace sizeAdjust', async ({
  skip,
}) => {
  const url = new URL('../../dom/tests/fixtures/font-resource/before.woff2', import.meta.url).href
  const face = await new FontFace('SharedBitmapSizeAdjust', `url(${url})`).load()
  faces.push(face)
  if (!('sizeAdjust' in face)) skip('This browser FontFace interface does not expose sizeAdjust')
  document.fonts.add(face)
  const first = owner()
  expect(Reflect.set(face, 'sizeAdjust', '90%')).toBe(true)
  expect(Reflect.get(face, 'sizeAdjust')).toBe('90%')
  expect(owner().lease.cache).not.toBe(first.lease.cache)
})

it('preserves Unicode, combining sequences, intrinsic colors and foreground identity', async () => {
  const family = 'SharedBitmapIntrinsic'
  const url = new URL('../tests/fixtures/intrinsic-colors.ttf', import.meta.url).href
  const face = await new FontFace(family, `url(${url})`).load()
  faces.push(face)
  document.fonts.add(face)
  const font = {
    ...fittedFont(24, 48, 32),
    settings: { ...fittedFont().settings, family, size: 32 },
  }
  const first = owner(font)
  const second = owner(font)
  const standalone = new CanvasGlyphRasterizer({ font })
  for (const text of ['界', 'e\u0301', '👩‍💻', '🧪', 'A', ' ']) {
    for (const color of [
      { r: 0, g: 255, b: 255 },
      { r: 255, g: 0, b: 255 },
    ]) {
      const request = input(text, color)
      const bitmap = first.rasterizer.rasterize(request)
      expect(second.rasterizer.rasterize(request)).toBe(bitmap)
      expect(bitmap).toEqual(standalone.rasterize(request))
    }
  }
})
