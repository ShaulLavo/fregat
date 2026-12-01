import type {
  MarkdownPictureImageMeta,
  MarkdownPictureSourceMeta,
} from '@workspace/markdown/dom/emit-nodes'
import {
  splitSrcSetCandidates,
  validateMarkdownUrl,
} from '@workspace/markdown/utils/sanitize-schema'
import { use, type ComponentProps } from 'react'

import { MarkdownPreviewImage } from '@/features/workbench/components/markdown/markdown-preview-image'
import { MarkdownPictureContext } from '@/features/workbench/providers/markdown-picture-context'
import { MarkdownPreviewContext } from '@/features/workbench/providers/markdown-preview-context'
import {
  markdownPreviewImageSource,
  markdownPreviewTarget,
} from '@/lib/content/markdown-mode/utils/paths'

const COLOR_SCHEME_QUERY = /^\s*\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)\s*$/iu

type PreviewPaths = { readonly documentPath: string; readonly rootPath: string }
type Preview = PreviewPaths & { readonly colorMode: 'light' | 'dark' }

/**
 * A `<picture>` source in rendered markdown: its images load from the workspace like `<img>`,
 * and a light or dark variant follows the app's colour mode, the one the reader sees.
 */
function MarkdownPreviewSource({ media, srcSet, ...props }: ComponentProps<'source'>) {
  const preview = use(MarkdownPreviewContext)
  if (!preview) return <source {...props} media={media} srcSet={srcSet} />
  return (
    <source
      {...props}
      media={previewMedia(media, preview.colorMode)}
      srcSet={srcSet ? previewSourceSet(srcSet, preview) : undefined}
    />
  )
}

/** A light or dark query answered by the app's colour mode; any other query left to the browser. */
function previewMedia(media: string | undefined, colorMode: Preview['colorMode']) {
  const scheme = media ? COLOR_SCHEME_QUERY.exec(media)?.[1]?.toLowerCase() : undefined
  if (!scheme) return media
  return scheme === colorMode ? 'all' : 'not all'
}

/**
 * A `<picture>` in rendered markdown, which tells its `<img>` when the source the browser will pick
 * is a workspace file: that request needs CORS, and an external image that sends no CORS headers
 * would fail with it.
 */
export function MarkdownPreviewPicture({
  img,
  sources,
}: {
  readonly img: MarkdownPictureImageMeta | null
  readonly sources: readonly MarkdownPictureSourceMeta[]
}) {
  const preview = use(MarkdownPreviewContext)
  const chosen = preview ? sources.find((source) => applies(source, preview) !== false) : undefined
  // The chosen source decides the request mode; with none, the image's own `src` does. A source
  // that depends on the screen (a width query) asks for no CORS: an external image without CORS
  // headers would otherwise fail.
  const workspace =
    preview && chosen
      ? applies(chosen, preview) === true && loadsFromWorkspace(chosen.srcset, preview)
      : null
  return (
    <MarkdownPictureContext value={workspace}>
      <picture>
        {sources.map((source, index) => (
          <MarkdownPreviewSource key={index} media={source.media} srcSet={source.srcset} />
        ))}
        {img ? (
          <MarkdownPreviewImage
            alt={img.alt}
            height={img.height}
            src={img.src}
            title={img.title}
            width={img.width}
          />
        ) : null}
      </picture>
    </MarkdownPictureContext>
  )
}

function previewSourceSet(srcSet: string, preview: PreviewPaths & { readonly origin: string }) {
  return sourceSetCandidates(srcSet)
    .map(({ url, descriptor }) => {
      const source = markdownPreviewImageSource(
        url,
        preview.documentPath,
        preview.rootPath,
        preview.origin,
      )
      if (!source) return null
      const validated = validateMarkdownUrl(source, 'src')
      if (!validated) return null
      return descriptor ? `${validated} ${descriptor}` : validated
    })
    .filter((candidate) => candidate !== null)
    .join(', ')
}

function loadsFromWorkspace(srcSet: string, preview: PreviewPaths) {
  return sourceSetCandidates(srcSet).some(
    ({ url }) => markdownPreviewTarget(url, preview.documentPath, preview.rootPath).kind === 'file',
  )
}

/** Whether the browser takes this source: known for colour-scheme queries, `undefined` otherwise. */
function applies(source: MarkdownPictureSourceMeta, preview: Preview): boolean | undefined {
  const media = previewMedia(source.media, preview.colorMode)
  if (media === 'not all') return false
  if (media && media !== 'all') return undefined
  return true
}

/**
 * The candidates of a `srcset`, split on HTML ASCII whitespace (`[ \t\n\f\r]`) the way browsers do:
 * a URL runs to the next ASCII space, and a descriptor runs to the next comma outside parentheses.
 */
export function sourceSetCandidates(
  srcSet: string,
): { readonly url: string; readonly descriptor: string }[] {
  return splitSrcSetCandidates(srcSet)
}
