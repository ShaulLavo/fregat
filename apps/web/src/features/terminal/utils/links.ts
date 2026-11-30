import { looksLikeHostname } from '@/lib/platform/hostname'
import { pathLeaf } from '@/lib/documents/utils/path-formatters'
import { parseInlineCodeFilePosition } from '@/features/chat/utils/markdown/markdown-file-links'
import type { LogicalLinkRange, TerminalLogicalLine } from 'ghostty-webgpu'

export type TerminalLinkTarget = {
  readonly path: string
  readonly directoryUri?: string
}

export type TerminalPathLink = {
  readonly range: LogicalLinkRange
  readonly target: TerminalLinkTarget
  readonly line: number | null
  readonly column: number | null
  readonly text: string
}

type TerminalPathMatch = {
  readonly end: number
  readonly start: number
  readonly text: string
}

/** A token narrowed to its path part, with how far into the token that part sits. */
type PathCandidate = {
  readonly shift: number
  readonly text: string
}

/**
 * Ends a token. Whitespace plus the wrappers terminals print around paths, so
 * `at run (/abs/x.ts:9)` yields the path and not the parentheses.
 */
const TOKEN_BOUNDARY = new Set([
  ' ',
  '\t',
  '"',
  "'",
  '`',
  '<',
  '>',
  '|',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
])

/** Prose punctuation that can trail a path: `wrote src/a.ts:12.` */
const TRAILING_PUNCTUATION = new Set(['.', ',', ':', ';', '!', '?'])

/**
 * `scheme://` — ghostty's own URL provider owns those, and this one must not
 * offer a second link over the same cells.
 */
const URL_SCHEME = /^[A-Za-z][A-Za-z\d+.-]*:\/\//u

/**
 * POSIX `PATH_MAX`. A longer run is output — a hex dump, a minified bundle, a
 * base64 blob — and cannot name a file, so it is rejected on length alone
 * before any character of it is examined further.
 */
const MAX_CANDIDATE_LENGTH = 1024

export function readTerminalPathLinks(line: TerminalLogicalLine): TerminalPathLink[] {
  const links: TerminalPathLink[] = []
  const start = line.complete ? 0 : tokenEnd(line.text, 0)
  for (const match of pathMatches(line.text, start)) {
    const position = parseInlineCodeFilePosition(match.text)
    if (!position || position.bare.startsWith('~/')) continue

    const directory = line.workingDirectories.find(
      (span) => span.textStart <= match.start && span.textEnd >= match.end,
    )
    if (!directory && !position.bare.startsWith('/')) continue
    links.push({
      target: { path: position.bare, directoryUri: directory?.directory.uri },
      range: { textStart: match.start, textEnd: match.end },
      line: position.line,
      column: position.column,
      text: match.text,
    })
  }
  return links
}

/**
 * Splits the line into tokens and asks each one whether it is a path.
 *
 * A regex alternation of unanchored `[^delimiter]*` prefixes is quadratic on
 * exactly the output terminals produce most of — one long run with no delimiter
 * in it — because the engine re-scans to the end from every start index. The
 * whole provider runs synchronously inside ghostty's mousemove handler, so the
 * scan is a single left-to-right pass instead: each character is visited once,
 * and no pattern ever runs over more than `MAX_CANDIDATE_LENGTH` characters.
 */
function pathMatches(text: string, start: number): TerminalPathMatch[] {
  const matches: TerminalPathMatch[] = []
  let index = start

  while (index < text.length) {
    if (TOKEN_BOUNDARY.has(text[index] ?? '')) {
      index += 1
      continue
    }

    const end = tokenEnd(text, index)
    const match = pathMatch(text.slice(index, end), index)
    index = end

    if (match) matches.push(match)
  }

  return matches
}

function tokenEnd(text: string, start: number) {
  let end = start
  while (end < text.length && !TOKEN_BOUNDARY.has(text[end] ?? '')) {
    end += 1
  }

  return end
}

function pathMatch(token: string, offset: number): TerminalPathMatch | null {
  if (token.length > MAX_CANDIDATE_LENGTH) return null
  if (URL_SCHEME.test(token)) return null

  const trimmed = withoutTrailingPunctuation(token)
  if (trimmed.length === 0) return null

  const candidate = withoutDiagnosticLabel(trimmed)
  if (!isPathShaped(candidate.text)) return null

  const start = offset + candidate.shift

  return { end: start + candidate.text.length, start, text: candidate.text }
}

function withoutTrailingPunctuation(token: string) {
  let end = token.length
  while (end > 0 && TRAILING_PUNCTUATION.has(token[end - 1] ?? '')) {
    end -= 1
  }

  return token.slice(0, end)
}

/**
 * `ERROR:src/a.ts:1` — a log level glued to the path. The shared resolver reads
 * that prefix as a URL scheme and drops the whole token, so the label is peeled
 * off here. Only a prefix with no dot and no slash can be a label, which leaves
 * `src/a.ts:1` and `example.com:8080` whole; and because the remainder is a
 * guess it has to name a file with an extension, which is what separates a path
 * from a module specifier like `node:internal/main:22:3`.
 */
function withoutDiagnosticLabel(token: string): PathCandidate {
  const colon = token.indexOf(':')
  if (colon <= 0) return { shift: 0, text: token }

  const label = token.slice(0, colon)
  if (label.includes('.') || label.includes('/')) return { shift: 0, text: token }

  const rest = token.slice(colon + 1)
  if (!hasExtension(pathLeaf(withoutPosition(rest)))) return { shift: 0, text: token }

  return { shift: colon + 1, text: rest }
}

function isPathShaped(candidate: string) {
  const bare = withoutPosition(candidate)
  if (bare.length === 0) return false
  if (looksLikeHostname(bare)) return false

  return !hasNumericExtension(pathLeaf(bare))
}

/**
 * `Mozilla/5.0`, `Safari/537.36`, `node/v18.2.0` — the trailing `.42` is a
 * version, not an extension, and terminal banners are full of them. Anything
 * genuinely named `.1` (a rotated log, a core dump) is not editor material.
 */
function hasNumericExtension(name: string) {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return false

  const extension = name.slice(dot + 1)
  if (extension.length === 0) return false

  return !/\D/u.test(extension)
}

function hasExtension(name: string) {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return false

  return dot < name.length - 1
}

/** Drops a `:line[:column]` suffix, the same pair the shared resolver reads. */
function withoutPosition(candidate: string) {
  return withoutNumericSuffix(withoutNumericSuffix(candidate))
}

function withoutNumericSuffix(candidate: string) {
  const colon = candidate.lastIndexOf(':')
  if (colon <= 0) return candidate

  const digits = candidate.slice(colon + 1)
  if (digits.length === 0) return candidate
  if (/\D/u.test(digits)) return candidate

  return candidate.slice(0, colon)
}
