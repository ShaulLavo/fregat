import { strictEqual } from 'node:assert'
import { scratchPath } from '../paths'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Page } from 'playwright'

import { fixtureGit, openFixtureWorkspace, releaseFixture } from '../fixture-workspace'
import { measurePress, pressStampScript, type PressTiming } from '../press-timing'
import {
  chords,
  itemKeys,
  diffPaneSelector,
  editorRowSelector,
  editorViewportSelector,
  markdownPreviewRowSelector,
  openGitPanel,
  selectors,
  sharedTokenHighlightPrefix,
  provisionalTokenSelector,
} from '../selectors'
import type { Scenario } from './index'

// Deterministic synthetic sources, so before/after traces always parse identical bytes;
// code.ts is ~2,000 lines for the large-diff open path.
const FIXTURE_SPECS: Readonly<
  Record<string, { readonly kind: 'md' | 'ts'; readonly sections: number }>
> = {
  'doc.md': { kind: 'md', sections: 16 },
  'doc2.md': { kind: 'md', sections: 10 },
  'doc3.md': { kind: 'md', sections: 16 },
  'doc4.md': { kind: 'md', sections: 10 },
  'notes.md': { kind: 'md', sections: 16 },
  'code.ts': { kind: 'ts', sections: 90 },
  'code2.ts': { kind: 'ts', sections: 22 },
  'code3.ts': { kind: 'ts', sections: 30 },
  'code4.ts': { kind: 'ts', sections: 26 },
}
const CHANGED = ['doc.md', 'code.ts', 'doc2.md', 'code2.ts']

function buildFixedFixtureSource(
  name: string,
  spec: { readonly kind: 'md' | 'ts'; readonly sections: number },
): string {
  if (spec.kind === 'md') return buildFixedMarkdownSource(name, spec.sections)
  return buildFixedTypeScriptSource(name, spec.sections)
}

function buildFixedMarkdownSource(name: string, sections: number): string {
  const blocks: string[] = [
    `# Fixture ${name}`,
    '',
    'This fixed benchmark document keeps parser and preview measurements stable across branches.',
    '',
  ]
  for (let index = 1; index <= sections; index += 1) {
    blocks.push(
      `## Section ${index}`,
      '',
      `Paragraph ${index} references \`symbol_${index}\`, **emphasis**, and [docs](https://example.com/${index}).`,
      '',
      `- Item ${index}.1 with inline \`code_${index}\``,
      `- Item ${index}.2 describing workspace behavior`,
      '',
      '```ts',
      `export function section${index}(value: number): number {`,
      `  return value * ${index} + 1`,
      '}',
      '```',
      '',
    )
  }
  return blocks.join('\n')
}

function buildFixedTypeScriptSource(name: string, sections: number): string {
  const lines: string[] = [
    `// Fixed TypeScript benchmark fixture for ${name}`,
    'export type BenchmarkRecord = {',
    '  readonly id: string',
    '  readonly index: number',
    '  readonly labels: readonly string[]',
    '  readonly score: number',
    '}',
    '',
  ]
  for (let index = 1; index <= sections; index += 1) {
    lines.push(
      `/** Computes deterministic metrics for batch ${index}. */`,
      `export function computeBatch${index}(items: readonly BenchmarkRecord[]): Map<string, number> {`,
      '  const totals = new Map<string, number>()',
      '  for (const item of items) {',
      `    const weight = item.index === ${index} ? 2 : 1`,
      '    const previous = totals.get(item.id) ?? 0',
      '    const labelBonus = item.labels.length > 0 ? item.labels.length * 3 : 0',
      `    if (item.score < 0) continue`,
      '    totals.set(item.id, previous + item.score * weight + labelBonus)',
      '  }',
      '  return totals',
      '}',
      '',
      `export const BATCH_META_${index} = {`,
      `  key: 'batch-${index}',`,
      `  threshold: ${index * 17},`,
      `  tags: ['alpha', 'beta', 'section-${index}'] as const,`,
      '} as const',
      '',
      `export function formatBatch${index}(record: BenchmarkRecord): string {`,
      `  return \`[\${BATCH_META_${index}.key}] \${record.id}=\${record.score}\``,
      '}',
      '',
    )
  }
  return lines.join('\n')
}

const results = new WeakMap<Page, PressTiming[]>()

type Target = { readonly needle: string; readonly kind: 'file' | 'diff' }

export const markdownCoverageSource = (needle: string) => `# ${needle}

plain **strong** *italic* ~~strike~~ \`code\` [label][coverage-ref]

- [x] task

> one
> two

| left | right |
| --- | --- |
| **cell** | value |

\`\`\`javascript
const coverage = 1
\`\`\`

`

function markdownCoverageRows(needle: string): readonly string[] {
  return [
    needle,
    'plain strong italic strike code label',
    '• ☑ task',
    '│ one',
    '│ two',
    '|   cell   | value |',
    'const coverage = 1',
  ]
}

export async function assertMarkdownCoverage(page: Page, needle: string): Promise<void> {
  await page.waitForFunction(`(${sampleEditorPaint({ needle, kind: 'file' })})().preview`)
  strictEqual(
    await page.evaluate(`(${sampleEditorPaint({ needle, kind: 'file' })})().preview`),
    true,
  )
}

// A view is the target's when it holds the marker line written into that file only.
export function sampleEditorPaint({ needle, kind }: Target) {
  const expected =
    kind === 'file' && needle.startsWith('MARKFILE') && needle.endsWith('.md')
      ? markdownCoverageRows(needle)
      : null
  return `() => {
    const diff = ${JSON.stringify(kind === 'diff')}
    let view = null
    for (const element of document.querySelectorAll(diff ? ${JSON.stringify(diffPaneSelector)} : ${JSON.stringify(editorViewportSelector)})) {
      if (!element.checkVisibility()) continue
      if (!diff && element.closest(${JSON.stringify(diffPaneSelector)})) continue
      if ((element.textContent || '').includes(${JSON.stringify(needle)})) { view = element; break }
    }
    const frame = { t: performance.now(), text: view !== null, colour: false, preview: false }
    if (!view) return frame
    frame.colour = view.querySelector(${JSON.stringify(provisionalTokenSelector)}) !== null
    frame.preview = view.querySelector(${JSON.stringify(markdownPreviewRowSelector)}) !== null
    const expected = ${JSON.stringify(expected)}
    if (expected) {
      const rows = Array.from(view.querySelectorAll(${JSON.stringify(editorRowSelector)}), row => row.textContent || '')
      frame.preview = expected.every(text => rows.includes(text))
    }
    let fenceColour = false
    const textRange = expected ? document.createRange() : null
    for (const [name, highlight] of CSS.highlights) {
      if (!name.startsWith(${JSON.stringify(sharedTokenHighlightPrefix)})) continue
      for (const range of highlight) {
        if (!view.contains(range.startContainer)) continue
        frame.colour = true
        if (!textRange || range.startContainer.parentElement?.closest(${JSON.stringify(editorRowSelector)})?.textContent !== 'const coverage = 1') continue
        textRange.setStart(range.startContainer, range.startOffset)
        textRange.setEnd(range.endContainer, range.endOffset)
        if (textRange.toString() === 'const') fenceColour = true
      }
      if (frame.colour && (!expected || fenceColour)) break
    }
    if (expected) frame.preview = frame.preview && fenceColour
    return frame
  }`
}

async function measure(page: Page, name: string, target: Target, press: () => Promise<void>) {
  // Lets the previous open's background work settle, so each press starts from rest.
  await page.waitForTimeout(1200)
  const timing = await measurePress(page, name, sampleEditorPaint(target), press)
  results.get(page)?.push(timing)
  console.log(JSON.stringify(timing))
  if (target.kind === 'file' && target.needle.endsWith('.md'))
    await assertMarkdownCoverage(page, target.needle)
}

async function typeQuickOpen(page: Page, file: string) {
  await page.keyboard.press(chords.commandPalette)
  const input = selectors.paletteInput(page)
  await input.waitFor({ timeout: 5_000 })
  await input.fill(file)
  await page.waitForTimeout(600)
}

async function dwellOn(
  page: Page,
  name: string,
  dwellMs: number,
  surface: 'tree' | 'git' = 'tree',
) {
  const target =
    surface === 'tree' ? selectors.treeItem(page, name) : selectors.gitChangeRow(page, name).first()
  const box = await target.boundingBox()
  if (!box) throw new Error(`${surface} row ${name} is not laid out`)
  await page.mouse.move(box.x + 30, box.y + box.height / 2, { steps: 10 })
  await page.waitForTimeout(dwellMs)
}

async function nextTabName(page: Page) {
  const tabs = selectors.editorTabs(page)
  const paths = await tabs.evaluateAll((elements) =>
    elements.map((element) => ({
      path: element.getAttribute('data-editor-tab-path') ?? '',
      selected: element.getAttribute('aria-selected') === 'true',
    })),
  )
  const index = paths.findIndex((tab) => tab.selected)
  return path.basename(paths[(index + 1) % paths.length]?.path ?? '')
}

async function createFixture() {
  const fixture = await mkdtemp(scratchPath('fregat-prefetch-first-paint-'))
  try {
    await fixtureGit(fixture, ['init', '--quiet'])
    await fixtureGit(fixture, ['config', 'user.email', 'fregat@example.com'])
    await fixtureGit(fixture, ['config', 'user.name', 'Fregat'])
    for (const [name, spec] of Object.entries(FIXTURE_SPECS)) {
      const lines = buildFixedFixtureSource(name, spec).split('\n')
      lines.splice(2, 0, name.endsWith('.md') ? `MARKFILE${name}` : `// MARKFILE${name}`)
      const text = lines.join('\n')
      await writeFile(
        path.join(fixture, name),
        name.endsWith('.md')
          ? markdownCoverageSource(`MARKFILE${name}`) +
              text +
              '\n\n[coverage-ref]: /resolved-at-eof\n'
          : text,
      )
    }
    await fixtureGit(fixture, ['add', '.'])
    await fixtureGit(fixture, ['commit', '--quiet', '-m', 'initial'])
    for (const name of CHANGED) {
      const file = path.join(fixture, name)
      const lines = (await readFile(file, 'utf8')).split('\n')
      lines.splice(12, 1, `${lines[12]} MARKDIFF${name}`)
      lines.splice(40, 0, name.endsWith('.md') ? '- an added bullet' : '// an added comment')
      await writeFile(file, lines.join('\n'))
    }
    return fixture
  } catch (error) {
    await releaseFixture(fixture)
    throw error
  }
}

const file = (name: string): Target => ({ needle: `MARKFILE${name}`, kind: 'file' })
const diff = (name: string): Target => ({ needle: `MARKDIFF${name}`, kind: 'diff' })

export const prefetchFirstPaint: Scenario = {
  name: 'prefetch-first-paint',
  description:
    'Milliseconds from a press to the target’s first text, syntax colour and markdown preview, per open surface: quick open, keyboard tabs, tree rows with and without a hover, git diffs first, revisited and hovered.',
  inspect: async (page) => results.get(page) ?? null,
  async run(page, { step }) {
    results.set(page, [])
    const fixture = await createFixture()
    try {
      await page.addInitScript(pressStampScript)
      await openFixtureWorkspace(page, fixture)
      await selectors.treeItem(page, 'code.ts').waitFor({ timeout: 15_000 })
      await page.mouse.move(5, 5)
      await step('tree')

      const enter = () => page.keyboard.press('Enter')
      for (const [name, label] of [
        ['code3.ts', 'quick open ts, first of its language'],
        ['code4.ts', 'quick open ts, warm'],
        ['notes.md', 'quick open md, first of its language'],
        ['doc3.md', 'quick open md, warm'],
      ] as const) {
        await typeQuickOpen(page, name)
        await measure(page, label, file(name), enter)
      }
      await step('quick-open')

      await selectors.editorTabs(page).first().waitFor()
      const keys = await itemKeys(page)
      for (const round of [1, 2, 3]) {
        const target = await nextTabName(page)
        await measure(page, `next tab, keyboard only, ${round}: ${target}`, file(target), () =>
          page.keyboard.press(keys.next),
        )
      }
      await step('tabs')

      const click = () => page.mouse.down().then(() => page.mouse.up())
      await page.mouse.move(5, 5)
      await measure(page, 'tree md, no dwell', file('doc4.md'), () =>
        selectors.treeItem(page, 'doc4.md').click(),
      )
      for (const [name, dwellMs] of [
        ['doc.md', 1500],
        ['code.ts', 1500],
        ['doc2.md', 7000],
      ] as const) {
        await page.mouse.move(5, 5)
        await dwellOn(page, name, dwellMs)
        await measure(page, `tree ${name}, ${dwellMs / 1000} s hover`, file(name), click)
      }
      await page.mouse.move(5, 5)
      await step('tree-opens')

      await openGitPanel(page)
      await page.mouse.move(5, 5)
      const row = (name: string) => () => selectors.gitChangeRow(page, name).first().click()
      for (const [name, label] of [
        ['doc.md', 'git diff md, first'],
        ['code.ts', 'git diff ts, first'],
        ['doc.md', 'git diff md, revisit'],
        ['code.ts', 'git diff ts, revisit'],
        ['doc2.md', 'git diff md2, first'],
      ] as const) {
        await measure(page, label, diff(name), row(name))
      }
      // A hovered row reads its diff and parses both sides before the press.
      await page.mouse.move(5, 5)
      await dwellOn(page, 'code2.ts', 1500, 'git')
      await measure(page, 'git diff ts2, 1.5 s hover', diff('code2.ts'), click)
      await step('diffs')
    } finally {
      await releaseFixture(fixture)
    }
  },
}
