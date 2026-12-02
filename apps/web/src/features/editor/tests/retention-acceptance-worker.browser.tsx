import { expect, test, vi } from 'vitest'
import { commands } from 'vitest/browser'
import { activeEditorTab } from '@/lib/documents/utils/groups'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { ensureFileSnapshotQuery } from '@/lib/files/file-snapshot-query-cache'
import { previewEditorTheme } from '@/features/editor/state/color-theme-store'
import { installEditorPerformanceTraceFromUrl } from '@/features/editor/state/performance-recording'
import { mountRetentionAcceptanceApp } from '../../../../test/factories/retention-acceptance-app'
import {
  assertRetentionAcceptancePaint,
  awaitRetentionAcceptanceReady,
  captureRetentionAcceptancePaint,
  retentionAcceptanceReference,
  retentionAcceptanceSubject,
} from '../../../../test/factories/retention-acceptance-paint'
import { holdRetentionAcceptanceWorkerReply } from '../../../../test/factories/retention-acceptance-worker-reply'

const path = filesystemPath('repo/src/editor-tab-a.ts')

test.for(['dark-plus', 'tree-sitter-dark'] as const)(
  '$0 held real response across edit preserves typing and current ready output',
  { timeout: 30_000 },
  async (theme, context) => {
    vi.stubEnv('OBSERVABILITY_ENABLED', 'true')
    const originalUrl = location.href
    const tracedUrl = new URL(originalUrl)
    tracedUrl.searchParams.set('editorPerfTrace', '1')
    history.replaceState(null, '', tracedUrl)
    installEditorPerformanceTraceFromUrl()
    context.onTestFinished(() => {
      history.replaceState(null, '', originalUrl)
      installEditorPerformanceTraceFromUrl()
      vi.unstubAllEnvs()
    })
    const gate = holdRetentionAcceptanceWorkerReply()
    const app = await mountRetentionAcceptanceApp()
    if (theme !== 'dark-plus') {
      previewEditorTheme('dark', theme)
      await expect.poll(() => app.read().theme.appliedThemeId).toBe(theme)
    }
    await ensureFileSnapshotQuery(app.queryClient, path)
    expect(await app.read().commands.openFileSurface(path)).toMatchObject({ status: 'applied' })
    await awaitRetentionAcceptanceReady(app, path)
    const tab = activeEditorTab(app.read().workspace.getState().workbenchPanels.editorGroups)
    expect(tab).not.toBeNull()
    if (!tab) return
    const controller = app.read().ui.getState().controllersByTabId.get(tab.id)
    expect(controller).toBeDefined()
    if (!controller) return
    const initial = retentionAcceptanceReference(app, path)
    assertRetentionAcceptancePaint(
      captureRetentionAcceptancePaint(app, path, tab.id),
      initial,
      path,
    )
    gate.arm('edit', 'tree-sitter')
    controller.commands.edit({ from: 0, to: 0, text: '// held worker revision\n' })
    try {
      await expect.poll(() => gate.held().length).toBe(1)
    } finally {
      await context.annotate(
        JSON.stringify({
          theme,
          requests: gate.requests(),
          marks: performance.getEntriesByName('editor.worker.request').map((entry) => ({
            name: entry.name,
            startTime: entry.startTime,
            duration: entry.duration,
            detail: entry instanceof PerformanceMark ? entry.detail : null,
          })),
        }),
        'retention-acceptance-worker-gate-calibration',
      )
    }
    await context.annotate(
      JSON.stringify({ theme, initial, held: gate.held() }),
      'retention-acceptance-held-real-response',
    )
    const document = retentionAcceptanceSubject(app, path).document
    const observations: {
      readonly status: string | null
      readonly sourceRevision: number
      readonly snapshotRevision: number | null
      readonly sample: ReturnType<typeof captureRetentionAcceptancePaint>
    }[] = []
    let currentReference: ReturnType<typeof retentionAcceptanceReference> | null = null
    let finalSample: ReturnType<typeof captureRetentionAcceptancePaint> | null = null
    let recording = true
    let frameHandle = 0
    const record = () => {
      if (!recording) return
      const snapshot = controller.getSnapshot()
      observations.push({
        status: snapshot?.syntaxStatus ?? null,
        sourceRevision: document.buffer.getRevision(),
        snapshotRevision: snapshot?.documentSyncPoint.revision ?? null,
        sample: captureRetentionAcceptancePaint(app, path, tab.id),
      })
      frameHandle = requestAnimationFrame(record)
    }
    frameHandle = requestAnimationFrame(record)
    try {
      controller.commands.setSelection(0)
      controller.commands.focus()
      const before = document.buffer.materializeFullText()
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      expect(observations.length).toBeGreaterThan(0)
      expect(observations.at(-1)?.sourceRevision).toBe(document.buffer.getRevision())
      await commands.proofKeyPress({ key: 'x' })
      expect(document.buffer.materializeFullText()).toBe('x' + before)
      const revision = document.buffer.getRevision()
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      expect(gate.held()).toHaveLength(1)
      gate.release()
      await awaitRetentionAcceptanceReady(app, path)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      const current = retentionAcceptanceReference(app, path)
      currentReference = current
      expect(current.identity.revision).toBe(revision)
      for (const observation of observations.filter((entry) => entry.status === 'ready'))
        expect(observation.snapshotRevision).toBe(observation.sourceRevision)
      const ready = observations.filter(
        (observation) =>
          observation.status === 'ready' &&
          observation.sample.installed.initialHighlightStatus === 'painted' &&
          observation.sourceRevision === revision,
      )
      expect(ready.length).toBeGreaterThan(0)
      for (const observation of ready) {
        expect(observation.snapshotRevision).toBe(revision)
        assertRetentionAcceptancePaint(observation.sample, current, path)
      }
      finalSample = captureRetentionAcceptancePaint(app, path, tab.id)
      assertRetentionAcceptancePaint(finalSample, current, path)
      if (typeof commands.retentionAcceptanceScreenshot === 'function')
        await commands.retentionAcceptanceScreenshot(`held-edit-${theme}`)
    } finally {
      recording = false
      cancelAnimationFrame(frameHandle)
      gate.release()
      await context.annotate(
        JSON.stringify({ theme, current: currentReference, finalSample, observations }),
        'retention-acceptance-worker-raw-frames',
      )
    }
  },
)

declare module 'vitest/browser' {
  interface BrowserCommands {
    proofKeyPress: (input: { readonly key: string }) => Promise<void>
  }
}

declare module 'vitest/browser' {
  interface BrowserCommands {
    retentionAcceptanceScreenshot(label: string): Promise<string>
  }
}
