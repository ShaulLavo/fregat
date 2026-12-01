import { Window } from 'happy-dom'

import { emitBlock, type MarkdownDomExtensions } from '../src/dom/emit-nodes'
import type { MarkdownBlock } from '../src/utils/blocks'
import { observeDomElement, type Observation } from './qualification'

const domWindow = new Window()
const EMPTY_EXTENSIONS: MarkdownDomExtensions = { dompurify: null, katex: null }

/**
 * Emits blocks through the direct DOM emitter into a happy-dom document (without DOMPurify,
 * which does not support happy-dom; mixed-HTML/sanitizer cases are observed in Playwright).
 */
export function observeBlocks(
  blocks: readonly MarkdownBlock[],
  extensions: MarkdownDomExtensions = EMPTY_EXTENSIONS,
): Observation {
  const doc = domWindow.document as unknown as Document
  const host = doc.createElement('div')
  const safeExtensions: MarkdownDomExtensions = { dompurify: null, katex: extensions.katex }
  const hadDocument = 'document' in globalThis
  const previousDocument = (globalThis as { document?: Document }).document
  if (!hadDocument) (globalThis as { document?: Document }).document = doc
  try {
    for (const block of blocks) {
      const emitted = emitBlock(doc, block, safeExtensions, {})
      for (const node of emitted.nodes) host.append(node)
    }
    return observeDomElement(host)
  } finally {
    if (!hadDocument) {
      if (previousDocument === undefined) {
        delete (globalThis as { document?: Document }).document
      } else {
        ;(globalThis as { document?: Document }).document = previousDocument
      }
    }
  }
}
