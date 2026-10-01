import { expect, test } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchChromium } from '../chromium'
import type { BrowserCandidate } from '../browser'

async function startupFixture(mode: string) {
  const root = await mkdtemp(
    path.join(existsSync('/work/tmp') ? '/work/tmp' : tmpdir(), 'polaron-startup-'),
  )
  const candidate: BrowserCandidate = {
    kind: 'chromium',
    executable: process.execPath,
    args: [path.join(import.meta.dirname, 'fixtures/browser.mjs'), mode, path.join(root, 'pid')],
    confinement: 'none',
    source: 'setting',
    family: 'fixture',
  }
  const launch = () =>
    launchChromium({
      candidate,
      stateHome: root,
      home: root,
      url: 'http://localhost:123/',
      onOpen: () => {},
      onFailure: () => {},
    })
  return { launch, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test.each(['slow-version', 'slow-attach'])(
  'a browser still loading past the idle window during %s is owned once it answers',
  async (mode) => {
    const f = await startupFixture(mode)
    try {
      const window = await f.launch()
      expect(window.kind).toBe('owned')
      if (window.kind === 'owned') await window.close()
    } finally {
      await f.cleanup()
    }
  },
  15_000,
)
