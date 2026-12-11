import type { MarkdownBlock } from '../utils/blocks'
import { MARKDOWN_CLASS_NAMES, MARKDOWN_TABLE_WRAPPER_CLASS_NAME } from '../utils/decorate'
import { composeCodeLines, encodeCodeLines } from '../utils/inline-code-source'
import { projectRangeLines } from '../utils/positions'
import {
  encodeMarkdownUri,
  prefixFragmentHref,
  validateMarkdownUrl,
} from '../utils/sanitize-schema'
import type {
  MarkdownBlockNode,
  MarkdownCodeBlockNode,
  MarkdownInlineCodeNode,
  MarkdownInlineNode,
  MarkdownLinkNode,
  MarkdownListItemNode,
  MarkdownListNode,
  MarkdownMathBlockNode,
  MarkdownTableNode,
  SourceLines,
  SourceRange,
} from '../utils/semantic-ir'
import {
  appendBackrefsToListItem,
  createFootnoteBackrefAnchor,
  createFootnoteCollector,
  createFootnotesSectionHeader,
  type FootnoteCollector,
} from './footnotes'
import { renderMathInto, type KatexRenderer } from './math'
import { createRandomNonce, sanitizeMixedHtml, type DomPurifySanitizer } from './sanitize'

export type MarkdownSlotKind = 'codeBlock' | 'inlineCode' | 'image' | 'link' | 'picture'

export type MarkdownCodeBlockSlotInput = {
  readonly code: string
  readonly incomplete: boolean
  readonly language: string
  readonly meta: string | undefined
  readonly sourceLines?: SourceLines
}

export type MarkdownInlineCodeSlotInput = {
  readonly value: string
  readonly className: string
  readonly insideLink: boolean
  readonly sourceLines?: SourceLines
  readonly sourceCodeLines?: string
}

export type MarkdownImageSlotInput = {
  readonly src: string | undefined
  readonly alt: string
  readonly title: string | undefined
  readonly width: string | undefined
  readonly height: string | undefined
  readonly className: string
  readonly insideLink: boolean
  readonly sourceLines?: SourceLines
}

export type MarkdownLinkSlotInput = {
  readonly href: string | undefined
  readonly title: string | undefined
  readonly id: string | undefined
  readonly name?: string | undefined
  readonly ariaLabel: string | undefined
  readonly ariaLabelledBy?: string | undefined
  readonly ariaDescribedBy: string | undefined
  readonly dir?: string | undefined
  readonly lang?: string | undefined
  readonly hrefLang?: string | undefined
  readonly dataFootnoteRef: boolean
  readonly dataFootnoteBackref: boolean
  readonly incomplete: boolean
  readonly className: string
  readonly childNodes: readonly ChildNode[]
  readonly sourceLines?: SourceLines
}

/** Projects a `MarkdownLinkSlotInput` into standard HTML anchor props for link islands. */
export function markdownLinkAnchorProps(input: MarkdownLinkSlotInput) {
  return {
    'aria-describedby': input.ariaDescribedBy,
    'aria-label': input.ariaLabel,
    'aria-labelledby': input.ariaLabelledBy,
    className: input.className,
    'data-footnote-backref': input.dataFootnoteBackref ? '' : undefined,
    'data-footnote-ref': input.dataFootnoteRef ? '' : undefined,
    'data-incomplete': input.incomplete ? 'true' : undefined,
    'data-source-end-line': input.sourceLines?.end,
    'data-source-line': input.sourceLines?.start,
    dir: input.dir,
    href: input.href,
    hrefLang: input.hrefLang,
    id: input.id,
    lang: input.lang,
    name: input.name,
    title: input.title,
  }
}

export type MarkdownPictureSourceMeta = {
  readonly srcset: string
  readonly media: string | undefined
}

export type MarkdownPictureImageMeta = {
  readonly src: string | undefined
  readonly alt: string
  readonly title: string | undefined
  readonly width: string | undefined
  readonly height: string | undefined
}

export type MarkdownPictureSlotInput = {
  readonly sources: readonly MarkdownPictureSourceMeta[]
  readonly img: MarkdownPictureImageMeta | null
  readonly insideLink: boolean
  readonly sourceLines?: SourceLines
}

export type MarkdownSlotRenderers<TIsland> = {
  readonly codeBlock?: (input: MarkdownCodeBlockSlotInput) => TIsland | null
  readonly inlineCode?: (input: MarkdownInlineCodeSlotInput) => TIsland | null
  readonly image?: (input: MarkdownImageSlotInput) => TIsland | null
  readonly link?: (input: MarkdownLinkSlotInput) => TIsland | null
  readonly picture?: (input: MarkdownPictureSlotInput) => TIsland | null
}

export type MarkdownHostOptions<TIsland> = {
  readonly slots?: MarkdownSlotRenderers<TIsland>
  readonly allowImageDataUri?: boolean
}

export type MarkdownSlotEntry<TIsland> = {
  readonly key: string
  readonly kind: MarkdownSlotKind
  readonly host: HTMLElement
  readonly childNodes?: readonly ChildNode[]
  readonly island: TIsland
  /** Exact semantic IR code-block order index so HTML foster-parenting cannot swap hosts. */
  readonly semanticCodeIndex?: number
  /** Re-renders raw HTML slots stamped with block-level source lines when the block grows in place. */
  readonly rebindBlockLines?: (sourceLines: SourceLines) => TIsland | null
}

export type MarkdownDomExtensions = {
  readonly dompurify: DomPurifySanitizer | null
  readonly katex: KatexRenderer | null
}

export type EmittedBlock<TIsland> = {
  readonly nodes: readonly ChildNode[]
  readonly slots: readonly MarkdownSlotEntry<TIsland>[]
  /** Raw HTML elements stamped with `blockAuthoredLines(block)` so in-place updates keep them synced. */
  readonly blockRangeRawElements: readonly HTMLElement[]
}

type TrustedNodeMeta = {
  readonly sourceLines?: SourceLines
  readonly sourceCodeLines?: string
  readonly incomplete?: boolean
  readonly meta?: string
  readonly dataMarkdown?: string
  readonly taskChecked?: boolean
  readonly taskLoose?: boolean
  readonly containsTaskList?: boolean
  readonly footnotesSection?: boolean
  readonly footnoteHeading?: boolean
  readonly footnoteRef?: { readonly id: string; readonly describedBy: string }
  readonly footnoteBackref?: { readonly ariaLabel: string }
  readonly codeBlock?: MarkdownCodeBlockSlotInput
  readonly semanticCodeIndex?: number
  readonly math?: { readonly value: string; readonly displayMode: boolean; readonly meta?: string }
  readonly markdownImageSrc?: string
}

type EmitState<TIsland> = {
  readonly doc: Document
  readonly block: MarkdownBlock
  readonly extensions: MarkdownDomExtensions
  readonly hostOptions: MarkdownHostOptions<TIsland>
  readonly footnotes: FootnoteCollector
  readonly openFenceNode: MarkdownCodeBlockNode | null
  readonly mode: 'fast' | 'mixed'
  readonly markerAttr: string
  readonly trusted: Map<string, TrustedNodeMeta>
  readonly rawChunks: string[]
  readonly rawTokenPrefix: string
  readonly slots: MarkdownSlotEntry<TIsland>[]
  readonly blockRangeRawElements: HTMLElement[]
  rawMinLine: number
  rawMaxLine: number
  nextTrustedId: number
  nextSemanticCodeIndex: number
  rawCodeSlotIndex: number
  inlineSlotIndex: number
}

const RAW_BLOCK_TAGS = new Set([
  'article',
  'blockquote',
  'details',
  'div',
  'dl',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'li',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
])

const EMPTY_TRUSTED_MAP = new Map<string, TrustedNodeMeta>()
const EMPTY_RAW_CHUNKS: string[] = []
const EMPTY_ELEMENTS: HTMLElement[] = []

export function emitBlock<TIsland>(
  doc: Document,
  block: MarkdownBlock,
  extensions: MarkdownDomExtensions,
  hostOptions: MarkdownHostOptions<TIsland>,
): EmittedBlock<TIsland> {
  const mode = block.hasHtml && extensions.dompurify !== null ? 'mixed' : 'fast'
  const nonce = mode === 'mixed' ? createRandomNonce() : ''
  const state: EmitState<TIsland> = {
    doc,
    block,
    extensions,
    hostOptions,
    footnotes: createFootnoteCollector(block.nodes),
    openFenceNode: block.openFence ? findLastCodeBlock(block.nodes) : null,
    mode,
    markerAttr: nonce ? `data-m-${nonce}` : '',
    trusted: mode === 'mixed' ? new Map() : EMPTY_TRUSTED_MAP,
    rawChunks: mode === 'mixed' ? [] : EMPTY_RAW_CHUNKS,
    rawTokenPrefix: nonce ? `raw-${nonce}-` : '',
    slots: [],
    blockRangeRawElements: mode === 'mixed' ? [] : EMPTY_ELEMENTS,
    rawMinLine: Number.POSITIVE_INFINITY,
    rawMaxLine: 0,
    nextTrustedId: 0,
    nextSemanticCodeIndex: 0,
    rawCodeSlotIndex: 0,
    inlineSlotIndex: 0,
  }

  if (mode === 'fast') {
    const nodes: ChildNode[] = []
    for (const node of block.nodes) {
      const emitted = emitBlockNode(state, node, false)
      if (emitted) nodes.push(emitted as ChildNode)
    }
    const footer = buildFootnotesSection(state)
    if (footer) nodes.push(footer)
    return {
      nodes,
      slots: state.slots,
      blockRangeRawElements: EMPTY_ELEMENTS,
    }
  }

  const detached = doc.createElement('div')
  emitSemanticBlocks(state, block.nodes, detached, false)
  const footer = buildFootnotesSection(state)
  if (footer) detached.append(footer)
  const compositeHtml = interleaveRawHtml(detached.innerHTML, state.rawTokenPrefix, state.rawChunks)
  const sanitized = sanitizeMixedHtml(extensions.dompurify!, compositeHtml, state.markerAttr)
  finalizeMixedFragment(state, sanitized)
  return {
    nodes: Array.from(sanitized.childNodes),
    slots: state.slots,
    blockRangeRawElements: state.blockRangeRawElements,
  }
}

/** Emits a sequence of semantic block nodes into `parent` without inter-block root whitespace. */
function emitSemanticBlocks<TIsland>(
  state: EmitState<TIsland>,
  nodes: readonly MarkdownBlockNode[],
  parent: ParentNode,
  insideLink: boolean,
): void {
  for (const node of nodes) {
    const emitted = emitBlockNode(state, node, insideLink)
    if (emitted) parent.append(emitted)
  }
}

function emitBlockNode<TIsland>(
  state: EmitState<TIsland>,
  node: MarkdownBlockNode,
  insideLink: boolean,
): Node | null {
  switch (node.type) {
    case 'paragraph':
      return emitParagraph(state, node, insideLink)
    case 'heading':
      return emitHeading(state, node, insideLink)
    case 'quote':
      return emitQuote(state, node, insideLink)
    case 'list':
      return emitList(state, node, insideLink)
    case 'code':
      return emitCodeBlock(state, node)
    case 'html':
      return emitRawHtmlNode(state, node.value, node.range)
    case 'math':
      return emitMathBlock(state, node)
    case 'thematicBreak':
      return emitThematicBreak(state, node.range)
    case 'table':
      return emitTable(state, node, insideLink)
    case 'definition':
    case 'footnoteDefinition':
      return null
    default: {
      const exhaustive: never = node
      return exhaustive
    }
  }
}

function emitParagraph<TIsland>(
  state: EmitState<TIsland>,
  node: Extract<MarkdownBlockNode, { type: 'paragraph' }>,
  insideLink: boolean,
): HTMLElement {
  const el = state.doc.createElement('p')
  decorateSemanticElement(state, el, 'p', node.range, node.sourceLines)
  emitInlines(state, node.children, el, insideLink)
  return el
}

function emitHeading<TIsland>(
  state: EmitState<TIsland>,
  node: Extract<MarkdownBlockNode, { type: 'heading' }>,
  insideLink: boolean,
): HTMLElement {
  const tag = `h${node.depth}`
  const el = state.doc.createElement(tag)
  decorateSemanticElement(state, el, tag, node.range, node.sourceLines)
  emitInlines(state, node.children, el, insideLink)
  return el
}

function emitQuote<TIsland>(
  state: EmitState<TIsland>,
  node: Extract<MarkdownBlockNode, { type: 'quote' }>,
  insideLink: boolean,
): HTMLElement {
  const el = state.doc.createElement('blockquote')
  decorateSemanticElement(state, el, 'blockquote', node.range, node.sourceLines)
  const children = collectBlockChildren(state, node.children, insideLink)
  appendWrapped(state.doc, el, children, true)
  return el
}

function emitList<TIsland>(
  state: EmitState<TIsland>,
  node: MarkdownListNode,
  insideLink: boolean,
): HTMLElement {
  const tag = node.ordered ? 'ol' : 'ul'
  const el = state.doc.createElement(tag)
  if (node.ordered && typeof node.start === 'number' && node.start !== 1) {
    el.setAttribute('start', String(node.start))
  }
  const hasTasks = node.items.some((item) => typeof item.checked === 'boolean')
  const loose = node.spread || node.items.some((item) => item.spread)
  decorateSemanticElement(state, el, tag, node.range, node.sourceLines, {
    containsTaskList: hasTasks || undefined,
  })
  if (state.mode === 'fast' && hasTasks) {
    el.className = joinClasses('contains-task-list', el.className)
  }
  const items = node.items.map((item) => emitListItem(state, item, loose, insideLink))
  appendWrapped(state.doc, el, items, true)
  return el
}

function emitListItem<TIsland>(
  state: EmitState<TIsland>,
  item: MarkdownListItemNode,
  loose: boolean,
  insideLink: boolean,
): HTMLLIElement {
  const li = state.doc.createElement('li')
  const isTask = typeof item.checked === 'boolean'
  decorateSemanticElement(state, li, 'li', item.range, item.sourceLines, {
    taskChecked: isTask ? (item.checked as boolean) : undefined,
    taskLoose: isTask ? loose : undefined,
  })
  if (state.mode === 'fast' && isTask) {
    li.className = joinClasses('task-list-item', li.className)
  }

  const results = collectBlockChildren(state, item.children, insideLink)
  if (state.mode === 'fast' && isTask) {
    prependTaskCheckboxInResults(state.doc, results, item.checked as boolean)
  }

  for (let index = 0; index < results.length; index += 1) {
    const child = results[index]!
    const isParagraph = isElementWithTag(child, 'P')
    if (loose || index !== 0 || !isParagraph) li.append(state.doc.createTextNode('\n'))
    if (isParagraph && !loose) {
      li.append(...Array.from(child.childNodes))
    } else {
      li.append(child)
    }
  }
  const tail = results.at(-1)
  if (tail && (loose || !isElementWithTag(tail, 'P'))) {
    li.append(state.doc.createTextNode('\n'))
  }
  return li
}

function isElementNode(node: Node | null | undefined): node is HTMLElement {
  return Boolean(node && node.nodeType === 1)
}

function isElementWithTag(node: Node | null | undefined, tagName: string): node is HTMLElement {
  return isElementNode(node) && node.tagName === tagName
}

function prependTaskCheckboxInResults(doc: Document, results: Node[], checked: boolean): void {
  const head = results[0]
  let paragraph: HTMLElement
  if (isElementWithTag(head, 'P')) {
    paragraph = head
  } else {
    paragraph = doc.createElement('p')
    results.unshift(paragraph)
  }
  if (paragraph.childNodes.length > 0) {
    paragraph.prepend(doc.createTextNode(' '))
  }
  paragraph.prepend(createTaskCheckbox(doc, checked))
}

function createTaskCheckbox(doc: Document, checked: boolean): HTMLInputElement {
  const input = doc.createElement('input')
  input.setAttribute('type', 'checkbox')
  input.setAttribute('disabled', '')
  if (checked) input.setAttribute('checked', '')
  return input
}

function emitCodeBlock<TIsland>(
  state: EmitState<TIsland>,
  node: MarkdownCodeBlockNode,
): HTMLElement {
  const language = firstLanguageToken(node.language)
  const sourceLines = resolveLines(state, node.range, node.sourceLines)
  const incomplete = state.openFenceNode === node
  if (language === 'math' && state.extensions.katex !== null && !incomplete) {
    return emitRenderedMathBlock(state, node.value, node.meta ?? undefined, sourceLines)
  }
  const slotInput: MarkdownCodeBlockSlotInput = {
    code: node.value,
    incomplete,
    language,
    meta: node.meta ?? undefined,
    sourceLines,
  }
  const semanticCodeIndex = state.nextSemanticCodeIndex
  state.nextSemanticCodeIndex += 1
  if (state.mode === 'fast') {
    const slotted = tryCodeBlockSlot(state, slotInput, semanticCodeIndex)
    if (slotted) return slotted
    return createPlainCodeBlock(state.doc, slotInput, false)
  }
  const pre = state.doc.createElement('pre')
  const code = state.doc.createElement('code')
  code.textContent = node.value ? `${node.value}\n` : ''
  pre.append(code)
  tagTrusted(state, pre, { sourceLines, codeBlock: slotInput, semanticCodeIndex })
  return pre
}

function emitMathBlock<TIsland>(
  state: EmitState<TIsland>,
  node: MarkdownMathBlockNode,
): HTMLElement {
  const sourceLines = resolveLines(state, node.range, node.sourceLines)
  if (state.extensions.katex !== null) {
    return emitRenderedMathBlock(state, node.value, node.meta ?? undefined, sourceLines)
  }
  const slotInput: MarkdownCodeBlockSlotInput = {
    code: node.value,
    incomplete: false,
    language: 'math',
    meta: node.meta ?? undefined,
    sourceLines,
  }
  const semanticCodeIndex = state.nextSemanticCodeIndex
  state.nextSemanticCodeIndex += 1
  if (state.mode === 'fast') {
    const slotted = tryCodeBlockSlot(state, slotInput, semanticCodeIndex)
    if (slotted) return slotted
    return createPlainCodeBlock(state.doc, slotInput, true)
  }
  const pre = state.doc.createElement('pre')
  const code = state.doc.createElement('code')
  code.textContent = node.value
  pre.append(code)
  tagTrusted(state, pre, {
    sourceLines,
    math: { value: node.value, displayMode: true, meta: node.meta ?? undefined },
    codeBlock: slotInput,
    semanticCodeIndex,
  })
  return pre
}

function emitRenderedMathBlock<TIsland>(
  state: EmitState<TIsland>,
  value: string,
  meta: string | undefined,
  sourceLines: SourceLines | undefined,
): HTMLElement {
  const host = state.doc.createElement('div')
  host.className = 'math math-display'
  if (state.mode === 'fast') {
    applySourceLines(host, sourceLines)
    renderMathInto(state.extensions.katex!, value, host, true)
    return host
  }
  tagTrusted(state, host, { sourceLines, math: { value, displayMode: true, meta } })
  return host
}

function tryCodeBlockSlot<TIsland>(
  state: EmitState<TIsland>,
  input: MarkdownCodeBlockSlotInput,
  semanticCodeIndex?: number,
  rebindBlockLines?: (sourceLines: SourceLines) => TIsland | null,
): HTMLElement | null {
  const renderer = state.hostOptions.slots?.codeBlock
  if (!renderer) return null
  const island = renderer(input)
  if (island === null) return null
  const host = state.doc.createElement('div')
  host.setAttribute('data-md-slot', 'code-block')
  host.className = 'min-w-0'
  let key: string
  if (semanticCodeIndex !== undefined) {
    key = `${state.block.key}:code:${semanticCodeIndex}`
  } else {
    key = `${state.block.key}:raw-code:${state.rawCodeSlotIndex}`
    state.rawCodeSlotIndex += 1
  }
  state.slots.push({ key, kind: 'codeBlock', host, island, semanticCodeIndex, rebindBlockLines })
  return host
}

function createPlainCodeBlock(
  doc: Document,
  input: MarkdownCodeBlockSlotInput,
  isMathFallback: boolean,
): HTMLElement {
  const pre = doc.createElement('pre')
  pre.className = MARKDOWN_CLASS_NAMES.pre ?? ''
  applySourceLines(pre, input.sourceLines)
  const code = doc.createElement('code')
  if (isMathFallback) {
    code.className = 'language-math'
  } else if (input.language) {
    code.className = `language-${input.language}`
  }
  if (input.meta) code.setAttribute('data-meta', input.meta)
  if (input.incomplete) code.setAttribute('data-incomplete', 'true')
  applySourceLines(code, input.sourceLines)
  code.textContent = plainCodeBlockText(input.code, isMathFallback)
  pre.append(code)
  return pre
}

function plainCodeBlockText(code: string, isMathFallback: boolean): string {
  if (isMathFallback) return code
  return code ? `${code}\n` : ''
}

function emitThematicBreak<TIsland>(
  state: EmitState<TIsland>,
  range: SourceRange | null,
): HTMLElement {
  const hr = state.doc.createElement('hr')
  decorateSemanticElement(state, hr, 'hr', range)
  return hr
}

function emitTable<TIsland>(
  state: EmitState<TIsland>,
  node: MarkdownTableNode,
  insideLink: boolean,
): HTMLElement {
  const table = state.doc.createElement('table')
  decorateSemanticElement(state, table, 'table', node.range, node.sourceLines)
  const sections: HTMLElement[] = []
  const [headerRow, ...bodyRows] = node.rows
  if (headerRow) {
    const thead = state.doc.createElement('thead')
    decorateSemanticElement(state, thead, 'thead', headerRow.range)
    const tr = emitTableRow(state, headerRow, node.align, true, insideLink)
    thead.append(tr)
    sections.push(thead)
  }
  if (bodyRows.length > 0) {
    const tbody = state.doc.createElement('tbody')
    const first = bodyRows[0]?.range
    const last = bodyRows.at(-1)?.range
    const bodyRange = first && last ? { start: first.start, end: last.end } : null
    decorateSemanticElement(state, tbody, 'tbody', bodyRange)
    const rows = bodyRows.map((row) => emitTableRow(state, row, node.align, false, insideLink))
    tbody.append(...rows)
    sections.push(tbody)
  }
  table.append(...sections)
  if (state.mode === 'mixed') return table
  return wrapTableElement(state.doc, table)
}

function emitTableRow<TIsland>(
  state: EmitState<TIsland>,
  row: MarkdownTableNode['rows'][number],
  align: MarkdownTableNode['align'],
  isHeader: boolean,
  insideLink: boolean,
): HTMLTableRowElement {
  const tr = state.doc.createElement('tr')
  decorateSemanticElement(state, tr, 'tr', row.range)
  const tag = isHeader ? 'th' : 'td'
  const cells = row.cells.map((cell, index) => {
    const cellEl = state.doc.createElement(tag)
    decorateSemanticElement(state, cellEl, tag, cell.range)
    const columnAlign = align[index]
    if (columnAlign) {
      cellEl.setAttribute('align', columnAlign)
      if (isHeader && state.mode === 'fast') applyHeaderAlignClass(cellEl, columnAlign)
    }
    emitInlines(state, cell.children, cellEl, insideLink)
    return cellEl
  })
  tr.append(...cells)
  return tr
}

function wrapTableElement(doc: Document, table: HTMLElement): HTMLDivElement {
  const wrapper = doc.createElement('div')
  wrapper.className = MARKDOWN_TABLE_WRAPPER_CLASS_NAME
  wrapper.append(table)
  return wrapper
}

function applyHeaderAlignClass(cell: HTMLElement, align: string | null): void {
  if (align === 'center') {
    cell.className = cell.className.replace(/\btext-left\b/u, 'text-center')
    return
  }
  if (align === 'right') {
    cell.className = cell.className.replace(/\btext-left\b/u, 'text-right')
  }
}

function emitInlines<TIsland>(
  state: EmitState<TIsland>,
  nodes: readonly MarkdownInlineNode[],
  parent: ParentNode,
  insideLink: boolean,
): void {
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]!
    const afterBreak = index > 0 && nodes[index - 1]?.type === 'break'
    const emitted = emitInlineNode(state, node, insideLink)
    if (!emitted) continue
    if (afterBreak) trimLeadingBreakSpace(emitted)
    parent.append(emitted)
  }
}

function trimLeadingBreakSpace(node: Node): void {
  if (node.nodeType === 3) {
    node.textContent = (node.textContent ?? '').replace(/^[ \t]+/u, '')
    return
  }
  const first = node.firstChild
  if (first && first.nodeType === 3) {
    first.textContent = (first.textContent ?? '').replace(/^[ \t]+/u, '')
  }
}

function emitInlineNode<TIsland>(
  state: EmitState<TIsland>,
  node: MarkdownInlineNode,
  insideLink: boolean,
): Node | null {
  switch (node.type) {
    case 'text':
      return state.doc.createTextNode(node.value)
    case 'html':
      return emitRawHtmlNode(state, node.value, node.range)
    case 'code':
      return emitInlineCode(state, node, insideLink)
    case 'inlineMath':
      return emitInlineMath(state, node)
    case 'emphasis':
      return emitInlineWrapper(state, 'em', node.children, node.range, insideLink)
    case 'strong':
      return emitInlineWrapper(state, 'strong', node.children, node.range, insideLink, 'strong')
    case 'delete':
      return emitInlineWrapper(state, 'del', node.children, node.range, insideLink)
    case 'break': {
      const br = state.doc.createElement('br')
      decorateSemanticElement(state, br, 'br', node.range)
      return br
    }
    case 'link':
      return emitLink(state, node, insideLink)
    case 'image':
      return emitImage(state, node, insideLink)
    case 'footnoteReference':
      return emitFootnoteReference(state, node)
    default: {
      const exhaustive: never = node
      return exhaustive
    }
  }
}

function emitInlineWrapper<TIsland>(
  state: EmitState<TIsland>,
  tag: 'em' | 'strong' | 'del',
  children: readonly MarkdownInlineNode[],
  range: SourceRange | null,
  insideLink: boolean,
  dataMarkdown?: string,
): HTMLElement {
  const el = state.doc.createElement(tag)
  decorateSemanticElement(state, el, tag, range, undefined, { dataMarkdown })
  if (state.mode === 'fast' && dataMarkdown) el.setAttribute('data-markdown', dataMarkdown)
  emitInlines(state, children, el, insideLink)
  return el
}

function emitInlineCode<TIsland>(
  state: EmitState<TIsland>,
  node: MarkdownInlineCodeNode,
  insideLink: boolean,
): HTMLElement {
  const displayValue = node.value.replace(/\r?\n|\r/g, ' ')
  const sourceLines = resolveLines(state, node.range, node.sourceLines)
  const composed =
    node.sourceMap !== null
      ? composeCodeLines(node.value, node.range, node.sourceMap, state.block.input)
      : null
  const sourceCodeLines = composed ? encodeCodeLines(composed) : undefined
  const className = MARKDOWN_CLASS_NAMES.code ?? ''

  if (state.mode === 'fast') {
    const renderer = state.hostOptions.slots?.inlineCode
    if (renderer) {
      const island = renderer({
        value: displayValue,
        className,
        insideLink,
        sourceLines,
        sourceCodeLines,
      })
      if (island !== null) return createInlineSlotHost(state, 'inlineCode', island)
    }
    const code = state.doc.createElement('code')
    code.className = className
    code.setAttribute('data-markdown', 'inline-code')
    applySourceLines(code, sourceLines)
    if (sourceCodeLines !== undefined) code.setAttribute('data-source-code-lines', sourceCodeLines)
    code.textContent = displayValue
    return code
  }

  const code = state.doc.createElement('code')
  code.textContent = displayValue
  tagTrusted(state, code, {
    sourceLines,
    sourceCodeLines,
    dataMarkdown: 'inline-code',
  })
  return code
}

function emitInlineMath<TIsland>(
  state: EmitState<TIsland>,
  node: Extract<MarkdownInlineNode, { type: 'inlineMath' }>,
): HTMLElement {
  const sourceLines = resolveLines(state, node.range, node.sourceLines)
  if (state.mode === 'fast') {
    if (state.extensions.katex !== null) {
      const span = state.doc.createElement('span')
      span.className = 'math math-inline'
      applySourceLines(span, sourceLines)
      renderMathInto(state.extensions.katex, node.value, span, false)
      return span
    }
    const code = state.doc.createElement('code')
    code.className = joinClasses('language-math math-inline', MARKDOWN_CLASS_NAMES.code)
    applySourceLines(code, sourceLines)
    code.textContent = node.value
    return code
  }
  const span = state.doc.createElement('span')
  tagTrusted(state, span, {
    sourceLines,
    math: { value: node.value, displayMode: false },
  })
  return span
}

function emitLink<TIsland>(
  state: EmitState<TIsland>,
  node: MarkdownLinkNode,
  insideLink: boolean,
): HTMLElement {
  const sourceLines = resolveLines(state, node.range, node.sourceLines)
  const rawValidatedHref = node.incomplete ? null : validateMarkdownUrl(node.url, 'href')
  const validatedHref = rawValidatedHref !== null ? encodeMarkdownUri(rawValidatedHref) : null
  const className = MARKDOWN_CLASS_NAMES.a ?? ''

  if (state.mode === 'fast') {
    const childFragment = state.doc.createDocumentFragment()
    emitInlines(state, node.children, childFragment, true)
    const childNodes = Array.from(childFragment.childNodes)
    const renderer = state.hostOptions.slots?.link
    if (renderer && !insideLink) {
      const island = renderer({
        href: validatedHref ?? undefined,
        title: node.title ?? undefined,
        id: undefined,
        ariaLabel: undefined,
        ariaDescribedBy: undefined,
        dataFootnoteRef: false,
        dataFootnoteBackref: false,
        incomplete: Boolean(node.incomplete),
        className,
        childNodes,
        sourceLines,
      })
      if (island !== null) return createInlineSlotHost(state, 'link', island, childNodes)
    }
    const anchor = state.doc.createElement('a')
    anchor.className = className
    if (validatedHref !== null) anchor.setAttribute('href', validatedHref)
    if (node.title) anchor.setAttribute('title', node.title)
    if (node.incomplete) anchor.setAttribute('data-incomplete', 'true')
    applySourceLines(anchor, sourceLines)
    anchor.append(...childNodes)
    return anchor
  }

  const anchor = state.doc.createElement('a')
  if (validatedHref !== null) anchor.setAttribute('href', validatedHref)
  if (node.title) anchor.setAttribute('title', node.title)
  tagTrusted(state, anchor, {
    sourceLines,
    incomplete: node.incomplete === true ? true : undefined,
  })
  emitInlines(state, node.children, anchor, true)
  return anchor
}

function emitImage<TIsland>(
  state: EmitState<TIsland>,
  node: Extract<MarkdownInlineNode, { type: 'image' }>,
  insideLink: boolean,
): HTMLElement {
  const sourceLines = resolveLines(state, node.range, node.sourceLines)
  const rawValidatedSrc = validateMarkdownUrl(node.url, 'src', {
    allowImageDataUri: state.hostOptions.allowImageDataUri,
  })
  const validatedSrc = rawValidatedSrc !== null ? encodeMarkdownUri(rawValidatedSrc) : null
  const className = MARKDOWN_CLASS_NAMES.img ?? ''

  if (state.mode === 'fast') {
    const renderer = state.hostOptions.slots?.image
    if (renderer) {
      const island = renderer({
        src: validatedSrc ?? undefined,
        alt: node.alt,
        title: node.title ?? undefined,
        width: undefined,
        height: undefined,
        className,
        insideLink,
        sourceLines,
      })
      if (island !== null) return createInlineSlotHost(state, 'image', island)
    }
    const img = state.doc.createElement('img')
    img.className = className
    img.setAttribute('alt', node.alt)
    if (validatedSrc !== null) img.setAttribute('src', validatedSrc)
    if (node.title) img.setAttribute('title', node.title)
    applySourceLines(img, sourceLines)
    return img
  }

  const img = state.doc.createElement('img')
  img.setAttribute('alt', node.alt)
  if (validatedSrc !== null) img.setAttribute('src', validatedSrc)
  if (node.title) img.setAttribute('title', node.title)
  tagTrusted(state, img, {
    sourceLines,
    markdownImageSrc: validatedSrc ?? undefined,
  })
  return img
}

function emitFootnoteReference<TIsland>(
  state: EmitState<TIsland>,
  node: Extract<MarkdownInlineNode, { type: 'footnoteReference' }>,
): Node {
  if (!state.footnotes.hasDefinition(node.identifier)) {
    return state.doc.createTextNode(`[^${node.identifier}]`)
  }
  const reg = state.footnotes.registerReference(node.identifier)
  const sourceLines = resolveLines(state, node.range, node.sourceLines)
  const sup = state.doc.createElement('sup')
  decorateSemanticElement(state, sup, 'sup', node.range, node.sourceLines)

  if (state.mode === 'fast') {
    const textNode = state.doc.createTextNode(String(reg.counter))
    const renderer = state.hostOptions.slots?.link
    const className = MARKDOWN_CLASS_NAMES.a ?? ''
    if (renderer) {
      const childNodes = [textNode]
      const island = renderer({
        href: reg.defHref,
        title: undefined,
        id: reg.refId,
        ariaLabel: undefined,
        ariaDescribedBy: reg.describedBy,
        dataFootnoteRef: true,
        dataFootnoteBackref: false,
        incomplete: false,
        className,
        childNodes,
        sourceLines,
      })
      if (island !== null) {
        sup.append(createInlineSlotHost(state, 'link', island, childNodes))
        return sup
      }
    }
    const anchor = state.doc.createElement('a')
    anchor.className = className
    anchor.setAttribute('href', reg.defHref)
    anchor.id = reg.refId
    anchor.setAttribute('data-footnote-ref', '')
    anchor.setAttribute('aria-describedby', reg.describedBy)
    applySourceLines(anchor, sourceLines)
    anchor.append(textNode)
    sup.append(anchor)
    return sup
  }

  const anchor = state.doc.createElement('a')
  anchor.setAttribute('href', reg.defHref)
  anchor.id = reg.refId
  anchor.setAttribute('aria-describedby', reg.describedBy)
  anchor.textContent = String(reg.counter)
  tagTrusted(state, anchor, {
    sourceLines,
    footnoteRef: { id: reg.refId, describedBy: reg.describedBy },
  })
  sup.append(anchor)
  return sup
}

function buildFootnotesSection<TIsland>(state: EmitState<TIsland>): HTMLElement | null {
  // Pass 1: expand every transitively reachable footnote definition body once
  // via monotonic cursor (O(N), cycle-safe) before snapshotting final backlinks.
  const renderedBodies = new Map<string, readonly Node[]>()
  for (
    let pending = state.footnotes.nextPendingDefinition();
    pending !== null;
    pending = state.footnotes.nextPendingDefinition()
  ) {
    renderedBodies.set(pending.key, collectBlockChildren(state, pending.definition.children, false))
  }

  // Pass 2: snapshot final footnote order and backref counts across all references.
  const items = state.footnotes.footerItems()
  if (items.length === 0) return null

  const section = state.doc.createElement('section')
  const heading = createFootnotesSectionHeader(state.doc)
  const ol = state.doc.createElement('ol')
  if (state.mode === 'fast') {
    section.setAttribute('data-footnotes', '')
    section.className = 'footnotes'
    ol.className = MARKDOWN_CLASS_NAMES.ol ?? ''
  } else {
    tagTrusted(state, section, { footnotesSection: true })
    tagTrusted(state, heading, { footnoteHeading: true })
    tagTrusted(state, ol, {})
  }

  const listItems: HTMLLIElement[] = []
  for (const item of items) {
    const li = state.doc.createElement('li')
    li.id = item.id
    decorateSemanticElement(state, li, 'li', item.definition.range, item.definition.sourceLines)
    const content = renderedBodies.get(item.key) ?? []
    appendWrapped(state.doc, li, content, true)
    const backrefNodes = item.backrefs.map((spec) => emitFootnoteBackref(state, spec))
    appendBackrefsToListItem(state.doc, li, backrefNodes)
    listItems.push(li)
  }
  appendWrapped(state.doc, ol, listItems, true)
  section.append(heading, state.doc.createTextNode('\n'), ol, state.doc.createTextNode('\n'))
  return section
}

function emitFootnoteBackref<TIsland>(
  state: EmitState<TIsland>,
  spec: { readonly href: string; readonly ariaLabel: string; readonly rereferenceIndex: number },
): Node {
  if (state.mode === 'fast') {
    const renderer = state.hostOptions.slots?.link
    if (renderer) {
      const childNodes: ChildNode[] = [state.doc.createTextNode('↩')]
      if (spec.rereferenceIndex > 1) {
        const sup = state.doc.createElement('sup')
        sup.className = MARKDOWN_CLASS_NAMES.sup ?? ''
        sup.textContent = String(spec.rereferenceIndex)
        childNodes.push(sup)
      }
      const island = renderer({
        href: spec.href,
        title: undefined,
        id: undefined,
        ariaLabel: spec.ariaLabel,
        ariaDescribedBy: undefined,
        dataFootnoteRef: false,
        dataFootnoteBackref: true,
        incomplete: false,
        className: `${MARKDOWN_CLASS_NAMES.a} data-footnote-backref`,
        childNodes,
      })
      if (island !== null) return createInlineSlotHost(state, 'link', island, childNodes)
    }
    return createFootnoteBackrefAnchor(state.doc, spec)
  }

  const anchor = createFootnoteBackrefAnchor(state.doc, spec)
  tagTrusted(state, anchor, { footnoteBackref: { ariaLabel: spec.ariaLabel } })
  return anchor
}

function emitRawHtmlNode<TIsland>(
  state: EmitState<TIsland>,
  value: string,
  range: SourceRange | null,
): Node | null {
  if (state.mode !== 'mixed') return null
  if (range) {
    const lines = projectRangeLines(state.block.input, range)
    state.rawMinLine = Math.min(state.rawMinLine, lines.start)
    state.rawMaxLine = Math.max(state.rawMaxLine, lines.end)
  }
  const index = state.rawChunks.length
  state.rawChunks.push(value)
  return state.doc.createComment(`${state.rawTokenPrefix}${index}`)
}

function interleaveRawHtml(
  serialized: string,
  tokenPrefix: string,
  rawChunks: readonly string[],
): string {
  if (rawChunks.length === 0) return serialized
  const pattern = new RegExp(`<!--${tokenPrefix}(\\d+)-->`, 'g')
  return serialized.replace(
    pattern,
    (_match, rawIndex: string) => rawChunks[Number(rawIndex)] ?? '',
  )
}

function finalizeMixedFragment<TIsland>(
  state: EmitState<TIsland>,
  fragment: DocumentFragment,
): void {
  const blockLines = blockAuthoredLines(state.block)
  const singleLineRaw =
    state.rawMinLine <= state.rawMaxLine && state.rawMinLine === state.rawMaxLine
      ? state.rawMinLine
      : null
  for (const child of Array.from(fragment.childNodes)) {
    if (isElementNode(child)) {
      finalizeMixedElement(state, child, false, singleLineRaw, blockLines, true)
    }
  }
}

function finalizeMixedElement<TIsland>(
  state: EmitState<TIsland>,
  element: HTMLElement,
  insideLink: boolean,
  singleLineRaw: number | null,
  blockLines: SourceLines | undefined,
  isRootChild: boolean,
): void {
  const tag = element.tagName.toLowerCase()
  const actualInsideLink = insideLink || Boolean(element.parentElement?.closest('a'))
  const markerId = element.getAttribute(state.markerAttr)
  const meta = markerId !== null ? state.trusted.get(markerId) : undefined
  if (markerId !== null) element.removeAttribute(state.markerAttr)

  // Atomic trusted nodes (math, codeBlock, picture) replace themselves directly.
  if (meta?.math) {
    finalizeTrustedMath(state, element, meta)
    return
  }
  if (meta?.codeBlock) {
    finalizeTrustedCodeBlock(state, element, meta.codeBlock, meta.semanticCodeIndex)
    return
  }
  if (!meta && tag === 'picture') {
    finalizeRawPicture(state, element, actualInsideLink, singleLineRaw, blockLines)
    return
  }
  if (!meta && tag === 'pre') {
    if (tryFinalizeRawPreCode(state, element, singleLineRaw, blockLines)) return
  }

  const childInsideLink = actualInsideLink || tag === 'a'
  // Finalize descendants bottom-up so nested slots (like `<picture>` inside `<a>`) resolve first.
  for (const child of Array.from(element.childNodes)) {
    if (isElementNode(child)) {
      finalizeMixedElement(state, child, childInsideLink, singleLineRaw, blockLines, false)
    }
  }

  if (meta) {
    finalizeTrustedElement(state, element, tag, meta, actualInsideLink)
    return
  }
  finalizeRawElement(state, element, tag, actualInsideLink, singleLineRaw, blockLines, isRootChild)
}

function finalizeTrustedMath<TIsland>(
  state: EmitState<TIsland>,
  element: HTMLElement,
  meta: TrustedNodeMeta,
): void {
  const math = meta.math!
  if (state.extensions.katex !== null) {
    element.className = math.displayMode ? 'math math-display' : 'math math-inline'
    applySourceLines(element, meta.sourceLines)
    renderMathInto(state.extensions.katex, math.value, element, math.displayMode)
    return
  }
  if (math.displayMode && meta.codeBlock) {
    const slotted = tryCodeBlockSlot(state, meta.codeBlock, meta.semanticCodeIndex)
    element.replaceWith(slotted ?? createPlainCodeBlock(state.doc, meta.codeBlock, true))
    return
  }
  const code = state.doc.createElement('code')
  code.className = joinClasses('language-math math-inline', MARKDOWN_CLASS_NAMES.code)
  applySourceLines(code, meta.sourceLines)
  code.textContent = math.value
  element.replaceWith(code)
}

function finalizeTrustedCodeBlock<TIsland>(
  state: EmitState<TIsland>,
  element: HTMLElement,
  slotInput: MarkdownCodeBlockSlotInput,
  semanticCodeIndex?: number,
): void {
  const slotted = tryCodeBlockSlot(state, slotInput, semanticCodeIndex)
  element.replaceWith(slotted ?? createPlainCodeBlock(state.doc, slotInput, false))
}

function tryFinalizeRawPreCode<TIsland>(
  state: EmitState<TIsland>,
  pre: HTMLElement,
  singleLineRaw: number | null,
  blockLines: SourceLines | undefined,
): boolean {
  const code = Array.from(pre.children).find(
    (child): child is HTMLElement => child.tagName === 'CODE',
  )
  if (!code) return false
  const language = languageFromClass(code.className)
  const rawText = (code.textContent ?? '').replace(/\n$/u, '')
  const lines = singleLineRaw !== null ? { start: singleLineRaw, end: singleLineRaw } : blockLines
  const baseInput: MarkdownCodeBlockSlotInput = {
    code: rawText,
    incomplete: false,
    language,
    meta: undefined,
    sourceLines: lines,
  }
  const codeBlockRenderer = state.hostOptions.slots?.codeBlock
  const rebindBlockLines =
    singleLineRaw === null && lines !== undefined && codeBlockRenderer
      ? (nextLines: SourceLines) => codeBlockRenderer({ ...baseInput, sourceLines: nextLines })
      : undefined
  const slotted = tryCodeBlockSlot(state, baseInput, undefined, rebindBlockLines)
  if (!slotted) return false
  pre.replaceWith(slotted)
  return true
}

function finalizeTrustedElement<TIsland>(
  state: EmitState<TIsland>,
  element: HTMLElement,
  tag: string,
  meta: TrustedNodeMeta,
  insideLink: boolean,
): void {
  applySourceLines(element, meta.sourceLines)
  if (meta.dataMarkdown) element.setAttribute('data-markdown', meta.dataMarkdown)
  if (meta.footnotesSection) {
    element.setAttribute('data-footnotes', '')
    element.className = 'footnotes'
    return
  }
  if (meta.footnoteHeading) {
    element.className = 'sr-only'
    return
  }
  if (meta.containsTaskList) {
    element.className = joinClasses('contains-task-list', MARKDOWN_CLASS_NAMES[tag])
    return
  }
  if (meta.taskChecked !== undefined && tag === 'li') {
    element.className = joinClasses('task-list-item', MARKDOWN_CLASS_NAMES.li)
    prependTrustedTaskCheckbox(state.doc, element, meta.taskChecked, Boolean(meta.taskLoose))
    return
  }
  if (tag === 'table') {
    element.className = MARKDOWN_CLASS_NAMES.table ?? ''
    wrapTableInPlace(state.doc, element)
    return
  }
  if (tag === 'code') {
    finalizeTrustedInlineCode(state, element, meta, insideLink)
    return
  }
  if (tag === 'img') {
    finalizeTrustedImage(state, element, meta, insideLink)
    return
  }
  if (tag === 'a') {
    finalizeTrustedAnchor(state, element, meta, insideLink)
    return
  }
  const className = MARKDOWN_CLASS_NAMES[tag]
  if (className) element.className = className
  if (tag === 'th') applyHeaderAlignClass(element, element.getAttribute('align'))
}

function prependTrustedTaskCheckbox(
  doc: Document,
  li: HTMLElement,
  checked: boolean,
  loose: boolean,
): void {
  const target = loose ? (li.querySelector(':scope > p') ?? li) : li
  if (target.childNodes.length > 0) target.prepend(doc.createTextNode(' '))
  target.prepend(createTaskCheckbox(doc, checked))
}

function finalizeTrustedInlineCode<TIsland>(
  state: EmitState<TIsland>,
  code: HTMLElement,
  meta: TrustedNodeMeta,
  insideLink: boolean,
): void {
  const className = MARKDOWN_CLASS_NAMES.code ?? ''
  if (meta.sourceCodeLines !== undefined) {
    code.setAttribute('data-source-code-lines', meta.sourceCodeLines)
  }
  const renderer = state.hostOptions.slots?.inlineCode
  if (renderer) {
    const island = renderer({
      value: code.textContent ?? '',
      className,
      insideLink,
      sourceLines: meta.sourceLines,
      sourceCodeLines: meta.sourceCodeLines,
    })
    if (island !== null) {
      code.replaceWith(createInlineSlotHost(state, 'inlineCode', island))
      return
    }
  }
  code.className = className
}

function finalizeTrustedImage<TIsland>(
  state: EmitState<TIsland>,
  img: HTMLElement,
  meta: TrustedNodeMeta,
  insideLink: boolean,
): void {
  const src = meta.markdownImageSrc ?? img.getAttribute('src') ?? undefined
  const alt = img.getAttribute('alt') ?? ''
  const title = img.getAttribute('title') ?? undefined
  const className = MARKDOWN_CLASS_NAMES.img ?? ''
  const renderer = state.hostOptions.slots?.image
  if (renderer) {
    const island = renderer({
      src,
      alt,
      title,
      width: img.getAttribute('width') ?? undefined,
      height: img.getAttribute('height') ?? undefined,
      className,
      insideLink,
      sourceLines: meta.sourceLines,
    })
    if (island !== null) {
      img.replaceWith(createInlineSlotHost(state, 'image', island))
      return
    }
  }
  if (src !== undefined) img.setAttribute('src', src)
  img.className = className
}

function finalizeTrustedAnchor<TIsland>(
  state: EmitState<TIsland>,
  anchor: HTMLElement,
  meta: TrustedNodeMeta,
  insideLink: boolean,
): void {
  const isBackref = Boolean(meta.footnoteBackref)
  const isRef = Boolean(meta.footnoteRef)
  const className = isBackref
    ? `${MARKDOWN_CLASS_NAMES.a} data-footnote-backref`
    : (MARKDOWN_CLASS_NAMES.a ?? '')
  const href = meta.incomplete ? undefined : (anchor.getAttribute('href') ?? undefined)
  const id = meta.footnoteRef?.id ?? anchor.getAttribute('id') ?? undefined
  const ariaLabel =
    meta.footnoteBackref?.ariaLabel ?? anchor.getAttribute('aria-label') ?? undefined
  const ariaDescribedBy =
    meta.footnoteRef?.describedBy ?? anchor.getAttribute('aria-describedby') ?? undefined

  const renderer = state.hostOptions.slots?.link
  if (renderer && !insideLink) {
    const childNodes = Array.from(anchor.childNodes)
    const island = renderer({
      href,
      title: anchor.getAttribute('title') ?? undefined,
      id,
      name: anchor.getAttribute('name') ?? undefined,
      ariaLabel,
      ariaLabelledBy: anchor.getAttribute('aria-labelledby') ?? undefined,
      ariaDescribedBy,
      dir: anchor.getAttribute('dir') ?? undefined,
      lang: anchor.getAttribute('lang') ?? undefined,
      hrefLang: anchor.getAttribute('hreflang') ?? undefined,
      dataFootnoteRef: isRef,
      dataFootnoteBackref: isBackref,
      incomplete: Boolean(meta.incomplete),
      className,
      childNodes,
      sourceLines: meta.sourceLines,
    })
    if (island !== null) {
      anchor.replaceWith(createInlineSlotHost(state, 'link', island, childNodes))
      return
    }
  }

  anchor.className = className
  if (meta.incomplete) {
    anchor.removeAttribute('href')
    anchor.setAttribute('data-incomplete', 'true')
  }
  if (isRef) {
    anchor.setAttribute('data-footnote-ref', '')
    if (id) anchor.id = id
    if (ariaDescribedBy) anchor.setAttribute('aria-describedby', ariaDescribedBy)
  }
  if (isBackref) {
    anchor.setAttribute('data-footnote-backref', '')
    if (ariaLabel) anchor.setAttribute('aria-label', ariaLabel)
  }
}

function finalizeRawPicture<TIsland>(
  state: EmitState<TIsland>,
  picture: HTMLElement,
  insideLink: boolean,
  singleLineRaw: number | null,
  blockLines: SourceLines | undefined,
): void {
  const sourceLines =
    singleLineRaw !== null ? { start: singleLineRaw, end: singleLineRaw } : blockLines
  const renderer = state.hostOptions.slots?.picture
  if (renderer) {
    const sources: MarkdownPictureSourceMeta[] = []
    for (const child of Array.from(picture.children)) {
      if (child.tagName !== 'SOURCE') continue
      const srcset = child.getAttribute('srcset')
      if (!srcset) continue
      sources.push({ srcset, media: child.getAttribute('media') ?? undefined })
    }
    const imgEl = picture.querySelector('img')
    const img: MarkdownPictureImageMeta | null = imgEl
      ? {
          src: imgEl.getAttribute('src') ?? undefined,
          alt: imgEl.getAttribute('alt') ?? '',
          title: imgEl.getAttribute('title') ?? undefined,
          width: imgEl.getAttribute('width') ?? undefined,
          height: imgEl.getAttribute('height') ?? undefined,
        }
      : null
    const baseInput: MarkdownPictureSlotInput = { sources, img, insideLink, sourceLines }
    const island = renderer(baseInput)
    if (island !== null) {
      const rebindBlockLines =
        singleLineRaw === null && sourceLines !== undefined
          ? (nextLines: SourceLines) => renderer({ ...baseInput, sourceLines: nextLines })
          : undefined
      picture.replaceWith(
        createInlineSlotHost(state, 'picture', island, undefined, rebindBlockLines),
      )
      return
    }
  }
  for (const child of Array.from(picture.childNodes)) {
    if (isElementNode(child)) {
      finalizeMixedElement(state, child, insideLink, singleLineRaw, blockLines, false)
    }
  }
}

function finalizeRawElement<TIsland>(
  state: EmitState<TIsland>,
  element: HTMLElement,
  tag: string,
  insideLink: boolean,
  singleLineRaw: number | null,
  blockLines: SourceLines | undefined,
  isRootChild: boolean,
): void {
  const rawLines = rawElementLines(singleLineRaw, blockLines, isRootChild, tag)
  applySourceLines(element, rawLines)
  const usesBlockRange = singleLineRaw === null && rawLines !== undefined

  if (tag === 'table') {
    if (usesBlockRange) state.blockRangeRawElements.push(element)
    element.className = MARKDOWN_CLASS_NAMES.table ?? ''
    wrapTableInPlace(state.doc, element)
    return
  }
  if (tag === 'code') {
    if (usesBlockRange) state.blockRangeRawElements.push(element)
    finalizeRawCode(element, singleLineRaw)
    return
  }
  if (tag === 'img') {
    finalizeRawImage(state, element, insideLink, rawLines, usesBlockRange)
    return
  }
  if (tag === 'a') {
    finalizeRawAnchor(state, element, insideLink, rawLines, usesBlockRange)
    return
  }
  if (usesBlockRange) state.blockRangeRawElements.push(element)
  const className = MARKDOWN_CLASS_NAMES[tag]
  if (className) element.className = className
  if (tag === 'th') applyHeaderAlignClass(element, element.getAttribute('align'))
}

function finalizeRawCode(code: HTMLElement, singleLineRaw: number | null): void {
  // Withhold plan-quote authority when raw HTML spans multiple lines.
  if (singleLineRaw === null) code.setAttribute('data-source-code-lines', '')
  if (code.parentElement?.tagName === 'PRE') return
  code.className = joinClasses(code.className, MARKDOWN_CLASS_NAMES.code)
}

function finalizeRawImage<TIsland>(
  state: EmitState<TIsland>,
  img: HTMLElement,
  insideLink: boolean,
  sourceLines: SourceLines | undefined,
  usesBlockRange: boolean,
): void {
  const className = MARKDOWN_CLASS_NAMES.img ?? ''
  const renderer = state.hostOptions.slots?.image
  if (renderer) {
    const baseInput: MarkdownImageSlotInput = {
      src: img.getAttribute('src') ?? undefined,
      alt: img.getAttribute('alt') ?? '',
      title: img.getAttribute('title') ?? undefined,
      width: img.getAttribute('width') ?? undefined,
      height: img.getAttribute('height') ?? undefined,
      className,
      insideLink,
      sourceLines,
    }
    const island = renderer(baseInput)
    if (island !== null) {
      const rebindBlockLines = usesBlockRange
        ? (nextLines: SourceLines) => renderer({ ...baseInput, sourceLines: nextLines })
        : undefined
      img.replaceWith(createInlineSlotHost(state, 'image', island, undefined, rebindBlockLines))
      return
    }
  }
  if (usesBlockRange) state.blockRangeRawElements.push(img)
  img.className = className
}

function finalizeRawAnchor<TIsland>(
  state: EmitState<TIsland>,
  anchor: HTMLElement,
  insideLink: boolean,
  sourceLines: SourceLines | undefined,
  usesBlockRange: boolean,
): void {
  const rawHref = anchor.getAttribute('href')
  const href = rawHref !== null ? prefixFragmentHref(rawHref) : undefined
  if (href !== undefined) anchor.setAttribute('href', href)
  const className = MARKDOWN_CLASS_NAMES.a ?? ''
  const renderer = state.hostOptions.slots?.link
  if (renderer && !insideLink) {
    const childNodes = Array.from(anchor.childNodes)
    const baseInput: MarkdownLinkSlotInput = {
      href,
      title: anchor.getAttribute('title') ?? undefined,
      id: anchor.getAttribute('id') ?? undefined,
      name: anchor.getAttribute('name') ?? undefined,
      ariaLabel: anchor.getAttribute('aria-label') ?? undefined,
      ariaLabelledBy: anchor.getAttribute('aria-labelledby') ?? undefined,
      ariaDescribedBy: anchor.getAttribute('aria-describedby') ?? undefined,
      dir: anchor.getAttribute('dir') ?? undefined,
      lang: anchor.getAttribute('lang') ?? undefined,
      hrefLang: anchor.getAttribute('hreflang') ?? undefined,
      dataFootnoteRef: false,
      dataFootnoteBackref: false,
      incomplete: false,
      className,
      childNodes,
      sourceLines,
    }
    const island = renderer(baseInput)
    if (island !== null) {
      const rebindBlockLines = usesBlockRange
        ? (nextLines: SourceLines) => renderer({ ...baseInput, sourceLines: nextLines })
        : undefined
      anchor.replaceWith(createInlineSlotHost(state, 'link', island, childNodes, rebindBlockLines))
      return
    }
  }
  if (usesBlockRange) state.blockRangeRawElements.push(anchor)
  anchor.className = className
}

function wrapTableInPlace(doc: Document, table: HTMLElement): void {
  const parent = table.parentNode
  if (!parent) return
  const wrapper = doc.createElement('div')
  wrapper.className = MARKDOWN_TABLE_WRAPPER_CLASS_NAME
  parent.insertBefore(wrapper, table)
  wrapper.append(table)
}

function createInlineSlotHost<TIsland>(
  state: EmitState<TIsland>,
  kind: Exclude<MarkdownSlotKind, 'codeBlock'>,
  island: TIsland,
  childNodes?: readonly ChildNode[],
  rebindBlockLines?: (sourceLines: SourceLines) => TIsland | null,
): HTMLSpanElement {
  const host = state.doc.createElement('span')
  host.className = 'contents'
  host.setAttribute('data-md-slot', kind)
  const key = `${state.block.key}:${kind}:${state.inlineSlotIndex}`
  state.inlineSlotIndex += 1
  state.slots.push({ key, kind, host, childNodes, island, rebindBlockLines })
  return host
}

function collectBlockChildren<TIsland>(
  state: EmitState<TIsland>,
  nodes: readonly MarkdownBlockNode[],
  insideLink: boolean,
): Node[] {
  const results: Node[] = []
  for (const child of nodes) {
    const emitted = emitBlockNode(state, child, insideLink)
    if (emitted) results.push(emitted)
  }
  return results
}

function appendWrapped(
  doc: Document,
  parent: ParentNode,
  children: readonly Node[],
  loose: boolean,
): void {
  if (loose) parent.append(doc.createTextNode('\n'))
  for (let index = 0; index < children.length; index += 1) {
    if (index > 0) parent.append(doc.createTextNode('\n'))
    parent.append(children[index]!)
  }
  if (loose && children.length > 0) parent.append(doc.createTextNode('\n'))
}

function decorateSemanticElement<TIsland>(
  state: EmitState<TIsland>,
  el: HTMLElement,
  tag: string,
  range: SourceRange | null,
  explicitLines?: SourceLines,
  extra?: Partial<TrustedNodeMeta>,
): void {
  const sourceLines = resolveLines(state, range, explicitLines)
  if (state.mode === 'fast') {
    const className = MARKDOWN_CLASS_NAMES[tag]
    if (className) el.className = className
    applySourceLines(el, sourceLines)
    return
  }
  tagTrusted(state, el, { ...extra, sourceLines })
}

function tagTrusted<TIsland>(
  state: EmitState<TIsland>,
  el: HTMLElement,
  meta: TrustedNodeMeta,
): void {
  const id = String(state.nextTrustedId)
  state.nextTrustedId += 1
  state.trusted.set(id, meta)
  el.setAttribute(state.markerAttr, id)
}

function resolveLines<TIsland>(
  state: EmitState<TIsland>,
  range: SourceRange | null,
  explicit?: SourceLines,
): SourceLines | undefined {
  if (explicit) return explicit
  if (!range) return undefined
  return projectRangeLines(state.block.input, range)
}

function applySourceLines(el: HTMLElement, lines: SourceLines | undefined): void {
  if (!lines) return
  el.setAttribute('data-source-line', String(lines.start))
  el.setAttribute('data-source-end-line', String(lines.end))
}

export function blockAuthoredLines(block: MarkdownBlock): SourceLines | undefined {
  if (block.source.length === 0) return undefined
  return projectRangeLines(block.input, {
    start: block.start,
    end: block.start + block.input.text.length,
  })
}

export function firstLanguageToken(language: string | null): string {
  if (!language) return ''
  return language.split(/\s+/u)[0] ?? ''
}

function languageFromClass(className: string): string {
  const match = /(?:^|\s)language-(\S+)/u.exec(className)
  return match?.[1] ?? ''
}

function joinClasses(...parts: readonly (string | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function rawElementLines(
  singleLineRaw: number | null,
  blockLines: SourceLines | undefined,
  isRootChild: boolean,
  tag: string,
): SourceLines | undefined {
  if (singleLineRaw !== null) return { start: singleLineRaw, end: singleLineRaw }
  if (isRootChild || RAW_BLOCK_TAGS.has(tag)) return blockLines
  return undefined
}

export function findLastCodeBlock(
  nodes: readonly MarkdownBlockNode[],
): MarkdownCodeBlockNode | null {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]
    if (!node) continue
    if (node.type === 'code') return node
    const nested = findNestedCodeBlock(node)
    if (nested) return nested
  }
  return null
}

function findNestedCodeBlock(node: MarkdownBlockNode): MarkdownCodeBlockNode | null {
  if (node.type === 'quote' || node.type === 'footnoteDefinition') {
    return findLastCodeBlock(node.children)
  }
  if (node.type !== 'list') return null
  for (let index = node.items.length - 1; index >= 0; index -= 1) {
    const nested = findLastCodeBlock(node.items[index]!.children)
    if (nested) return nested
  }
  return null
}
