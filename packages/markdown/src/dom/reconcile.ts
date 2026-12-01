import type { MarkdownBlock } from '../utils/blocks'
import { projectRangeLines } from '../utils/positions'
import {
  emitBlock,
  firstLanguageToken,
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
    if (retainedKeys) {
      for (const record of records) {
        if (retainedKeys.has(record.block.key)) continue
        for (const node of record.nodes) node.remove()
      }
    }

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

/**
 * Updates a streaming single-fence tail block in place without detaching its
 * portal host so component state and active button focus survive every chunk.
 */
function tryInPlaceCodeBlockUpdate<TIsland>(
  existing: BlockRecord<TIsland>,
  nextBlock: MarkdownBlock,
  hasDomPurify: boolean,
  hasKatex: boolean,
  hostOptions: MarkdownHostOptions<TIsland>,
): BlockRecord<TIsland> | null {
  if (nextBlock.hasHtml || existing.nodes.length !== 1 || existing.slots.length !== 1) return null
  const existingSlot = existing.slots[0]!
  if (existingSlot.kind !== 'codeBlock' || existingSlot.key !== `${nextBlock.key}:code:0`) {
    return null
  }
  if (existing.nodes[0] !== existingSlot.host) return null
  if (nextBlock.nodes.length !== 1) return null
  const single = nextBlock.nodes[0]
  if (single?.type !== 'code') return null
  const language = firstLanguageToken(single.language)
  if (language === 'math' && hasKatex && !nextBlock.openFence) return null
  const renderer = hostOptions.slots?.codeBlock
  if (!renderer) return null
  const sourceLines =
    single.sourceLines ??
    (single.range ? projectRangeLines(nextBlock.input, single.range) : undefined)
  const island = renderer({
    code: single.value,
    incomplete: nextBlock.openFence,
    language,
    meta: single.meta ?? undefined,
    sourceLines,
  })
  if (island === null) return null
  return {
    block: nextBlock,
    nodes: existing.nodes,
    slots: [{ ...existingSlot, island }],
    renderedHtml: hasDomPurify,
    renderedMath: hasKatex,
    hostOptions,
  }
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
