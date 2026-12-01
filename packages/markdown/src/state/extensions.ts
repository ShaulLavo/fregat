import { QueryClient } from '@tanstack/query-core'

import type { MarkdownDomExtensions } from '../dom/emit-nodes'
import type { KatexRenderer } from '../dom/math'
import type { DomPurifySanitizer } from '../dom/sanitize'
import { markdownResourceKeys } from './query-keys'

export type MarkdownExtensionName = 'raw' | 'math'

type ExtensionLoaders = {
  readonly raw: () => Promise<{ readonly default: DomPurifySanitizer }>
  readonly math: () => Promise<{ readonly default: KatexRenderer }>
}

const defaultLoaders: ExtensionLoaders = {
  raw: () => import('dompurify').then((module) => ({ default: module.default })),
  math: () => import('katex').then((module) => ({ default: module.default })),
}

const NONE: MarkdownDomExtensions = Object.freeze({ dompurify: null, katex: null })
const resources = new QueryClient()
let loaders: ExtensionLoaders = defaultLoaders
let snapshot: MarkdownDomExtensions = NONE

// A stable derived snapshot keys the synchronous DOM reconciler caches.
export function loadedMarkdownExtensions(): MarkdownDomExtensions {
  const dompurify =
    resources.getQueryData<DomPurifySanitizer>(markdownResourceKeys.extension('raw')) ?? null
  const katex =
    resources.getQueryData<KatexRenderer>(markdownResourceKeys.extension('math')) ?? null
  if (snapshot.dompurify === dompurify && snapshot.katex === katex) return snapshot
  snapshot = dompurify || katex ? Object.freeze({ dompurify, katex }) : NONE
  return snapshot
}

export function subscribeMarkdownExtensions(listener: () => void) {
  return resources.getQueryCache().subscribe(listener)
}

export function loadMarkdownExtension(name: MarkdownExtensionName): Promise<MarkdownDomExtensions> {
  return resources
    .query({
      queryKey: markdownResourceKeys.extension(name),
      queryFn: async () => (await loaders[name]()).default,
      staleTime: 'static',
      gcTime: Infinity,
      networkMode: 'always',
      structuralSharing: false,
      retry: false,
    })
    .then(loadedMarkdownExtensions)
    .catch(loadedMarkdownExtensions)
}

export function setMarkdownExtensionLoaders(next: Partial<ExtensionLoaders> | null): void {
  loaders = { ...defaultLoaders, ...next }
  resources.clear()
  snapshot = NONE
}
