import { Elysia, status } from 'elysia'

import { errorPayload, FsError } from '../fs/errors'
import { FontCatalogService } from './catalog'
import {
  fontPreviewQuerySchema,
  fontsourceFileParamsSchema,
  fontsourceStylesheetParamsSchema,
  localFileParamsSchema,
  localStylesheetParamsSchema,
  nerdFontParamsSchema,
} from '@workspace/contracts/transport'

const IMMUTABLE = 'public, max-age=31536000, immutable'

export function fontRoutes(fonts = new FontCatalogService()) {
  return new Elysia({ name: 'font-routes' }).group('/fonts', (app) =>
    app
      .get('', () => fonts.catalog())
      .get(
        '/preview',
        async ({ query }) => {
          const subset = await fonts.preview(query.ref, query.text)
          if (!subset) return fontNotFound()

          return fontResponse(subset, 'font/woff2', 'public, max-age=86400')
        },
        { query: fontPreviewQuerySchema },
      )
      .get(
        '/nerd/:name',
        async ({ params }) => {
          const font = await fonts.nerd.font(params.name)
          if (!font) return fontNotFound()

          return fontResponse(font, 'font/ttf', IMMUTABLE)
        },
        { params: nerdFontParamsSchema },
      )
      .get(
        '/fontsource/:id',
        async ({ params }) => {
          const css = await fonts.fontsource.stylesheet(params.id.slice(0, -'.css'.length))
          if (css === null) return fontNotFound()

          // Short-lived: the faces are immutable, but the served weights may change.
          return new Response(css, {
            headers: { 'cache-control': 'public, max-age=86400', 'content-type': 'text/css' },
          })
        },
        { params: fontsourceStylesheetParamsSchema },
      )
      .get(
        '/fontsource/:id/:file',
        async ({ params }) => {
          const file = await fonts.fontsource.file(params.id, params.file)
          if (!file) return fontNotFound()

          return fontResponse(file, 'font/woff2', IMMUTABLE)
        },
        { params: fontsourceFileParamsSchema },
      )
      .get(
        '/local/:id',
        async ({ params }) => {
          const css = await fonts.installed.stylesheet(params.id.slice(0, -'.css'.length))
          if (css === null) return fontNotFound()

          // Never cached: installing or removing a font changes it.
          return new Response(css, {
            headers: { 'cache-control': 'no-cache', 'content-type': 'text/css' },
          })
        },
        { params: localStylesheetParamsSchema },
      )
      .get(
        '/local/:id/:face',
        async ({ params, request, set }) => {
          const file = await fonts.installed.file(params.id, Number(params.face))
          if (!file) return fontNotFound()
          if (request.headers.get('if-none-match') === file.etag) {
            set.headers.etag = file.etag
            return status(304, undefined)
          }

          const response = fontResponse(file.data, file.contentType, 'no-cache')
          response.headers.set('etag', file.etag)
          return response
        },
        { params: localFileParamsSchema },
      ),
  )
}

function fontResponse(data: Buffer, contentType: string, cacheControl: string) {
  return new Response(new Uint8Array(data), {
    headers: {
      'cache-control': cacheControl,
      'content-length': String(data.byteLength),
      'content-type': contentType,
    },
  })
}

function fontNotFound() {
  return status(404, errorPayload(new FsError('NOT_FOUND', 'font not found')))
}
