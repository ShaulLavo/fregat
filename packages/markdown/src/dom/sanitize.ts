import type { Config, UponSanitizeAttributeHook } from 'dompurify'

import {
  isAllowedTagAttribute,
  MARKDOWN_ALLOWED_ATTRS,
  MARKDOWN_ALLOWED_TAGS,
  MARKDOWN_ALLOWED_URI_REGEXP,
  MARKDOWN_FORBID_CONTENTS,
  prefixIdRefList,
  validateMarkdownUrl,
  type MarkdownUrlAttr,
} from '../utils/sanitize-schema'

export type DomPurifySanitizer = {
  readonly addHook: (hook: 'uponSanitizeAttribute', cb: UponSanitizeAttributeHook) => void
  readonly removeHook: (hook: 'uponSanitizeAttribute', cb?: UponSanitizeAttributeHook) => void
  readonly sanitize: (
    dirty: string,
    cfg: Config & { readonly RETURN_DOM_FRAGMENT: true },
  ) => DocumentFragment
}

const URL_ATTRS = new Set<string>(['href', 'src', 'srcset', 'cite', 'longdesc'])
const IDREF_ATTRS = new Set<string>(['aria-labelledby', 'aria-describedby'])

/** Generates an unguessable 128-bit lowercase hex nonce via Web Crypto. */
export function createRandomNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}

/**
 * Sanitizes mixed Markdown + raw HTML strictly through DOMPurify, enforcing our
 * per-tag attribute allowlist, `user-content-` ID/name/ARIA prefixing, raw `<input>`
 * exclusion, raw-text element content stripping, and unified per-attribute URL validation.
 */
export function sanitizeMixedHtml(
  dompurify: DomPurifySanitizer,
  html: string,
  markerAttr: string,
): DocumentFragment {
  const hook: UponSanitizeAttributeHook = (node, hookEvent) => {
    const attrName = hookEvent.attrName.toLowerCase()
    if (attrName === markerAttr) return
    const tagName = node.tagName.toLowerCase()
    if (!isAllowedTagAttribute(tagName, attrName, hookEvent.attrValue)) {
      hookEvent.keepAttr = false
      return
    }
    if (IDREF_ATTRS.has(attrName)) {
      hookEvent.attrValue = prefixIdRefList(hookEvent.attrValue)
      return
    }
    if (!URL_ATTRS.has(attrName)) return
    const validated = validateMarkdownUrl(hookEvent.attrValue, attrName as MarkdownUrlAttr)
    if (validated === null) {
      hookEvent.keepAttr = false
      return
    }
    hookEvent.attrValue = validated
  }

  dompurify.addHook('uponSanitizeAttribute', hook)
  try {
    return dompurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      SANITIZE_DOM: true,
      SANITIZE_NAMED_PROPS: true,
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      ALLOWED_TAGS: Array.from(MARKDOWN_ALLOWED_TAGS),
      ALLOWED_ATTR: Array.from(MARKDOWN_ALLOWED_ATTRS),
      ADD_ATTR: [markerAttr],
      ADD_FORBID_CONTENTS: Array.from(MARKDOWN_FORBID_CONTENTS),
      ALLOWED_URI_REGEXP: MARKDOWN_ALLOWED_URI_REGEXP,
    })
  } finally {
    dompurify.removeHook('uponSanitizeAttribute', hook)
  }
}
