import { useEffect, useSyncExternalStore } from 'react'

import type { MarkdownDomExtensions } from '../dom/emit-nodes'
import {
  loadedMarkdownExtensions,
  loadMarkdownExtension,
  subscribeMarkdownExtensions,
} from '../state/extensions'
import type { MarkdownBlock } from '../utils/blocks'

export function useMarkdownExtensions(blocks: readonly MarkdownBlock[]): MarkdownDomExtensions {
  const extensions = useSyncExternalStore(
    subscribeMarkdownExtensions,
    loadedMarkdownExtensions,
    loadedMarkdownExtensions,
  )
  const loadRaw = blocks.some((block) => block.hasHtml) && !extensions.dompurify
  const loadMath = blocks.some((block) => block.hasMath) && !extensions.katex
  useEffect(() => {
    if (loadRaw) void loadMarkdownExtension('raw')
    if (loadMath) void loadMarkdownExtension('math')
  }, [loadMath, loadRaw])
  return extensions
}
