import { describe, expect, it, test } from 'vitest'
import { lineStartOffset, nonEmpty, nonEmptyText, scalarText } from '../strings'

test.each([
  ['', 0, 0],
  ['', 1, null],
  ['one\r\ntwo\n', 1, 5],
  ['one\r\ntwo\n', 2, 9],
  ['one\r\ntwo\n', 3, null],
  ['one\rtwo', 1, null],
] as const)('%j line %i preserves boundaries without caller clamping', (text, line, offset) => {
  expect(lineStartOffset(text, line)).toBe(offset)
})

describe('nonEmpty', () => {
  it('treats missing and empty strings as absent', () => {
    expect(nonEmpty(undefined)).toBeNull()
    expect(nonEmpty(null)).toBeNull()
    expect(nonEmpty('')).toBeNull()
    expect(nonEmpty(' ')).toBe(' ')
    expect(nonEmpty('a')).toBe('a')
  })

  it('trims before checking in nonEmptyText', () => {
    expect(nonEmptyText('  ')).toBeNull()
    expect(nonEmptyText(' a ')).toBe('a')
    expect(nonEmptyText(undefined)).toBeNull()
  })
})

describe('scalarText', () => {
  it('formats scalars and drops everything else', () => {
    expect(scalarText('a')).toBe('a')
    expect(scalarText(0)).toBe('0')
    expect(scalarText(false)).toBe('false')
    expect(scalarText(null)).toBe('')
    expect(scalarText({ a: 1 })).toBe('')
  })
})
