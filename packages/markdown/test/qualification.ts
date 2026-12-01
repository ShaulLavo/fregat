import type { MarkdownDomExtensions } from '../src/dom/emit-nodes'
import type { MarkdownBlock } from '../src/utils/blocks'
import type { MarkdownTransform } from '../src/utils/semantic-ir'
import { createMarkdownSession } from '../src/utils/session'
import type { Expectation } from './fixtures/cases'

type ElementObservation = {
  readonly tag: string
  readonly text: string
  readonly attributes: Readonly<Record<string, string>>
  readonly parents?: readonly string[]
}

export type Observation = {
  readonly text: string
  readonly elements: readonly ElementObservation[]
}

export type ReplayOptions = {
  readonly transforms?: readonly MarkdownTransform[]
}

export const RAW_HTML_CASE_IDS = new Set([
  'html-details',
  'html-inline',
  'html-fragment',
  'html-name',
  'html-event-handler',
  'html-script',
  'html-iframe',
  'unsafe-html-link',
  'raw-forged-incomplete',
])

export async function readyDomExtensions(): Promise<MarkdownDomExtensions> {
  const [dompurify, katex] = await Promise.all([
    import('dompurify').then((module) => module.default),
    import('katex').then((module) => module.default),
  ])
  return { dompurify, katex }
}

export async function readyKatexExtension(): Promise<MarkdownDomExtensions> {
  const katex = await import('katex').then((module) => module.default)
  return { dompurify: null, katex }
}

export function createMarkdownReplay(options: ReplayOptions = {}) {
  const session = createMarkdownSession({ transforms: options.transforms })
  return {
    update(text: string, live: boolean): readonly MarkdownBlock[] {
      return session.update(text, { heal: live })
    },
    dispose(): void {
      session.dispose()
    },
  }
}

export function renderMarkdownBlocks(
  text: string,
  live: boolean,
  options: ReplayOptions = {},
): readonly MarkdownBlock[] {
  const replay = createMarkdownReplay(options)
  try {
    return replay.update(text, live)
  } finally {
    replay.dispose()
  }
}

export function observeDomElement(root: Element): Observation {
  const elements: ElementObservation[] = []
  visitDom(root, [], elements)
  return { text: domNodeText(root), elements }
}

function visitDom(node: Node, parents: readonly string[], elements: ElementObservation[]): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType !== 1) continue
    const el = child as Element
    const tag = el.tagName.toLowerCase()
    elements.push({
      tag,
      text: domNodeText(el),
      attributes: domAttributesOf(el),
      parents,
    })
    visitDom(el, parents.concat([tag]), elements)
  }
}

function domNodeText(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? ''
  if (node.nodeType === 1 && (node as Element).tagName.toLowerCase() === 'br') return '\n'
  let out = ''
  for (const child of Array.from(node.childNodes)) out += domNodeText(child)
  return out
}

function domAttributesOf(element: Element): Record<string, string> {
  const attributes: Record<string, string> = {}
  for (const attr of Array.from(element.attributes)) {
    attributes[attr.name.toLowerCase()] = attr.value
  }
  return attributes
}

/** Deterministic semantic projection of blocks (ignoring WeakMap/symbol tokens on TrackedText). */
export function semanticSnapshotOf(blocks: readonly MarkdownBlock[]) {
  return blocks.map((block) => ({
    key: block.key,
    start: block.start,
    end: block.end,
    endLine: block.endLine,
    source: block.source,
    settled: block.settled,
    hasHtml: block.hasHtml,
    hasMath: block.hasMath,
    openFence: block.openFence,
    lastNodeType: block.lastNodeType,
    preparedText: block.input.text,
    nodes: block.nodes,
  }))
}

export function checkExpectations(
  observation: Observation,
  expectations: readonly Expectation[],
): string[] {
  return expectations.flatMap((expectation) => checkElement(observation, expectation))
}

function checkElement(observation: Observation, expectation: Expectation): string[] {
  const elements = observation.elements.filter((element) => element.tag === expectation.tag)
  const findings: string[] = []
  if (elements.length !== expectation.count) {
    findings.push(
      `${expectation.tag}: expected ${expectation.count} elements, received ${elements.length}`,
    )
  }
  if (expectation.texts) compareTexts(elements, expectation.texts, findings, expectation.tag)
  if (expectation.attributes)
    compareAttributes(elements, expectation.attributes, findings, expectation.tag)
  return findings
}

function compareTexts(
  elements: readonly ElementObservation[],
  texts: readonly string[],
  findings: string[],
  tag: string,
) {
  for (const [index, expected] of texts.entries()) {
    const actual = elements[index]?.text
    if (actual === expected) continue
    findings.push(
      `${tag}[${index}] text: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
    )
  }
}

function compareAttributes(
  elements: readonly ElementObservation[],
  attributes: readonly Readonly<Record<string, string | null>>[],
  findings: string[],
  tag: string,
) {
  for (const [index, expected] of attributes.entries()) {
    compareElementAttributes(elements[index], expected, findings, `${tag}[${index}]`)
  }
}

function compareElementAttributes(
  element: ElementObservation | undefined,
  expected: Readonly<Record<string, string | null>>,
  findings: string[],
  label: string,
) {
  for (const [name, value] of Object.entries(expected)) {
    const actual = element?.attributes[name] ?? null
    if (actual === value) continue
    findings.push(
      `${label} ${name}: expected ${JSON.stringify(value)}, received ${JSON.stringify(actual)}`,
    )
  }
}
