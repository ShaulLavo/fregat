import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'

import type {
  MarkdownHostOptions,
  MarkdownSlotEntry,
  MarkdownSlotRenderers,
} from '../dom/emit-nodes'
import { createMarkdownDomReconciler } from '../dom/reconcile'
import { useMarkdownBlocks } from '../hooks/use-markdown-blocks'
import { useMarkdownExtensions } from '../hooks/use-markdown-extensions'
import type { MarkdownCodeBlockProps } from '../providers/render-context'
import type { MarkdownBlock } from '../utils/blocks'
import type { MarkdownTransform } from '../utils/semantic-ir'

export type MarkdownSlots = MarkdownSlotRenderers<ReactNode>

export type MarkdownProps = {
  /** Allow `data:image/{png,jpeg,gif,webp};` URLs on non-raw Markdown images. */
  readonly allowImageDataUri?: boolean
  /** Show a caret after the last block while streaming. */
  readonly caret?: boolean
  readonly className?: string
  readonly codeBlock?: ComponentType<MarkdownCodeBlockProps>
  /** Marks `transforms` as pure stateless transforms safe for inline render updates. */
  readonly pureTransforms?: boolean
  /** Narrow React island renderers mounted via portals only where needed. */
  readonly slots?: MarkdownSlots
  /** Transforms appended after GFM, math and CJK. Keep the identity stable: a new list is a new parser. */
  readonly transforms?: readonly MarkdownTransform[]
  /** Heals unfinished syntax and marks the tail as still being written. */
  readonly streaming?: boolean
  readonly sourceLineOffset?: number
  readonly text: string
}

const ROOT_CLASS_NAME = 'space-y-4 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0'
const CARET_CLASS_NAME =
  "[&>*:last-child]:after:inline [&>*:last-child]:after:align-baseline [&>*:last-child]:after:content-['_▋']"

export function Markdown({
  allowImageDataUri = false,
  caret = false,
  className,
  codeBlock,
  pureTransforms = false,
  slots,
  streaming = false,
  text,
  transforms,
  sourceLineOffset = 0,
}: MarkdownProps) {
  const blocks = useMarkdownBlocks(text, { heal: streaming, pureTransforms, transforms })
  const extensions = useMarkdownExtensions(blocks)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [reconciler] = useState(() => createMarkdownDomReconciler<ReactNode>())
  const [portalSlots, setPortalSlots] = useState<readonly MarkdownSlotEntry<ReactNode>[]>([])

  // Manual memo: the DOM reconciler keys block reuse on hostOptions identity.
  const hostOptions: MarkdownHostOptions<ReactNode> = useMemo(
    () => buildHostOptions(slots, codeBlock, allowImageDataUri),
    [slots, codeBlock, allowImageDataUri],
  )
  const showCaret = caret && streaming && caretFits(blocks.at(-1))

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const result = reconciler.reconcile(container, blocks, extensions, hostOptions, showCaret)
    if (result.slotsChanged) setPortalSlots(result.slots)
  }, [reconciler, blocks, extensions, hostOptions, showCaret])

  useLayoutEffect(() => {
    return () => reconciler.dispose()
  }, [reconciler])

  return (
    <>
      <div
        ref={containerRef}
        data-source-line-offset={sourceLineOffset}
        className={joinClassNames(ROOT_CLASS_NAME, showCaret && CARET_CLASS_NAME, className)}
      />
      {portalSlots.map((slot) => createPortal(slot.island, slot.host, slot.key))}
    </>
  )
}

function buildHostOptions(
  slots: MarkdownSlots | undefined,
  CodeBlock: ComponentType<MarkdownCodeBlockProps> | undefined,
  allowImageDataUri: boolean,
): MarkdownHostOptions<ReactNode> {
  if (!CodeBlock || slots?.codeBlock) {
    return { slots, allowImageDataUri }
  }
  return {
    allowImageDataUri,
    slots: {
      ...slots,
      codeBlock: (input) => <CodeBlock {...input} />,
    },
  }
}

/** A caret inside an open fence or a table row would land inside the code or the cell. */
function caretFits(tail: MarkdownBlock | undefined) {
  if (!tail) return true
  if (tail.openFence) return false

  return tail.lastNodeType !== 'table'
}

function joinClassNames(...classNames: readonly (string | false | undefined)[]) {
  return classNames.filter(Boolean).join(' ')
}
