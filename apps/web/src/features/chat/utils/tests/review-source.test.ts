import { describe } from 'vitest'
import { expect, test } from '../../../../../test/fixtures'

import {
  blockQuoteLines,
  diffQuoteLines,
  linesMatch,
} from '@/features/chat/utils/requests/review-source'
import { markdownQuote } from '@/features/chat/utils/requests/plan-comment'

describe('review sources', () => {
  test('each side of a quoted diff is its own changed lines and the context', () => {
    const quote = [
      'About `src/app.ts`, new lines 2-3:',
      '',
      '```diff',
      '@@ -2,2 +2,2 @@',
      ' const a = 1',
      '-const b = 2',
      '+const b = 3',
      '```',
    ].join('\n')
    expect(diffQuoteLines(quote, 'new')).toEqual(['const a = 1', 'const b = 3'])
    expect(diffQuoteLines(quote, 'old')).toEqual(['const a = 1', 'const b = 2'])
    expect(diffQuoteLines('no hunk here', 'new')).toBeNull()
  })

  test('a quoted reply reads back as its own lines, and only the same lines match', () => {
    const reply = 'first\nsecond\nthird'
    const quote = markdownQuote(reply, { end: 3, start: 2 }, 'your earlier reply')
    expect(quote.startsWith('About your earlier reply, lines 2–3:')).toBe(true)
    expect(linesMatch(reply, { end: 3, start: 2 }, blockQuoteLines(quote))).toBe(true)
    expect(linesMatch('first\nchanged\nthird', { end: 3, start: 2 }, blockQuoteLines(quote))).toBe(
      false,
    )
    expect(linesMatch('first', { end: 3, start: 2 }, blockQuoteLines(quote))).toBe(false)
  })
})
