import { describe, expect, test } from 'vitest'

import { observeBlocks } from '../../../test/qualification-node'
import { createMarkdownSession, type MarkdownSession } from '../session'

const DEFINITION_SCHEDULES = [
  {
    name: 'late blockquote definition',
    prefix: '[guide][docs].\n\nLater paragraph.\n\n',
    suffix: '> [docs]: /guide\n',
  },
  {
    name: 'early blockquote definition',
    prefix: '> [docs]: /guide\n\nMiddle paragraph.\n\n',
    suffix: '[guide][docs].\n',
  },
  {
    name: 'late list definition',
    prefix: '[guide][docs].\n\nLater paragraph.\n\n',
    suffix: '- [docs]: /guide\n',
  },
  {
    name: 'early list definition',
    prefix: '- [docs]: /guide\n\nMiddle paragraph.\n\n',
    suffix: '[guide][docs].\n',
  },
] as const

describe('link definitions and incremental sessions', () => {
  test('matches a fresh session across early and late container definitions', () => {
    for (const { name, prefix, suffix } of DEFINITION_SCHEDULES) {
      const source = prefix + suffix
      const session = createMarkdownSession()
      const fresh = createMarkdownSession()
      try {
        session.update(prefix, { heal: true })
        expect(renderLinks(session, source, false), name).toEqual(['/guide'])
        expect(renderLinks(fresh, source, false), `${name} fresh`).toEqual(['/guide'])
      } finally {
        session.dispose()
        fresh.dispose()
      }
    }
  })

  test('rebuilds after definition removal and source replacement', () => {
    const session = createMarkdownSession()
    const freshPrefix = createMarkdownSession()
    const freshReplacement = createMarkdownSession()
    try {
      const prefix = '[guide][docs].\n\nLater paragraph.\n\n'
      const resolved = prefix + '> [docs]: /guide\n'

      session.update(prefix, { heal: true })
      expect(renderLinks(session, resolved, false)).toEqual(['/guide'])
      expect(renderLinks(session, prefix, false)).toEqual(renderLinks(freshPrefix, prefix, false))
      expect(renderLinks(session, '# Replacement', false)).toEqual(
        renderLinks(freshReplacement, '# Replacement', false),
      )
    } finally {
      session.dispose()
      freshPrefix.dispose()
      freshReplacement.dispose()
    }
  })

  test('keeps settled identity without a reference dependency', () => {
    const session = createMarkdownSession()
    try {
      const first = session.update('First paragraph.\n\nLive tail', { heal: true })
      const second = session.update('First paragraph.\n\nLive tail grows', { heal: true })

      expect(second[0]).toBe(first[0])
    } finally {
      session.dispose()
    }
  })
})

function renderLinks(session: MarkdownSession, source: string, heal: boolean): string[] {
  const observation = observeBlocks(session.update(source, { heal }))
  return observation.elements
    .filter((element) => element.tag === 'a')
    .map((element) => element.attributes.href)
    .filter((href): href is string => typeof href === 'string')
}
