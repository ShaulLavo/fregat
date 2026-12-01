/** Every `id`, `name` and aria reference from the document; `document.getSelection` stays ours. */
export const MARKDOWN_ID_PREFIX = 'user-content-'

/**
 * GitHub-style tag allowlist, excluding `input` unconditionally at the sanitizer
 * boundary. Markdown task checkboxes are emitted strictly post-sanitization from
 * trusted semantic list-item metadata.
 */
export const MARKDOWN_ALLOWED_TAGS: readonly string[] = [
  'a',
  'b',
  'blockquote',
  'br',
  'code',
  'dd',
  'del',
  'details',
  'div',
  'dl',
  'dt',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'ol',
  'p',
  'picture',
  'pre',
  'q',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'section',
  'source',
  'span',
  'strike',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'tt',
  'ul',
  'var',
]

/** Stripped raw-text elements whose inner text must never leak as visible prose. */
export const MARKDOWN_FORBID_CONTENTS: readonly string[] = [
  'textarea',
  'script',
  'style',
  'iframe',
  'title',
  'xmp',
  'noscript',
  'noembed',
  'noframes',
]

// Stored comma-separated so HTML attribute names (like `border`) are not scanned as Tailwind classes.
const GLOBAL_ATTRS = new Set(
  'abbr,accept,accept-charset,accesskey,action,align,alt,aria-describedby,aria-label,aria-labelledby,axis,border,cellpadding,cellspacing,char,charoff,charset,checked,clear,colspan,color,cols,compact,coords,datetime,dir,enctype,for,frame,headers,height,hreflang,hspace,id,ismap,itemprop,label,lang,maxlength,media,method,multiple,name,nohref,noshade,nowrap,open,prompt,readonly,rev,rows,rowspan,rules,scope,selected,shape,size,span,start,summary,tabindex,title,usemap,valign,value,width'.split(
    ',',
  ),
)

const ARIA_ATTRS = ['aria-describedby', 'aria-label', 'aria-labelledby'] as const

const TAG_EXTRA_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = {
  a: new Set(['href'].concat(ARIA_ATTRS)),
  blockquote: new Set(['cite']),
  code: new Set(['class']),
  del: new Set(['cite']),
  div: new Set(['itemscope', 'itemtype']),
  dl: new Set(ARIA_ATTRS),
  img: new Set(['src', 'longdesc'].concat(ARIA_ATTRS)),
  ins: new Set(['cite']),
  ol: new Set(ARIA_ATTRS),
  q: new Set(['cite']),
  source: new Set(['srcset', 'media']),
  summary: new Set(ARIA_ATTRS),
  table: new Set(ARIA_ATTRS),
  ul: new Set(ARIA_ATTRS),
}

export const MARKDOWN_ALLOWED_ATTRS: readonly string[] = Array.from(
  new Set(
    Array.from(GLOBAL_ATTRS).concat([
      'aria-describedby',
      'aria-label',
      'aria-labelledby',
      'cite',
      'class',
      'href',
      'itemscope',
      'itemtype',
      'longdesc',
      'src',
      'srcset',
    ]),
  ),
)

/**
 * Union of allowed URL schemes across `href`, `src`, `cite`, `longdesc`, and `srcset`
 * so DOMPurify does not strip `irc:`, `ssh:`, or `vscode:` before `uponSanitizeAttribute`
 * enforces strict per-attribute protocol rules.
 */
export const MARKDOWN_ALLOWED_URI_REGEXP =
  /^(?:(?:https?|ircs?|mailto|xmpp|tel|vscode(?:-insiders)?|ssh):|[^a-z]|[a-z0-9+.-]+(?:[^a-z0-9+.\-:]|$))/i

const HREF_SCHEMES = new Set([
  'http',
  'https',
  'irc',
  'ircs',
  'mailto',
  'xmpp',
  'tel',
  'vscode',
  'vscode-insiders',
  'ssh',
])

const SRC_SCHEMES = new Set(['http', 'https'])
const CITE_SCHEMES = new Set(['http', 'https'])
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);/iu
const ASCII_SPACE = /^[ \t\n\f\r]$/u
const ASCII_SPACE_RUN = /[ \t\n\f\r]+/gu
const LEADING_TRAILING_ASCII_SPACE = /^[ \t\n\f\r]+|[ \t\n\f\r]+$/gu
const SCHEME_PREFIX = /^([a-z][a-z0-9+.-]*):/iu
const LANGUAGE_CLASS = /^language-\S+$/u

function hasAsciiControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function hasNonWhitespaceAsciiControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code === 0x7f) return true
    if (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0c && code !== 0x0d) {
      return true
    }
  }
  return false
}

export type MarkdownUrlAttr = 'href' | 'src' | 'srcset' | 'cite' | 'longdesc'

export type SrcSetCandidate = {
  readonly url: string
  readonly descriptor: string
}

export function trimAsciiWhitespace(value: string): string {
  return value.replace(LEADING_TRAILING_ASCII_SPACE, '')
}

export function isAllowedTagAttribute(
  tagName: string,
  attrName: string,
  attrValue: string,
): boolean {
  const tag = tagName.toLowerCase()
  const attr = attrName.toLowerCase()
  // `<source>` retains strictly `srcset` and `media` so `type` or global attrs never pass through.
  if (tag === 'source') return attr === 'srcset' || attr === 'media'
  if (tag === 'code' && attr === 'class') return isAllowedRawCodeClass(attrValue)
  if (GLOBAL_ATTRS.has(attr)) return true
  return TAG_EXTRA_ATTRS[tag]?.has(attr) ?? false
}

function isAllowedRawCodeClass(value: string): boolean {
  const tokens = trimAsciiWhitespace(value)
    .split(/[ \t\n\f\r]+/u)
    .filter(Boolean)
  if (tokens.length === 0) return false
  return tokens.every((token) => LANGUAGE_CLASS.test(token))
}

/** An in-document link follows its target's id through the sanitizer's prefix. */
export function prefixFragmentHref(href: string): string {
  if (!href.startsWith('#') || href.length === 1) return href
  if (href.startsWith(`#${MARKDOWN_ID_PREFIX}`)) return href
  return `#${MARKDOWN_ID_PREFIX}${href.slice(1)}`
}

/** Prefixes each whitespace-separated IDREF token once with `user-content-`. */
export function prefixIdRefList(value: string): string {
  const tokens = trimAsciiWhitespace(value)
    .split(/[ \t\n\f\r]+/u)
    .filter(Boolean)
  return tokens
    .map((token) =>
      token.startsWith(MARKDOWN_ID_PREFIX) ? token : `${MARKDOWN_ID_PREFIX}${token}`,
    )
    .join(' ')
}

/**
 * Unified per-attribute URL validator enforced on the fast path, inside DOMPurify's
 * `uponSanitizeAttribute` hook, and after host URL rewrites.
 */
export function validateMarkdownUrl(
  rawValue: string,
  attrName: MarkdownUrlAttr,
  options: { readonly allowImageDataUri?: boolean } = {},
): string | null {
  if (attrName === 'srcset') return validateSrcSet(rawValue)
  const trimmed = trimAsciiWhitespace(rawValue)
  if (hasAsciiControl(trimmed)) return null
  if (trimmed.length === 0) return attrName === 'href' ? '' : null
  if (attrName === 'href' && trimmed.startsWith('#')) return prefixFragmentHref(trimmed)

  const colonIndex = trimmed.indexOf(':')
  const pathBoundary = firstPathBoundary(trimmed)
  if (colonIndex === -1 || (pathBoundary !== -1 && pathBoundary < colonIndex)) {
    return attrName === 'cite' || attrName === 'longdesc' ? null : trimmed
  }

  const match = SCHEME_PREFIX.exec(trimmed)
  if (!match) return null
  const scheme = match[1]!.toLowerCase()
  if (attrName === 'href') return HREF_SCHEMES.has(scheme) ? trimmed : null
  if (attrName === 'cite' || attrName === 'longdesc') {
    return CITE_SCHEMES.has(scheme) ? trimmed : null
  }
  if (SRC_SCHEMES.has(scheme)) return trimmed
  if (options.allowImageDataUri && SAFE_DATA_IMAGE.test(trimmed)) return trimmed
  return null
}

function validateSrcSet(rawValue: string): string | null {
  if (hasNonWhitespaceAsciiControl(rawValue)) return null
  const candidates = splitSrcSetCandidates(rawValue)
  if (candidates.length === 0) return null
  const kept: string[] = []
  for (const candidate of candidates) {
    const validated = validateMarkdownUrl(candidate.url, 'src')
    if (validated === null) continue
    const descriptor = candidate.descriptor
      ? trimAsciiWhitespace(candidate.descriptor).replace(ASCII_SPACE_RUN, ' ')
      : ''
    if (descriptor && hasAsciiControl(descriptor)) continue
    kept.push(descriptor ? `${validated} ${descriptor}` : validated)
  }
  return kept.length > 0 ? kept.join(', ') : null
}

function firstPathBoundary(value: string): number {
  let first = -1
  for (const delimiter of ['/', '?', '#']) {
    const index = value.indexOf(delimiter)
    if (index !== -1 && (first === -1 || index < first)) first = index
  }
  return first
}

/**
 * HTML spec `srcset` candidate parser using strictly HTML ASCII whitespace (`[ \t\n\f\r]`):
 * URL runs until ASCII whitespace (keeping commas inside URLs intact), and descriptor runs
 * until the next comma outside parentheses.
 */
export function splitSrcSetCandidates(srcSet: string): SrcSetCandidate[] {
  const candidates: SrcSetCandidate[] = []
  let index = 0
  while (index < srcSet.length) {
    index = skipAsciiSeparators(srcSet, index)
    if (index >= srcSet.length) break
    const urlEnd = runEnd(srcSet, index, isAsciiSpace)
    const raw = srcSet.slice(index, urlEnd)
    if (raw.endsWith(',')) {
      const url = raw.replace(/,+$/u, '')
      if (url.length > 0) candidates.push({ url, descriptor: '' })
      index = urlEnd
      continue
    }
    const descriptorEnd = descriptorRunEnd(srcSet, urlEnd)
    candidates.push({
      url: raw,
      descriptor: trimAsciiWhitespace(srcSet.slice(urlEnd, descriptorEnd)),
    })
    index = descriptorEnd + 1
  }
  return candidates
}

function isAsciiSpace(char: string): boolean {
  return ASCII_SPACE.test(char)
}

function skipAsciiSeparators(text: string, from: number): number {
  return runEnd(text, from, (char) => !isAsciiSpace(char) && char !== ',')
}

function descriptorRunEnd(text: string, from: number): number {
  let depth = 0
  let index = from
  for (; index < text.length; index += 1) {
    const char = text[index]
    if (char === '(') depth += 1
    if (char === ')') depth = Math.max(0, depth - 1)
    if (char === ',' && depth === 0) break
  }
  return index
}

function runEnd(text: string, from: number, stops: (char: string) => boolean): number {
  let index = from
  while (index < text.length && !stops(text[index] ?? '')) index += 1
  return index
}

const URI_SAFE = /[A-Za-z0-9\-_.!~*'();/?:@&=+$,#]/u
const HEX_PAIR = /^[0-9a-f]{2}/iu

/** Percent-encodes characters outside the RFC 3986 URI set (matching CommonMark/mdurl). */
export function encodeMarkdownUri(uri: string): string {
  if (uri.startsWith('data:')) return uri
  let out = ''
  for (let index = 0; index < uri.length; index += 1) {
    const code = uri.charCodeAt(index)
    const char = uri[index]!
    if (char === '%' && HEX_PAIR.test(uri.slice(index + 1, index + 3))) {
      out += uri.slice(index, index + 3)
      index += 2
      continue
    }
    if (URI_SAFE.test(char)) {
      out += char
      continue
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = uri.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += encodeURIComponent(uri.slice(index, index + 2))
        index += 1
        continue
      }
      out += '%EF%BF%BD'
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += '%EF%BF%BD'
      continue
    }
    out += encodeURIComponent(char)
  }
  return out
}
