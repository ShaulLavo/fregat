import { MARKDOWN_CLASS_NAMES } from '../utils/decorate'
import { MARKDOWN_ID_PREFIX } from '../utils/sanitize-schema'
import type { MarkdownBlockNode, MarkdownFootnoteDefinitionNode } from '../utils/semantic-ir'

export type FootnoteReferenceRegistration = {
  readonly counter: number
  readonly refId: string
  readonly defHref: string
  readonly describedBy: string
}

export type FootnoteBackrefSpec = {
  readonly href: string
  readonly ariaLabel: string
  readonly rereferenceIndex: number
}

export type FootnoteItemSpec = {
  readonly key: string
  readonly id: string
  readonly definition: MarkdownFootnoteDefinitionNode
  readonly backrefs: readonly FootnoteBackrefSpec[]
}

export type PendingFootnoteDefinition = {
  readonly key: string
  readonly definition: MarkdownFootnoteDefinitionNode
}

export type FootnoteCollector = {
  readonly hasDefinition: (identifier: string) => boolean
  readonly registerReference: (identifier: string) => FootnoteReferenceRegistration
  readonly nextPendingDefinition: () => PendingFootnoteDefinition | null
  readonly footerItems: () => readonly FootnoteItemSpec[]
}

const FOOTNOTE_LABEL_ID = `${MARKDOWN_ID_PREFIX}footnote-label`

const EMPTY_ITEMS: readonly FootnoteItemSpec[] = []

const EMPTY_FOOTNOTE_COLLECTOR: FootnoteCollector = {
  hasDefinition: () => false,
  registerReference: () => ({
    counter: 0,
    refId: '',
    defHref: '',
    describedBy: FOOTNOTE_LABEL_ID,
  }),
  nextPendingDefinition: () => null,
  footerItems: () => EMPTY_ITEMS,
}

export function createFootnoteCollector(nodes: readonly MarkdownBlockNode[]): FootnoteCollector {
  const definitions = collectDefinitions(nodes, null)
  if (!definitions) return EMPTY_FOOTNOTE_COLLECTOR
  const order: string[] = []
  const orderIndex = new Map<string, number>()
  const counts = new Map<string, number>()
  let pendingCursor = 0

  return {
    hasDefinition(identifier) {
      return definitions.has(identifier.toUpperCase())
    },
    registerReference(identifier) {
      const id = identifier.toUpperCase()
      const safeId = normalizeFootnoteSlug(id.toLowerCase())
      let count = counts.get(id)
      let counter: number
      if (count === undefined) {
        count = 0
        order.push(id)
        counter = order.length
        orderIndex.set(id, counter)
      } else {
        counter = orderIndex.get(id) ?? order.length
      }
      count += 1
      counts.set(id, count)
      const suffix = count > 1 ? `-${count}` : ''
      return {
        counter,
        refId: `${MARKDOWN_ID_PREFIX}fnref-${safeId}${suffix}`,
        defHref: `#${MARKDOWN_ID_PREFIX}fn-${safeId}`,
        describedBy: FOOTNOTE_LABEL_ID,
      }
    },
    nextPendingDefinition() {
      while (pendingCursor < order.length) {
        const id = order[pendingCursor]!
        pendingCursor += 1
        const definition = definitions.get(id)
        if (definition) return { key: id, definition }
      }
      return null
    },
    footerItems() {
      const items: FootnoteItemSpec[] = []
      for (let referenceIndex = 0; referenceIndex < order.length; referenceIndex += 1) {
        const id = order[referenceIndex]!
        const definition = definitions.get(id)
        if (!definition) continue
        const safeId = normalizeFootnoteSlug(id.toLowerCase())
        const total = counts.get(id) ?? 0
        const backrefs: FootnoteBackrefSpec[] = []
        for (let rereferenceIndex = 1; rereferenceIndex <= total; rereferenceIndex += 1) {
          const suffix = rereferenceIndex > 1 ? `-${rereferenceIndex}` : ''
          backrefs.push({
            href: `#${MARKDOWN_ID_PREFIX}fnref-${safeId}${suffix}`,
            ariaLabel: `Back to reference ${referenceIndex + 1}${suffix}`,
            rereferenceIndex,
          })
        }
        items.push({ key: id, id: `${MARKDOWN_ID_PREFIX}fn-${safeId}`, definition, backrefs })
      }
      return items
    },
  }
}

export function createFootnoteBackrefAnchor(
  doc: Document,
  spec: FootnoteBackrefSpec,
): HTMLAnchorElement {
  const anchor = doc.createElement('a')
  anchor.setAttribute('href', spec.href)
  anchor.setAttribute('data-footnote-backref', '')
  anchor.setAttribute('aria-label', spec.ariaLabel)
  anchor.className = `${MARKDOWN_CLASS_NAMES.a} data-footnote-backref`
  anchor.append(doc.createTextNode('↩'))
  if (spec.rereferenceIndex > 1) {
    const sup = doc.createElement('sup')
    sup.className = MARKDOWN_CLASS_NAMES.sup ?? ''
    sup.textContent = String(spec.rereferenceIndex)
    anchor.append(sup)
  }
  return anchor
}

export function appendBackrefsToListItem(
  doc: Document,
  listItem: HTMLLIElement,
  backrefNodes: readonly Node[],
): void {
  if (backrefNodes.length === 0) return
  const tail = listItem.lastElementChild
  const target: Element = tail && tail.tagName === 'P' ? tail : listItem
  if (target.tagName === 'P') {
    const last = target.lastChild
    if (last && last.nodeType === 3) {
      last.textContent = `${last.textContent ?? ''} `
    } else {
      target.append(doc.createTextNode(' '))
    }
  }
  for (let index = 0; index < backrefNodes.length; index += 1) {
    if (index > 0) target.append(doc.createTextNode(' '))
    target.append(backrefNodes[index]!)
  }
}

export function createFootnotesSectionHeader(doc: Document): HTMLHeadingElement {
  const heading = doc.createElement('h2')
  heading.className = 'sr-only'
  heading.id = FOOTNOTE_LABEL_ID
  heading.textContent = 'Footnotes'
  return heading
}

function collectDefinitions(
  nodes: readonly MarkdownBlockNode[],
  initial: Map<string, MarkdownFootnoteDefinitionNode> | null,
): Map<string, MarkdownFootnoteDefinitionNode> | null {
  let byId = initial
  for (const node of nodes) {
    if (node.type === 'footnoteDefinition') {
      byId ??= new Map()
      const id = node.identifier.toUpperCase()
      if (!byId.has(id)) byId.set(id, node)
      byId = collectDefinitions(node.children, byId)
      continue
    }
    if (node.type === 'quote') {
      byId = collectDefinitions(node.children, byId)
      continue
    }
    if (node.type === 'list') {
      for (const item of node.items) byId = collectDefinitions(item.children, byId)
    }
  }
  return byId
}

function normalizeFootnoteSlug(value: string): string {
  return encodeURI(value).replace(/%[0-9a-f]{2}/giu, (match) => match.toUpperCase())
}
