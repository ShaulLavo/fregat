import type { GlyphBitmap } from './types.js'

const maxBytes = 4 * 1_024 * 1_024
const maxEntries = 4_096

function bitmapBytes(key: string, bitmap: GlyphBitmap | undefined): number {
  return key.length * 2 + (bitmap?.pixels.byteLength ?? 0)
}

export class GlyphBitmapCache {
  private bytes = 0
  private readonly bitmaps = new Map<string, GlyphBitmap | undefined>()

  constructor(private readonly immutable = false) {}

  get size(): number {
    return this.bitmaps.size
  }

  get retainedBytes(): number {
    return this.bytes
  }

  read(key: string, rasterize: () => GlyphBitmap | undefined): GlyphBitmap | undefined {
    const cached = this.bitmaps.get(key)
    if (cached !== undefined || this.bitmaps.has(key)) {
      if (this.bitmaps.size > maxEntries / 2 || this.bytes > maxBytes / 2) {
        this.bitmaps.delete(key)
        this.bitmaps.set(key, cached)
      }
      return cached
    }
    const bitmap = rasterize()
    if (this.immutable && bitmap) Object.freeze(bitmap)
    const bytes = bitmapBytes(key, bitmap)
    if (bytes > maxBytes) return bitmap
    for (const [cachedKey, cachedBitmap] of this.bitmaps) {
      if (this.bitmaps.size < maxEntries && this.bytes + bytes <= maxBytes) break
      this.bitmaps.delete(cachedKey)
      this.bytes -= bitmapBytes(cachedKey, cachedBitmap)
    }
    this.bitmaps.set(key, bitmap)
    this.bytes += bytes
    return bitmap
  }

  clear(): void {
    this.bitmaps.clear()
    this.bytes = 0
  }
}
