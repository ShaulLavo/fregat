export type DesktopWallpaperKind = 'image' | 'video'

export type DesktopWallpaperSource =
  | 'animated-gif'
  | 'animated-png'
  | 'animated-video'
  | 'animated-webp'
  | 'converted-jpeg'
  | 'still-image'

export type DesktopWallpaperInfo = {
  readonly contentType: string
  readonly kind: DesktopWallpaperKind
  readonly source: DesktopWallpaperSource
}
