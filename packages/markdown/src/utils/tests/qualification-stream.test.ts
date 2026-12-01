import { expect, test } from 'vitest'

import { MARKDOWN_CASES, type MarkdownCase } from '../../../test/fixtures/cases'
import {
  checkExpectations,
  createMarkdownReplay,
  RAW_HTML_CASE_IDS,
  renderMarkdownBlocks,
  semanticSnapshotOf,
} from '../../../test/qualification'
import { observeBlocks } from '../../../test/qualification-node'
import {
  adversarialUtf16,
  everyPrefix,
  seededChunks,
  utf8Chunks,
  type StreamFrame,
} from '../../../test/schedules'

const STREAM_CASES = MARKDOWN_CASES.filter((fixture) => fixture.checkpoints.length > 0)
const FAST_PATH_STREAM_CASES = STREAM_CASES.filter((fixture) => !RAW_HTML_CASE_IDS.has(fixture.id))
const EXHAUSTIVE_CASES = STREAM_CASES

test.each(FAST_PATH_STREAM_CASES)(
  '$id: named live checkpoints match independent product expectations',
  (fixture) => {
    const replay = createMarkdownReplay()
    try {
      for (const checkpoint of fixture.checkpoints) {
        const observation = observeBlocks(
          replay.update(fixture.source.slice(0, checkpoint.offset), checkpoint.live),
        )
        expect(checkExpectations(observation, checkpoint.expected), checkpoint.name).toEqual([])
        for (const text of checkpoint.textIncludes ?? [])
          expect(observation.text, checkpoint.name).toContain(text)
        for (const text of checkpoint.textExcludes ?? [])
          expect(observation.text, checkpoint.name).not.toContain(text)
      }
      expect(semanticSnapshotOf(replay.update(fixture.source, false))).toEqual(
        semanticSnapshotOf(renderMarkdownBlocks(fixture.source, false)),
      )
    } finally {
      replay.dispose()
    }
  },
)

test.each(EXHAUSTIVE_CASES)(
  '$id: every scalar prefix keeps raw and healed incremental output equal to fresh output',
  (fixture) => {
    compareSchedule(fixture, everyPrefix(fixture.source))
  },
)

test.each(MARKDOWN_CASES)(
  '$id: eight deterministic chunk schedules settle to the completed source',
  (fixture) => {
    for (let seed = 0; seed < 8; seed += 1) {
      compareSchedule(fixture, seededChunks(fixture.source, { seed, maxUnits: 24 }))
    }
  },
)

test.each(
  MARKDOWN_CASES.filter(
    (fixture) =>
      fixture.tags.includes('unicode') ||
      fixture.tags.includes('cjk') ||
      fixture.tags.includes('rtl'),
  ),
)(
  '$id: byte transport decoding and adversarial UTF-16 splits are separate replay profiles',
  (fixture) => {
    compareSchedule(fixture, utf8Chunks(fixture.source, { seed: 42, maxBytes: 1 }))
    compareSchedule(fixture, adversarialUtf16(fixture.source))
  },
)

test('schedules cover exact source, reproduce seeds and avoid surrogate splits in normal chunks', () => {
  const source = 'A👩🏽‍💻e\u0301\r\nB'
  const frames = Array.from(seededChunks(source, { seed: 17, maxUnits: 3 }))
  expect(frames).toEqual(Array.from(seededChunks(source, { seed: 17, maxUnits: 3 })))
  expect(frames.at(-1)).toEqual({ offset: source.length, text: source })
  expect(Array.from(everyPrefix(source)).at(-1)?.text).toBe(source)
  expect(Array.from(utf8Chunks(source, { seed: 1, maxBytes: 1 })).at(-1)?.text).toBe(source)
  expect(frames.every((frame) => !/[\uD800-\uDBFF]$/u.test(frame.text))).toBe(true)
  expect(
    Array.from(adversarialUtf16(source)).some((frame) => /[\uD800-\uDBFF]$/u.test(frame.text)),
  ).toBe(true)
})

test('negative control detects stale live output at a later checkpoint', () => {
  const observation = observeBlocks(renderMarkdownBlocks('One', true))
  expect(
    checkExpectations(observation, [{ tag: 'p', count: 1, texts: ['One small'] }]).length,
  ).toBeGreaterThan(0)
})

function compareSchedule(fixture: MarkdownCase, frames: Iterable<StreamFrame>): void {
  const raw = createMarkdownReplay()
  const live = createMarkdownReplay()
  try {
    let finalText = ''
    for (const frame of frames) {
      expect(
        semanticSnapshotOf(raw.update(frame.text, false)),
        `${fixture.id} raw prefix ${frame.offset}`,
      ).toEqual(semanticSnapshotOf(renderMarkdownBlocks(frame.text, false)))
      expect(
        semanticSnapshotOf(live.update(frame.text, true)),
        `${fixture.id} live prefix ${frame.offset}`,
      ).toEqual(semanticSnapshotOf(renderMarkdownBlocks(frame.text, true)))
      finalText = frame.text
    }
    expect(finalText).toBe(fixture.source)
    expect(semanticSnapshotOf(live.update(finalText, false))).toEqual(
      semanticSnapshotOf(renderMarkdownBlocks(fixture.source, false)),
    )
  } finally {
    raw.dispose()
    live.dispose()
  }
}
