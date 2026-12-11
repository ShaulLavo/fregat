import { Window } from 'happy-dom'

import type {
  MarkdownBlockNode,
  MarkdownInlineNode,
  MarkdownListItemNode,
  MarkdownListNode,
  MarkdownTableNode,
} from '../../src/utils/semantic-ir'

type CanonicalNode = {
  readonly kind: string
  readonly value?: string
  readonly tag?: string
  readonly properties?: Readonly<Record<string, unknown>>
  readonly children?: readonly CanonicalNode[]
}

const parserWindow = new Window()
const parser = new parserWindow.DOMParser()
const TABLE_CONTAINERS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr'])

export function canonicalMarkdownOutput(blocks: readonly MarkdownBlockNode[]): CanonicalNode {
  const html = serializeBlocks(blocks)
  const normalized = html.length > 0 && !html.endsWith('\n') ? `${html}\n` : html
  return expectedOutput(normalized)
}

export function expectedOutput(html: string): CanonicalNode {
  const doc = parser.parseFromString(
    `<!doctype html><html><body>${html}</body></html>`,
    'text/html',
  )
  const children = Array.from(doc.body.childNodes).filter(
    (child) => child.nodeType !== 3 || !/^[\t\r\n ]+$/u.test(child.textContent ?? ''),
  )
  return { kind: 'root', children: canonicalChildren(children) }
}

function canonicalNode(node: {
  readonly nodeType: number
  readonly textContent: string | null
  readonly tagName?: string
  readonly attributes?: ArrayLike<{ readonly name: string; readonly value: string }>
  readonly childNodes: ArrayLike<unknown>
}): CanonicalNode {
  if (node.nodeType === 3) return { kind: 'text', value: node.textContent ?? '' }
  if (node.nodeType === 8) return { kind: 'comment', value: node.textContent ?? '' }
  if (node.nodeType === 10) return { kind: 'doctype' }

  const tag = (node.tagName ?? '').toLowerCase()
  const attrs = node.attributes ? Array.from(node.attributes) : []
  const properties = Object.fromEntries(
    attrs
      .map((attr) => {
        const lower = attr.name.toLowerCase()
        const key = lower === 'class' ? 'className' : lower
        return [key, normalizeAttr(lower, attr.value)] as const
      })
      .toSorted(([left], [right]) => (left < right ? -1 : Number(left > right))),
  )
  return {
    kind: 'element',
    tag,
    properties,
    children: canonicalChildren(
      Array.from(node.childNodes) as Parameters<typeof canonicalNode>[0][],
      tag,
    ),
  }
}

function normalizeAttr(name: string, value: string): unknown {
  if (name === 'class') return value.split(/\s+/u).filter(Boolean)
  if (name === 'disabled' || name === 'checked') return true
  return value
}

function canonicalChildren(
  children: readonly Parameters<typeof canonicalNode>[0][],
  parentTag?: string,
): readonly CanonicalNode[] {
  const result: CanonicalNode[] = []
  for (const child of children) {
    if (child.nodeType === 3 && (child.textContent ?? '').length === 0) continue
    if (
      parentTag &&
      TABLE_CONTAINERS.has(parentTag) &&
      child.nodeType === 3 &&
      /^[\t\r\n ]+$/u.test(child.textContent ?? '')
    ) {
      continue
    }
    const value = canonicalNode(child)
    const previous = result.at(-1)
    if (value.kind === 'text' && previous?.kind === 'text') {
      result[result.length - 1] = {
        kind: 'text',
        value: (previous.value ?? '') + (value.value ?? ''),
      }
      continue
    }
    result.push(value)
  }
  return result
}

function serializeBlocks(blocks: readonly MarkdownBlockNode[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    const rendered = serializeBlock(block)
    if (rendered !== null) parts.push(rendered)
  }
  return parts.join('\n')
}

function serializeBlock(node: MarkdownBlockNode): string | null {
  switch (node.type) {
    case 'paragraph':
      return `<p>${serializeInlines(node.children)}</p>`
    case 'heading':
      return `<h${node.depth}>${serializeInlines(node.children)}</h${node.depth}>`
    case 'quote': {
      const inner = serializeBlocks(node.children)
      return inner ? `<blockquote>\n${inner}\n</blockquote>` : '<blockquote>\n</blockquote>'
    }
    case 'list':
      return serializeList(node)
    case 'code': {
      const lang = node.language ? (node.language.split(/\s+/u)[0] ?? '') : ''
      const classAttr = lang ? ` class="language-${escapeAttr(lang)}"` : ''
      const body = node.value ? `${escapeHtml(node.value)}\n` : ''
      return `<pre><code${classAttr}>${body}</code></pre>`
    }
    case 'html':
      return node.value
    case 'math':
      return `<pre><code class="language-math math-display">${escapeHtml(node.value)}</code></pre>`
    case 'thematicBreak':
      return '<hr>'
    case 'table':
      return serializeTable(node)
    case 'definition':
    case 'footnoteDefinition':
      return null
    default: {
      const exhaustive: never = node
      return exhaustive
    }
  }
}

function serializeList(node: MarkdownListNode): string {
  const tag = node.ordered ? 'ol' : 'ul'
  const attrs: string[] = []
  if (node.ordered && typeof node.start === 'number' && node.start !== 1) {
    attrs.push(`start="${node.start}"`)
  }
  if (node.items.some((item) => typeof item.checked === 'boolean')) {
    attrs.push('class="contains-task-list"')
  }
  const loose = node.spread || node.items.some((item) => item.spread)
  const items = node.items.map((item) => serializeListItem(item, loose)).join('\n')
  const attrString = attrs.length > 0 ? ` ${attrs.join(' ')}` : ''
  return items ? `<${tag}${attrString}>\n${items}\n</${tag}>` : `<${tag}${attrString}>\n</${tag}>`
}

function serializeListItem(item: MarkdownListItemNode, loose: boolean): string {
  const isTask = typeof item.checked === 'boolean'
  const checkbox = isTask ? `<input type="checkbox" disabled${item.checked ? ' checked' : ''}>` : ''
  const classAttr = isTask ? ' class="task-list-item"' : ''
  const children: { isP: boolean; html: string }[] = []
  for (let index = 0; index < item.children.length; index += 1) {
    const child = item.children[index]!
    if (child.type === 'paragraph') {
      let inner = serializeInlines(child.children)
      if (isTask && index === 0) inner = inner ? `${checkbox} ${inner}` : checkbox
      children.push({ isP: true, html: loose ? `<p>${inner}</p>` : inner })
      continue
    }
    const rendered = serializeBlock(child)
    if (rendered !== null) children.push({ isP: false, html: rendered })
  }
  if (isTask && (children.length === 0 || !children[0]!.isP)) {
    children.unshift({ isP: true, html: loose ? `<p>${checkbox}</p>` : checkbox })
  }
  let body = ''
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]!
    if (loose || index !== 0 || !child.isP) body += '\n'
    body += child.html
  }
  const tail = children.at(-1)
  if (tail && (loose || !tail.isP)) body += '\n'
  return `<li${classAttr}>${body}</li>`
}

function serializeTable(node: MarkdownTableNode): string {
  const [headerRow, ...bodyRows] = node.rows
  const parts: string[] = []
  if (headerRow) {
    parts.push(`<thead>\n${serializeRow(headerRow, node.align, 'th')}\n</thead>`)
  }
  if (bodyRows.length > 0) {
    const body = bodyRows.map((row) => serializeRow(row, node.align, 'td')).join('\n')
    parts.push(`<tbody>\n${body}\n</tbody>`)
  }
  return `<table>\n${parts.join('\n')}\n</table>`
}

function serializeRow(
  row: MarkdownTableNode['rows'][number],
  align: MarkdownTableNode['align'],
  tag: 'th' | 'td',
): string {
  const cells = row.cells
    .map((cell, index) => {
      const col = align[index]
      const alignAttr = col ? ` align="${col}"` : ''
      return `<${tag}${alignAttr}>${serializeInlines(cell.children)}</${tag}>`
    })
    .join('\n')
  return `<tr>\n${cells}\n</tr>`
}

function serializeInlines(nodes: readonly MarkdownInlineNode[]): string {
  let out = ''
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]!
    const afterBreak = index > 0 && nodes[index - 1]?.type === 'break'
    let chunk = serializeInline(node)
    if (afterBreak) chunk = trimAfterBreak(node, chunk)
    out += chunk
  }
  return out
}

function trimAfterBreak(node: MarkdownInlineNode, rendered: string): string {
  if (node.type === 'text') return rendered.replace(/^[ \t]+/u, '')
  return rendered.replace(/^(<[^>]+>)[ \t]+/u, '$1')
}

function serializeInline(node: MarkdownInlineNode): string {
  switch (node.type) {
    case 'text':
      return escapeHtml(node.value)
    case 'html':
      return node.value
    case 'code':
      return `<code>${escapeHtml(node.value.replace(/\r?\n|\r/g, ' '))}</code>`
    case 'inlineMath':
      return `<code class="language-math math-inline">${escapeHtml(node.value)}</code>`
    case 'emphasis':
      return `<em>${serializeInlines(node.children)}</em>`
    case 'strong':
      return `<strong>${serializeInlines(node.children)}</strong>`
    case 'delete':
      return `<del>${serializeInlines(node.children)}</del>`
    case 'break':
      return '<br>\n'
    case 'link': {
      const titleAttr = node.title ? ` title="${escapeAttr(node.title)}"` : ''
      return `<a href="${escapeAttr(encodeLinkUri(node.url))}"${titleAttr}>${serializeInlines(node.children)}</a>`
    }
    case 'image': {
      const titleAttr = node.title ? ` title="${escapeAttr(node.title)}"` : ''
      return `<img src="${escapeAttr(encodeLinkUri(node.url))}" alt="${escapeAttr(node.alt)}"${titleAttr}>`
    }
    case 'footnoteReference':
      return `<sup><a href="#fn-${escapeAttr(node.identifier)}">${escapeHtml(node.identifier)}</a></sup>`
    default: {
      const exhaustive: never = node
      return exhaustive
    }
  }
}

function encodeLinkUri(uri: string): string {
  let out = ''
  for (let index = 0; index < uri.length; index += 1) {
    const char = uri[index]!
    if (char === '%' && /^[0-9a-f]{2}/iu.test(uri.slice(index + 1, index + 3))) {
      out += uri.slice(index, index + 3)
      index += 2
      continue
    }
    if (/[A-Za-z0-9\-_.!~*'();/?:@&=+$,#]/u.test(char)) {
      out += char
      continue
    }
    out += encodeURIComponent(char)
  }
  return out
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replaceAll('"', '&quot;')
}
