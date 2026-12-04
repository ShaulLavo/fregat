import type { TerminalFittedFont } from '../../term/types.js'
import { GlyphBitmapCache } from './bitmap-cache.js'

interface Entry {
  readonly cache: GlyphBitmapCache
  owners: number
}

interface Scope {
  readonly entries: Map<string, Entry>
  readonly retire: () => void
  resourceIdentity: string
  owners: number
}

export interface DefaultBitmapLease {
  readonly cache: GlyphBitmapCache
  retire(): void
  release(): void
}

const scopes = new WeakMap<FontFaceSet, Scope>()
const faceIdentities = new WeakMap<FontFace, number>()
let nextFaceIdentity = 0
const fontEvents = ['loading', 'loadingdone', 'loadingerror'] as const

function fontResources(canvas: HTMLCanvasElement | OffscreenCanvas): FontFaceSet | undefined {
  if ('ownerDocument' in canvas) return canvas.ownerDocument.fonts
  const fonts: unknown = Reflect.get(globalThis, 'fonts')
  if (typeof FontFaceSet !== 'undefined' && fonts instanceof FontFaceSet) return fonts
  if (typeof document !== 'undefined') return document.fonts
}

function privateLease(): DefaultBitmapLease {
  const cache = new GlyphBitmapCache()
  return { cache, retire: () => cache.clear(), release: () => cache.clear() }
}

function resourceIdentity(resources: FontFaceSet): string {
  return JSON.stringify(
    Array.from(resources, (face) => {
      let identity = faceIdentities.get(face)
      if (identity === undefined) {
        identity = ++nextFaceIdentity
        faceIdentities.set(face, identity)
      }
      return [
        identity,
        face.status,
        face.family,
        face.style,
        face.weight,
        face.stretch,
        face.unicodeRange,
        face.featureSettings,
        face.variationSettings,
        face.ascentOverride,
        face.descentOverride,
        face.lineGapOverride,
        Reflect.get(face, 'sizeAdjust'),
        face.display,
      ]
    }),
  )
}

function scopeFor(resources: FontFaceSet): Scope {
  const existing = scopes.get(resources)
  const identity = resourceIdentity(resources)
  if (existing) {
    if (existing.resourceIdentity !== identity) {
      existing.retire()
      existing.resourceIdentity = identity
    }
    return existing
  }
  const entries = new Map<string, Entry>()
  const scope = { entries, owners: 0, resourceIdentity: identity, retire: () => entries.clear() }
  for (const event of fontEvents) resources.addEventListener(event, scope.retire)
  scopes.set(resources, scope)
  return scope
}

export function acquireDefaultBitmaps(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  font: TerminalFittedFont,
): DefaultBitmapLease {
  const resources = fontResources(canvas)
  if (!resources) return privateLease()
  const scope = scopeFor(resources)
  const key = JSON.stringify(font)
  let entry = scope.entries.get(key)
  if (!entry) {
    entry = { cache: new GlyphBitmapCache(true), owners: 0 }
    scope.entries.set(key, entry)
  }
  entry.owners += 1
  scope.owners += 1
  const owned = entry
  let released = false
  return {
    cache: owned.cache,
    retire() {
      if (scope.entries.get(key) === owned) scope.entries.delete(key)
    },
    release() {
      if (released) return
      released = true
      owned.owners -= 1
      scope.owners -= 1
      if (owned.owners === 0) {
        owned.cache.clear()
        if (scope.entries.get(key) === owned) scope.entries.delete(key)
      }
      if (scope.owners !== 0) return
      for (const event of fontEvents) resources.removeEventListener(event, scope.retire)
      scopes.delete(resources)
    },
  }
}
