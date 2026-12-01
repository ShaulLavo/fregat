import type { MarkdownBlock } from '../utils/blocks'
import { projectRangeLines } from '../utils/positions'
import type {
  MarkdownBlockNode,
  MarkdownCodeBlockNode,
  MarkdownListNode,
  SourceRange,
} from '../utils/semantic-ir'
import {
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
  let existingCodeSlots = 0
  for (const slot of existing.slots) {
    if (slot.kind === 'codeBlock') existingCodeSlots += 1
  }
  if (existingCodeSlots === 0) return null

  const ctx: InPlaceMatchContext = {
    prevOpenFenceNode: existing.block.openFence ? findLastCodeBlock(existing.block.nodes) : null,
    nextOpenFenceNode: nextBlock.openFence ? findLastCodeBlock(nextBlock.nodes) : null,
    nextBlock,
    hasKatex,
    nextInputs: [],
  }
  if (!matchBlockNodes(existing.block.nodes, nextBlock.nodes, ctx)) return null
  if (ctx.nextInputs.length !== existingCodeSlots) return null

  const nextSlots: MarkdownSlotEntry<TIsland>[] = []
  let codeIndex = 0
  for (const slot of existing.slots) {
    if (slot.kind !== 'codeBlock') {
      nextSlots.push(slot)
      continue
    }
    const island = renderer(ctx.nextInputs[codeIndex]!)
    if (island === null) return null
    codeIndex += 1
    nextSlots.push({ ...slot, island })
  }

  syncContainerSourceLines(existing.nodes, nextBlock.nodes, nextBlock)
  return {
    block: nextBlock,
    nodes: existing.nodes,
    slots: nextSlots,
    renderedHtml: hasDomPurify,
    renderedMath: hasKatex,
    hostOptions,
  }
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
  domNodes: readonly ChildNode[],
  semanticNodes: readonly MarkdownBlockNode[],
  block: MarkdownBlock,
): void {
  const elements = domNodes.filter((node): node is HTMLElement => node.nodeType === 1)
  let elementIndex = 0
  for (const node of semanticNodes) {
    const expectedTag = containerTagForNode(node)
    if (!expectedTag) continue
    const expectedStart = node.range
      ? String(projectRangeLines(block.input, node.range).start)
      : null
    const matchedIndex = findContainerElementIndex(
      elements,
      elementIndex,
      expectedTag,
      expectedStart,
    )
    if (matchedIndex === -1) continue
    elementIndex = matchedIndex + 1
    syncElementSourceLines(elements[matchedIndex]!, node, block)
  }
}

function containerTagForNode(node: MarkdownBlockNode): string | null {
  if (node.type === 'quote') return 'BLOCKQUOTE'
  if (node.type === 'list') return node.ordered ? 'OL' : 'UL'
  return null
}

function findContainerElementIndex(
  elements: readonly HTMLElement[],
  fromIndex: number,
  expectedTag: string,
  expectedStart: string | null,
): number {
  for (let index = fromIndex; index < elements.length; index += 1) {
    const el = elements[index]!
    if (el.tagName !== expectedTag) continue
    if (expectedStart !== null && el.getAttribute('data-source-line') !== expectedStart) continue
    return index
  }
  return -1
}

function syncElementSourceLines(
  el: HTMLElement,
  node: MarkdownBlockNode,
  block: MarkdownBlock,
): void {
  if (node.type === 'quote') {
    updateSourceLineAttributes(el, node.range, block)
    syncContainerSourceLines(Array.from(el.childNodes), node.children, block)
    return
  }
  if (node.type !== 'list') return
  updateSourceLineAttributes(el, node.range, block)
  const items = Array.from(el.children).filter(
    (child): child is HTMLElement => child.nodeType === 1 && child.tagName === 'LI',
  )
  for (let index = 0; index < node.items.length; index += 1) {
    const li = items[index]
    const item = node.items[index]!
    if (!li) break
    updateSourceLineAttributes(li, item.range, block)
    syncContainerSourceLines(Array.from(li.childNodes), item.children, block)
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
