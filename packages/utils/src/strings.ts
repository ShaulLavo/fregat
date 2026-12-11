/** `value`, or null when it is missing or empty. */
export function nonEmpty(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value === '') return null
  return value
}

export function nonEmptyText(value: string | null | undefined) {
  return nonEmpty(value?.trim())
}

export function normalizeText(value: string) {
  return value.trim().toLowerCase()
}

export function lineStartOffset(text: string, targetLine: number): number | null {
  let line = 0
  let lineStart = 0
  for (let index = 0; index < text.length; index += 1) {
    if (line >= targetLine) break
    if (text[index] !== '\n') continue
    line += 1
    lineStart = index + 1
  }
  return line < targetLine ? null : lineStart
}

/** Text for a JSON scalar, or '' for anything else. */
export function scalarText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}
