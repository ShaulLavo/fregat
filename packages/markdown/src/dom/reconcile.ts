import type { MarkdownBlock } from '../utils/blocks'
import { projectRangeLines } from '../utils/positions'
import type {
  MarkdownBlockNode,
  MarkdownCodeBlockNode,
  MarkdownListNode,
  SourceLines,
  SourceRange,
} from '../utils/semantic-ir'
import {
  blockAuthoredLines,
  emitBlock,
  findLastCodeBlock,
  firstLanguageToken,
  type MarkdownCodeBlockSlotInput,
  type MarkdownDomExtensions,
  type MarkdownHostOptions,
  type MarkdownSlotEntry,
} from './emit-nodes'

type BlockRecord<TIsland> = {
  readonly block: MarkdownBlock
  readonly nodes: readonly ChildNode[]
  readonly slots: readonly MarkdownSlotEntry<TIsland>[]
  readonly blockRangeRawElements: readonly HTMLElement[]
  readonly renderedHtml: boolean
  readonly renderedMath: boolean
  readonly hostOptions: MarkdownHostOptions<TIsland>
}

export type ReconcileResult<TIsland> = {
  readonly slots: readonly MarkdownSlotEntry<TIsland>[]
  readonly slotsChanged: boolean
}

export type MarkdownDomReconciler<TIsland> = {
  readonly reconcile: (
    container: HTMLElement,
    blocks: readonly MarkdownBlock[],
    extensions: MarkdownDomExtensions,
    hostOptions: MarkdownHostOptions<TIsland>,
    showEmptyCaret: boolean,
  ) => ReconcileResult<TIsland>
  readonly dispose: () => void
}

export function createMarkdownDomReconciler<TIsland>(): MarkdownDomReconciler<TIsland> {
  let records: BlockRecord<TIsland>[] = []
  let previousSlots: readonly MarkdownSlotEntry<TIsland>[] = []
  let emptyCaretNode: HTMLSpanElement | null = null
  let needsSlotSync = false

  function reconcile(
    container: HTMLElement,
    blocks: readonly MarkdownBlock[],
    extensions: MarkdownDomExtensions,
    hostOptions: MarkdownHostOptions<TIsland>,
    showEmptyCaret: boolean,
  ): ReconcileResult<TIsland> {
    if (
      blocks.length === 0 &&
      records.length === 0 &&
      !showEmptyCaret &&
      !emptyCaretNode &&
      !needsSlotSync
    ) {
      return { slots: previousSlots, slotsChanged: false }
    }
    const doc = container.ownerDocument
    const hasDomPurify = extensions.dompurify !== null
    const hasKatex = extensions.katex !== null
    let previousByKey: Map<number, BlockRecord<TIsland>> | null = null
    if (records.length > 0) {
      previousByKey = new Map()
      for (const record of records) previousByKey.set(record.block.key, record)
    }

    const nextRecords: BlockRecord<TIsland>[] = []
    const retainedKeys = previousByKey ? new Set<number>() : null

    for (const block of blocks) {
      const existing = previousByKey?.get(block.key)
      if (existing && isBlockReusable(existing, block, hasDomPurify, hasKatex, hostOptions)) {
        nextRecords.push(existing)
        retainedKeys?.add(block.key)
        continue
      }
      const inPlace =
        existing && tryInPlaceCodeBlockUpdate(existing, block, hasDomPurify, hasKatex, hostOptions)
      if (inPlace) {
        nextRecords.push(inPlace)
        retainedKeys?.add(block.key)
        continue
      }
      const emitted = emitBlock(doc, block, extensions, hostOptions)
      nextRecords.push({
        block,
        nodes: emitted.nodes,
        slots: emitted.slots,
        blockRangeRawElements: emitted.blockRangeRawElements,
        renderedHtml: hasDomPurify,
        renderedMath: hasKatex,
        hostOptions,
      })
    }

    // Detach only replaced or removed blocks before syncing ordered children.
    if (retainedKeys) detachReplacedBlocks(records, retainedKeys)

    syncContainerChildren(container, nextRecords, showEmptyCaret, doc)
    records = nextRecords

    const nextSlots = collectSlots(nextRecords)
    const slotsChanged = needsSlotSync || !sameSlotEntries(previousSlots, nextSlots)
    needsSlotSync = false
    if (slotsChanged) previousSlots = nextSlots
    return { slots: previousSlots, slotsChanged }
  }

  function syncContainerChildren(
    container: HTMLElement,
    nextRecords: readonly BlockRecord<TIsland>[],
    showEmptyCaret: boolean,
    doc: Document,
  ): void {
    const wantCaret = nextRecords.length === 0 && showEmptyCaret
    if (wantCaret) {
      emptyCaretNode ??= doc.createElement('span')
      if (container.firstChild !== emptyCaretNode || container.childNodes.length !== 1) {
        container.replaceChildren(emptyCaretNode)
      }
      return
    }
    if (emptyCaretNode) {
      emptyCaretNode.remove()
      emptyCaretNode = null
    }

    if (nextRecords.length === 1 && container.firstChild === null) {
      const nodes = nextRecords[0]!.nodes
      if (nodes.length === 1) {
        container.append(nodes[0]!)
        return
      }
    }

    const state = { cursor: container.firstChild, batch: null as DocumentFragment | null }
    for (const record of nextRecords) {
      syncRecordNodes(container, doc, record.nodes, state)
    }
    if (state.batch) container.insertBefore(state.batch, state.cursor)
    while (state.cursor) {
      const next = state.cursor.nextSibling
      state.cursor.remove()
      state.cursor = next
    }
  }

  function syncRecordNodes(
    container: HTMLElement,
    doc: Document,
    nodes: readonly ChildNode[],
    state: { cursor: ChildNode | null; batch: DocumentFragment | null },
  ): void {
    for (const node of nodes) {
      if (node !== state.cursor) {
        state.batch ??= doc.createDocumentFragment()
        state.batch.append(node)
        continue
      }
      if (state.batch) {
        container.insertBefore(state.batch, state.cursor)
        state.batch = null
      }
      state.cursor = state.cursor.nextSibling
    }
  }

  function dispose(): void {
    for (const record of records) {
      for (const node of record.nodes) node.remove()
    }
    emptyCaretNode?.remove()
    emptyCaretNode = null
    records = []
    previousSlots = []
    needsSlotSync = true
  }

  return { reconcile, dispose }
}

function isBlockReusable<TIsland>(
  record: BlockRecord<TIsland>,
  nextBlock: MarkdownBlock,
  hasDomPurify: boolean,
  hasKatex: boolean,
  hostOptions: MarkdownHostOptions<TIsland>,
): boolean {
  if (record.block !== nextBlock) return false
  if (record.hostOptions !== hostOptions) return false
  if (nextBlock.hasHtml && record.renderedHtml !== hasDomPurify) return false
  if (nextBlock.hasMath && record.renderedMath !== hasKatex) return false
  return true
}

function detachReplacedBlocks<TIsland>(
  records: readonly BlockRecord<TIsland>[],
  retainedKeys: ReadonlySet<number>,
): void {
  for (const record of records) {
    if (retainedKeys.has(record.block.key)) continue
    for (const node of record.nodes) node.remove()
  }
}

/**
 * Updates a streaming block's code-block slot(s) in place—whether top-level or
 * nested inside blockquotes/lists—without detaching portal hosts or wrappers so
 * component state, text selection, and active button focus survive every chunk.
 */
function tryInPlaceCodeBlockUpdate<TIsland>(
  existing: BlockRecord<TIsland>,
  nextBlock: MarkdownBlock,
  hasDomPurify: boolean,
  hasKatex: boolean,
  hostOptions: MarkdownHostOptions<TIsland>,
): BlockRecord<TIsland> | null {
  if (
    existing.block.hasHtml !== nextBlock.hasHtml ||
    existing.renderedHtml !== hasDomPurify ||
    existing.renderedMath !== hasKatex ||
    existing.hostOptions !== hostOptions
  ) {
    return null
  }
  const renderer = hostOptions.slots?.codeBlock
  if (!renderer) return null
  const prevBlockLines = existing.block.hasHtml ? blockAuthoredLines(existing.block) : undefined
  const nextBlockLines = nextBlock.hasHtml ? blockAuthoredLines(nextBlock) : undefined
  const blockLinesChanged =
    prevBlockLines?.start !== nextBlockLines?.start || prevBlockLines?.end !== nextBlockLines?.end

  const existingSemanticCodeSlots = countSemanticCodeSlots(existing.slots)
  if (existingSemanticCodeSlots === 0) return null

  const ctx: InPlaceMatchContext = {
    prevOpenFenceNode: existing.block.openFence ? findLastCodeBlock(existing.block.nodes) : null,
    nextOpenFenceNode: nextBlock.openFence ? findLastCodeBlock(nextBlock.nodes) : null,
    nextBlock,
    hasKatex,
    nextInputs: [],
  }
  if (!matchBlockNodes(existing.block.nodes, nextBlock.nodes, ctx)) return null
  if (ctx.nextInputs.length !== existingSemanticCodeSlots) return null

  const nextSlots = rebuildSlotsInPlace(
    existing.slots,
    ctx.nextInputs,
    renderer,
    blockLinesChanged ? nextBlockLines : undefined,
  )
  if (!nextSlots) return null

  if (blockLinesChanged && nextBlockLines) {
    for (const el of existing.blockRangeRawElements) {
      el.setAttribute('data-source-line', String(nextBlockLines.start))
      el.setAttribute('data-source-end-line', String(nextBlockLines.end))
    }
  }
  const excludedRawElements =
    existing.blockRangeRawElements.length > 0
      ? new Set(existing.blockRangeRawElements)
      : EMPTY_ELEMENT_SET
  syncContainerSourceLines(
    existing.nodes,
    existing.block.nodes,
    nextBlock.nodes,
    existing.block,
    nextBlock,
    excludedRawElements,
  )
  return {
    block: nextBlock,
    nodes: existing.nodes,
    slots: nextSlots,
    blockRangeRawElements: existing.blockRangeRawElements,
    renderedHtml: hasDomPurify,
    renderedMath: hasKatex,
    hostOptions,
  }
}

function countSemanticCodeSlots<TIsland>(slots: readonly MarkdownSlotEntry<TIsland>[]): number {
  let count = 0
  for (const slot of slots) {
    if (slot.kind === 'codeBlock' && slot.semanticCodeIndex !== undefined) count += 1
  }
  return count
}

function rebuildSlotsInPlace<TIsland>(
  existingSlots: readonly MarkdownSlotEntry<TIsland>[],
  nextInputs: readonly MarkdownCodeBlockSlotInput[],
  renderer: (input: MarkdownCodeBlockSlotInput) => TIsland | null,
  nextBlockLines: SourceLines | undefined,
): readonly MarkdownSlotEntry<TIsland>[] | null {
  const nextSlots: MarkdownSlotEntry<TIsland>[] = []
  const matchedIndices = new Set<number>()
  for (const slot of existingSlots) {
    if (slot.kind === 'codeBlock' && slot.semanticCodeIndex !== undefined) {
      const index = slot.semanticCodeIndex
      if (index < 0 || index >= nextInputs.length || matchedIndices.has(index)) return null
      const island = renderer(nextInputs[index]!)
      if (island === null) return null
      matchedIndices.add(index)
      nextSlots.push({ ...slot, island })
      continue
    }
    if (nextBlockLines && slot.rebindBlockLines) {
      const island = slot.rebindBlockLines(nextBlockLines)
      if (island === null) return null
      nextSlots.push({ ...slot, island })
      continue
    }
    nextSlots.push(slot)
  }
  return matchedIndices.size === nextInputs.length ? nextSlots : null
}

type InPlaceMatchContext = {
  readonly prevOpenFenceNode: MarkdownCodeBlockNode | null
  readonly nextOpenFenceNode: MarkdownCodeBlockNode | null
  readonly nextBlock: MarkdownBlock
  readonly hasKatex: boolean
  readonly nextInputs: MarkdownCodeBlockSlotInput[]
}

function matchBlockNodes(
  prevNodes: readonly MarkdownBlockNode[],
  nextNodes: readonly MarkdownBlockNode[],
  ctx: InPlaceMatchContext,
): boolean {
  if (prevNodes.length !== nextNodes.length) return false
  for (let index = 0; index < prevNodes.length; index += 1) {
    if (!matchBlockNode(prevNodes[index]!, nextNodes[index]!, ctx)) return false
  }
  return true
}

function matchBlockNode(
  prev: MarkdownBlockNode,
  next: MarkdownBlockNode,
  ctx: InPlaceMatchContext,
): boolean {
  if (prev.type !== next.type) return false
  if (prev.type === 'code' && next.type === 'code') {
    return matchCodeNode(prev, next, ctx)
  }
  if (prev.type === 'math' && next.type === 'math') {
    return matchMathNode(prev, next, ctx)
  }
  if (prev.type === 'quote' && next.type === 'quote') {
    return matchBlockNodes(prev.children, next.children, ctx)
  }
  if (prev.type === 'list' && next.type === 'list') {
    return matchListNode(prev, next, ctx)
  }
  return sameNonCodeNode(prev, next)
}

function matchCodeNode(
  prev: MarkdownCodeBlockNode,
  next: MarkdownCodeBlockNode,
  ctx: InPlaceMatchContext,
): boolean {
  const prevLang = firstLanguageToken(prev.language)
  const nextLang = firstLanguageToken(next.language)
  const prevOpen = ctx.prevOpenFenceNode === prev
  const nextOpen = ctx.nextOpenFenceNode === next
  const prevKatex = prevLang === 'math' && ctx.hasKatex && !prevOpen
  const nextKatex = nextLang === 'math' && ctx.hasKatex && !nextOpen
  if (prevKatex !== nextKatex) return false
  if (prevKatex) return sameNonCodeNode(prev, next)
  const sourceLines =
    next.sourceLines ??
    (next.range ? projectRangeLines(ctx.nextBlock.input, next.range) : undefined)
  ctx.nextInputs.push({
    code: next.value,
    incomplete: nextOpen,
    language: nextLang,
    meta: next.meta ?? undefined,
    sourceLines,
  })
  return true
}

function matchMathNode(
  prev: Extract<MarkdownBlockNode, { type: 'math' }>,
  next: Extract<MarkdownBlockNode, { type: 'math' }>,
  ctx: InPlaceMatchContext,
): boolean {
  if (ctx.hasKatex) return sameNonCodeNode(prev, next)
  const sourceLines =
    next.sourceLines ??
    (next.range ? projectRangeLines(ctx.nextBlock.input, next.range) : undefined)
  ctx.nextInputs.push({
    code: next.value,
    incomplete: false,
    language: 'math',
    meta: next.meta ?? undefined,
    sourceLines,
  })
  return true
}

function matchListNode(
  prev: MarkdownListNode,
  next: MarkdownListNode,
  ctx: InPlaceMatchContext,
): boolean {
  if (prev.ordered !== next.ordered || prev.start !== next.start || prev.spread !== next.spread) {
    return false
  }
  if (prev.items.length !== next.items.length) return false
  for (let index = 0; index < prev.items.length; index += 1) {
    const prevItem = prev.items[index]!
    const nextItem = next.items[index]!
    if (prevItem.checked !== nextItem.checked || prevItem.spread !== nextItem.spread) return false
    if (!matchBlockNodes(prevItem.children, nextItem.children, ctx)) return false
  }
  return true
}

function sameNonCodeNode(prev: unknown, next: unknown): boolean {
  if (prev === next) return true
  if (typeof prev !== typeof next || prev === null || next === null) return false
  if (typeof prev !== 'object') return false
  if (Array.isArray(prev)) {
    if (!Array.isArray(next) || prev.length !== next.length) return false
    return prev.every((item, index) => sameNonCodeNode(item, next[index]))
  }
  if (Array.isArray(next)) return false
  const left = prev as Record<string, unknown>
  const right = next as Record<string, unknown>
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length) return false
  return keys.every((key) => sameNonCodeNode(left[key], right[key]))
}

function syncContainerSourceLines(
  domNodes: ArrayLike<ChildNode>,
  prevNodes: readonly MarkdownBlockNode[],
  nextNodes: readonly MarkdownBlockNode[],
  prevBlock: MarkdownBlock,
  nextBlock: MarkdownBlock,
  excludedRawElements: ReadonlySet<HTMLElement>,
): void {
  const elements = collectContainerCandidates(domNodes, nextBlock.hasHtml)
  const used = new Set<HTMLElement>()
  let elementIndex = 0
  for (let index = 0; index < nextNodes.length; index += 1) {
    const prevNode = prevNodes[index]!
    const nextNode = nextNodes[index]!
    const expectedTag = containerTagForNode(nextNode)
    if (!expectedTag) continue
    const expectedPrevStart = prevNode.range
      ? String(projectRangeLines(prevBlock.input, prevNode.range).start)
      : null
    const matchedIndex = findMatchingContainerIndex(
      elements,
      elementIndex,
      expectedTag,
      expectedPrevStart,
      used,
      excludedRawElements,
      nextBlock.hasHtml,
    )
    if (matchedIndex === -1) continue
    const matched = elements[matchedIndex]!
    used.add(matched)
    if (matchedIndex >= elementIndex) {
      elementIndex = skipContainedElements(elements, matchedIndex + 1, matched)
    }
    syncElementSourceLines(matched, prevNode, nextNode, prevBlock, nextBlock, excludedRawElements)
  }
}

function collectContainerCandidates(
  domNodes: ArrayLike<ChildNode>,
  descendIntoWrappers: boolean,
): HTMLElement[] {
  const out: HTMLElement[] = []
  appendContainerCandidates(domNodes, descendIntoWrappers, out)
  return out
}

function appendContainerCandidates(
  domNodes: ArrayLike<ChildNode>,
  descendIntoWrappers: boolean,
  out: HTMLElement[],
): void {
  for (let index = 0; index < domNodes.length; index += 1) {
    const node = domNodes[index]!
    if (node.nodeType !== 1) continue
    const el = node as HTMLElement
    if (isContainerTag(el.tagName)) out.push(el)
    if (descendIntoWrappers && el.childNodes.length > 0) {
      appendContainerCandidates(el.childNodes, true, out)
    }
  }
}

function isContainerTag(tagName: string): boolean {
  return tagName === 'BLOCKQUOTE' || tagName === 'UL' || tagName === 'OL'
}

function skipContainedElements(
  elements: readonly HTMLElement[],
  fromIndex: number,
  ancestor: HTMLElement,
): number {
  let index = fromIndex
  while (index < elements.length && ancestor.contains(elements[index]!)) {
    index += 1
  }
  return index
}

function containerTagForNode(node: MarkdownBlockNode): string | null {
  if (node.type === 'quote') return 'BLOCKQUOTE'
  if (node.type === 'list') return node.ordered ? 'OL' : 'UL'
  return null
}

function findMatchingContainerIndex(
  elements: readonly HTMLElement[],
  fromIndex: number,
  expectedTag: string,
  expectedStart: string | null,
  used: ReadonlySet<HTMLElement>,
  excludedRawElements: ReadonlySet<HTMLElement>,
  allowWrapAround: boolean,
): number {
  const forward = findContainerElementIndex(
    elements,
    fromIndex,
    elements.length,
    expectedTag,
    expectedStart,
    used,
    excludedRawElements,
  )
  if (forward !== -1 || !allowWrapAround || fromIndex === 0) return forward
  return findContainerElementIndex(
    elements,
    0,
    fromIndex,
    expectedTag,
    expectedStart,
    used,
    excludedRawElements,
  )
}

function findContainerElementIndex(
  elements: readonly HTMLElement[],
  fromIndex: number,
  toIndex: number,
  expectedTag: string,
  expectedStart: string | null,
  used: ReadonlySet<HTMLElement>,
  excludedRawElements: ReadonlySet<HTMLElement>,
): number {
  for (let index = fromIndex; index < toIndex; index += 1) {
    const el = elements[index]!
    if (el.tagName !== expectedTag) continue
    if (excludedRawElements.has(el)) continue
    if (expectedStart !== null && el.getAttribute('data-source-line') !== expectedStart) continue
    if (isUsedOrDescendant(el, used)) continue
    return index
  }
  return -1
}

function isUsedOrDescendant(el: HTMLElement, used: ReadonlySet<HTMLElement>): boolean {
  if (used.size === 0) return false
  let current: HTMLElement | null = el
  while (current !== null) {
    if (used.has(current)) return true
    current = current.parentElement
  }
  return false
}

function syncElementSourceLines(
  el: HTMLElement,
  prevNode: MarkdownBlockNode,
  nextNode: MarkdownBlockNode,
  prevBlock: MarkdownBlock,
  nextBlock: MarkdownBlock,
  excludedRawElements: ReadonlySet<HTMLElement>,
): void {
  if (prevNode.type === 'quote' && nextNode.type === 'quote') {
    updateSourceLineAttributes(el, nextNode.range, nextBlock)
    syncContainerSourceLines(
      el.childNodes,
      prevNode.children,
      nextNode.children,
      prevBlock,
      nextBlock,
      excludedRawElements,
    )
    return
  }
  if (prevNode.type !== 'list' || nextNode.type !== 'list') return
  updateSourceLineAttributes(el, nextNode.range, nextBlock)
  const items = Array.from(el.children).filter(
    (child): child is HTMLElement => child.nodeType === 1 && child.tagName === 'LI',
  )
  for (let index = 0; index < nextNode.items.length; index += 1) {
    const li = items[index]
    const prevItem = prevNode.items[index]!
    const nextItem = nextNode.items[index]!
    if (!li) break
    updateSourceLineAttributes(li, nextItem.range, nextBlock)
    syncContainerSourceLines(
      li.childNodes,
      prevItem.children,
      nextItem.children,
      prevBlock,
      nextBlock,
      excludedRawElements,
    )
  }
}

function updateSourceLineAttributes(
  el: HTMLElement,
  range: SourceRange | null,
  block: MarkdownBlock,
): void {
  if (!range) return
  const lines = projectRangeLines(block.input, range)
  el.setAttribute('data-source-line', String(lines.start))
  el.setAttribute('data-source-end-line', String(lines.end))
}

function collectSlots<TIsland>(
  records: readonly BlockRecord<TIsland>[],
): readonly MarkdownSlotEntry<TIsland>[] {
  let count = 0
  for (const record of records) count += record.slots.length
  if (count === 0) return EMPTY_SLOTS
  const all: MarkdownSlotEntry<TIsland>[] = []
  for (const record of records) {
    for (const slot of record.slots) all.push(slot)
  }
  return all
}

function sameSlotEntries<TIsland>(
  left: readonly MarkdownSlotEntry<TIsland>[],
  right: readonly MarkdownSlotEntry<TIsland>[],
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (a.key !== b.key || a.host !== b.host || a.island !== b.island) return false
  }
  return true
}

const EMPTY_SLOTS: readonly never[] = []
const EMPTY_ELEMENT_SET: ReadonlySet<HTMLElement> = new Set()
