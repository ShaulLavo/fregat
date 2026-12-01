import type * as v from 'valibot'
import type { FontCatalogEntry } from '../fonts/catalog'
import type { FsErrorPayload } from '../fs-transport'
import type { PushDevice, PushDevices } from '../push'
import type {
  ProviderSecretMutationResult,
  SettingsMutationResult,
  SettingsRawWriteResult,
} from '../settings/mutations'
import type { SettingsSnapshot } from '../settings/wire'
import type { ThemeArchive } from '../themes/archive'
import type { ThemeBundle, ThemeId } from '../themes/bundle'
import type { PaletteDocument } from '../themes/palette'
import type {
  AssetId,
  WallpaperAsset,
  WallpaperCatalogEntry,
  WallpaperColors,
  WallpaperSkippedFile,
} from '../themes/wallpaper'
import type { DesktopWallpaperInfo } from '../wallpaper'
import type {
  fontPreviewQuerySchema,
  fontsourceFileParamsSchema,
  fontsourceStylesheetParamsSchema,
  localFileParamsSchema,
  localStylesheetParamsSchema,
  nerdFontParamsSchema,
} from './fonts-schemas'
import type { RouteEndpoint, ValidatedResponse } from './schema'

export type SettingsTransportRoutes = {
  settings: {
    get: RouteEndpoint<{
      response: ValidatedResponse<SettingsSnapshot>
    }>
    write: {
      post: RouteEndpoint<{
        response: ValidatedResponse<SettingsMutationResult>
      }>
    }
    'provider-secret': {
      post: RouteEndpoint<{
        response: ValidatedResponse<ProviderSecretMutationResult>
      }>
    }
    events: {
      get: RouteEndpoint<{
        response: { 200: Response }
      }>
    }
    raw: {
      get: RouteEndpoint<{
        response: { 200: { text: string; revision: string } }
      }>
      post: RouteEndpoint<{
        response: ValidatedResponse<SettingsRawWriteResult>
      }>
    }
  }
}

export type ThemesTransportRoutes = {
  themes: {
    bundles: {
      get: RouteEndpoint<{
        response: ValidatedResponse<ThemeBundle[]>
      }>
      post: RouteEndpoint<{
        response: ValidatedResponse<ThemeBundle>
      }>
      import: {
        post: RouteEndpoint<{
          response: ValidatedResponse<ThemeBundle>
        }>
      }
      omarchy: {
        post: RouteEndpoint<{
          response: ValidatedResponse<{ theme: ThemeBundle; report: string[] }>
        }>
      }
      ':id': {
        delete: {
          post: RouteEndpoint<{
            params: { id: string }
            response: ValidatedResponse<{ deleted: ThemeId }>
          }>
        }
        export: {
          get: RouteEndpoint<{
            params: { id: string }
            response: ValidatedResponse<ThemeArchive>
          }>
        }
      }
    }
    palettes: {
      get: RouteEndpoint<{
        response: ValidatedResponse<{
          palettes: (PaletteDocument & { source: 'theme' | 'user' })[]
        }>
      }>
      post: RouteEndpoint<{
        response: ValidatedResponse<PaletteDocument>
      }>
      ':id': {
        get: RouteEndpoint<{
          params: { id: string }
          response: ValidatedResponse<PaletteDocument>
        }>
        post: RouteEndpoint<{
          params: { id: string }
          response: ValidatedResponse<PaletteDocument>
        }>
        delete: {
          post: RouteEndpoint<{
            params: { id: string }
            response: ValidatedResponse<{ deleted: string }>
          }>
        }
      }
    }
    wallpapers: {
      get: RouteEndpoint<{
        response: ValidatedResponse<{
          assets: WallpaperAsset[]
          catalog: WallpaperCatalogEntry[]
        }>
      }>
      post: RouteEndpoint<{
        body: { file: File }
        response: ValidatedResponse<WallpaperAsset>
      }>
      'import-directory': {
        post: RouteEndpoint<{
          body: { path?: string | undefined }
          response: ValidatedResponse<{
            themes: Record<string, AssetId[]>
            skipped: WallpaperSkippedFile[]
          }>
        }>
      }
      catalog: {
        ':id': {
          post: RouteEndpoint<{
            params: { id: string }
            response: ValidatedResponse<WallpaperAsset>
          }>
        }
      }
      ':id': {
        asset: {
          get: RouteEndpoint<{
            params: { id: string }
            response: ValidatedResponse<Response>
          }>
        }
        display: {
          get: RouteEndpoint<{
            params: { id: string }
            response: ValidatedResponse<Response>
          }>
        }
        thumbnail: {
          get: RouteEndpoint<{
            params: { id: string }
            response: ValidatedResponse<Response>
          }>
        }
        colors: {
          get: RouteEndpoint<{
            params: { id: string }
            response: ValidatedResponse<WallpaperColors>
          }>
        }
        delete: {
          post: RouteEndpoint<{
            params: { id: string }
            response: ValidatedResponse<{ deleted: AssetId; settings: SettingsSnapshot }>
          }>
        }
      }
    }
  }
}

export type FontsTransportRoutes = {
  fonts: {
    get: RouteEndpoint<{
      response: ValidatedResponse<FontCatalogEntry[]>
    }>
    preview: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof fontPreviewQuerySchema>
        response: ValidatedResponse<Response | FsErrorPayload>
      }>
    }
    nerd: {
      ':name': {
        get: RouteEndpoint<{
          params: v.InferOutput<typeof nerdFontParamsSchema>
          response: ValidatedResponse<Response | FsErrorPayload>
        }>
      }
    }
    fontsource: {
      ':id': {
        get: RouteEndpoint<{
          params: v.InferOutput<typeof fontsourceStylesheetParamsSchema>
          response: ValidatedResponse<Response | FsErrorPayload>
        }>
        ':file': {
          get: RouteEndpoint<{
            params: v.InferOutput<typeof fontsourceFileParamsSchema>
            response: ValidatedResponse<Response | FsErrorPayload>
          }>
        }
      }
    }
    local: {
      ':id': {
        get: RouteEndpoint<{
          params: v.InferOutput<typeof localStylesheetParamsSchema>
          response: ValidatedResponse<Response | FsErrorPayload>
        }>
        ':face': {
          get: RouteEndpoint<{
            params: v.InferOutput<typeof localFileParamsSchema>
            response: ValidatedResponse<Response | FsErrorPayload>
          }>
        }
      }
    }
  }
}

export type WallpaperTransportRoutes = {
  wallpaper: {
    get: RouteEndpoint<{
      response: { 200: Response | { error: { message: string } } }
    }>
    info: {
      get: RouteEndpoint<{
        response: { 200: DesktopWallpaperInfo | { error: { message: string } } }
      }>
    }
    still: {
      get: RouteEndpoint<{
        response: { 200: Response | { error: { message: string } } }
      }>
    }
  }
}

export type PushTransportRoutes = {
  push: {
    devices: {
      get: RouteEndpoint<{
        response: ValidatedResponse<PushDevices>
      }>
      post: RouteEndpoint<{
        response: ValidatedResponse<{ device: PushDevice }>
      }>
      ':id': {
        delete: RouteEndpoint<{
          params: { id: string }
          response: ValidatedResponse<{ removed: boolean }>
        }>
        test: {
          post: RouteEndpoint<{
            params: { id: string }
            response: ValidatedResponse<{ status: number }>
          }>
        }
      }
    }
  }
}
