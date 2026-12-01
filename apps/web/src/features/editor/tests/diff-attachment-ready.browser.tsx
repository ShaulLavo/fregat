import { expect, test } from 'vitest'
import { activeEditorTab, allEditorGroups } from '@/lib/documents/utils/groups'
import { fileDocumentKey, fileResource, filesystemPath } from '@/lib/documents/utils/identity'
import { documentTab } from '@/lib/documents/utils/tabs'
import { activeEnvironmentId } from '@/lib/environments/state/domain'
import { readSettingsMirror } from '@/lib/application/settings-boot-mirror'
import { settingsDocumentKey } from '@/lib/settings-owner/state/owner-registry'
import { projectSettings } from '@workspace/client-core/settings/projection'
import { settingsIntentStore } from '@workspace/client-core/settings/intent-store'
import type { SettingsSnapshot } from '@workspace/contracts'
import { ensureFileSnapshotQuery } from '@/lib/files/file-snapshot-query-cache'
import {
  awaitEditorSyntaxWorkerIdleFences,
  EDITOR_THEME_SOURCE,
} from '@/features/editor/state/language/syntax-highlighting'
import { diffAttachmentSubject } from '@/lib/comparisons/diff-attachment'
import { diffPresentationDocumentId } from '@/features/editor/state/diff-presentation'
import { savedDiffAttachment } from '@/features/editor/utils/attachment-presentation'
import { projectDiffSyntaxTokens } from '@singapore-editor/diff'
import { createEditorBufferSession } from '@singapore-editor/core'
import { mountRetentionAcceptanceApp } from '../../../../test/factories/retention-acceptance-app'
import type { RetentionAcceptanceApp } from '../../../../test/factories/retention-acceptance-app'
import { settingsSnapshot } from '../../../../test/factories/settings'
import {
  awaitRetentionAcceptanceReady,
  configureRetentionAcceptanceSyntax,
  type RetentionAcceptanceReadyDiagnostics,
  retentionAcceptanceSubject,
} from '../../../../test/factories/retention-acceptance-paint'
import {
  observeDiffEditors,
  observeDiffSyntaxLoans,
  captureDiffSnapshot,
} from '../../../../test/factories/diff-attachment'

const path = filesystemPath('repo/src/editor-tab-a.ts')

function liveReadinessObservation(app: RetentionAcceptanceApp) {
  const subject = retentionAcceptanceSubject(app, path)
  const settings = app.queryClient.getQueryData<SettingsSnapshot>(
    settingsDocumentKey(app.queryClient),
  )
  const projection = settings
    ? projectSettings(
        settings,
        settingsIntentStore
          .getState()
          .active.filter((entry) => entry.patch.owner === app.queryClient),
      )
    : null
  return {
    at: performance.now(),
    bootMirrorEnabled: readSettingsMirror()['editor.syntaxHighlighting.enabled'],
    confirmedQueryEnabled: settings?.values['editor.syntaxHighlighting.enabled'],
    projectedQueryEnabled: projection?.values['editor.syntaxHighlighting.enabled'],
    pendingSettingsIntents: settingsIntentStore
      .getState()
      .active.filter((entry) => entry.patch.owner === app.queryClient)
      .map((entry) => ({
        target: entry.patch.request.target,
        operations: entry.patch.request.operations.map((operation) => operation.kind),
      })),
    configuration: subject.configuration,
    currentRevision: subject.document.buffer.getRevision(),
    currentText: subject.document.buffer.materializeFullText(),
    analysis: subject.document.analysis.inspectRetention(),
    documentId: subject.document.analysis.documentId,
    theme: {
      selected: app.read().theme.selectedThemeId,
      applied: app.read().theme.appliedThemeId,
      hash: app.read().theme.appliedThemeContentHash,
    },
    controllers: Array.from(app.read().ui.getState().controllersByTabId, ([tab, controller]) => {
      const snapshot = controller.getSnapshot()
      return {
        tab,
        documentId: snapshot?.documentId,
        revision: snapshot?.documentSyncPoint.revision,
        syntax: snapshot?.syntaxStatus,
        initial: snapshot?.initialHighlightStatus,
        paintAvailable: snapshot ? snapshot.paintLayers !== null : false,
        textVersion: snapshot?.textVersion,
        tokenCount: snapshot?.tokens.length,
      }
    }),
  }
}

declare module 'vitest' {
  interface TaskMeta {
    attachment200?: unknown
  }
}

test(
  'actual Saved attachments share compatible 197 loans and deliver exact finalized 198 projection paint',
  { timeout: 30_000 },
  async (context) => {
    const app = await mountRetentionAcceptanceApp()
    await configureRetentionAcceptanceSyntax(app, true)
    const saved = await ensureFileSnapshotQuery(app.queryClient, path)
    expect(await app.read().commands.openFileSurface(path)).toMatchObject({ status: 'applied' })
    await awaitRetentionAcceptanceReady(app, path)
    const document = retentionAcceptanceSubject(app, path).document
    const liveTab = activeEditorTab(app.read().workspace.getState().workbenchPanels.editorGroups)!
    const live = app.read().ui.getState().controllersByTabId.get(liveTab.id)!
    const before = live.materializeFullText()
    live.commands.edit({
      from: 0,
      to: before.length,
      text: before.replace('real browser', 'changed browser'),
    })
    await awaitRetentionAcceptanceReady(app, path)
    const loans = observeDiffSyntaxLoans()
    const observed = observeDiffEditors()
    const source = app
      .read()
      .documents.getState()
      .acquireSavedComparison({
        scope: { rootPath: app.rootPath, environmentId: activeEnvironmentId() },
        saved,
        signal: new AbortController().signal,
      })
    const preparedRead = source.read()
    if (preparedRead.kind !== 'ready') throw new RangeError('Actual prepared Saved source required')
    expect(
      await loans.service.prepareDiff(savedDiffAttachment(preparedRead).file, EDITOR_THEME_SOURCE),
    ).toBe(true)
    source.release()
    expect(
      await app
        .read()
        .commands.openTabContent(documentTab({ kind: 'compare-saved', file: fileResource(path) })),
    ).toMatchObject({ status: 'applied' })
    const tab = activeEditorTab(app.read().workspace.getState().workbenchPanels.editorGroups)!
    await expect
      .poll(() => app.container.querySelector('.editor-diff-pane')?.getAttribute('data-syntax'))
      .toBe('ready')
    await awaitEditorSyntaxWorkerIdleFences()
    const read = app.read().documents.getState().savedComparisonTabs.get(tab.id)?.read()
    if (read?.kind !== 'ready') throw new RangeError('Actual Saved attachment required')
    expect(read.live.buffer).toBe(document.buffer)
    expect(read.live.analysis).toBe(document.analysis)
    expect(read.live.revision).toBe(document.buffer.getRevision())
    const attachment = savedDiffAttachment(read)
    const pane = app
      .read()
      .ui.getState()
      .tabPresentation.get(tab.id)
      .diffPanes.stacked.plugin!.getPaneProjection('modified')!
    await expect.poll(() => observed.read('stacked').delivered?.paintLayers).not.toBeNull()
    const installed = observed.read('stacked').delivered!
    const visible = installed.toVisibleSnapshot()!.toJSON()
    expect(diffPresentationDocumentId(observed.read('stacked').editor)).toBe(
      `projection:diff:${diffAttachmentSubject(attachment).key}:stacked`,
    )
    expect(installed.textSnapshot.readRange(0, installed.textSnapshot.length)).toBe(pane.text)
    expect(installed.textSnapshot.readRange(0, installed.textSnapshot.length)).toContain(
      'changed browser',
    )
    expect(installed.tokens.toTokens()).toEqual(pane.tokens)
    expect(installed.languageId).toBeNull()
    expect(installed.theme).toEqual(app.read().theme.editorTheme)
    expect(visible.textVersion).toBe(installed.textVersion)
    expect(
      visible.rows.flatMap((row) => row.chunks.flatMap((chunk) => chunk.runs)),
    ).not.toHaveLength(0)
    expect(visible.gutterLayout.lanes).not.toHaveLength(0)
    expect(
      visible.paintLayers.find((layer) => layer.id === 'diff-inline-stacked')?.rectangles.length,
    ).toBeGreaterThan(0)
    const firstLoan = loans.loans.find((loan) => !loan.released && loan.side === 'stacked')!
    expect(firstLoan.backend.kind).toBe('highlighter')
    expect(firstLoan.theme).toEqual({ format: 'vscode', id: 'dark-plus' })
    expect(firstLoan.readers).toHaveLength(2)
    expect(firstLoan.readers?.every((reader) => reader.tokens.length > 0)).toBe(true)
    const contentRows = pane.rows.filter(
      (row) => row.oldLineNumber !== undefined || row.newLineNumber !== undefined,
    )
    expect(installed.tokens.toTokens()).toEqual(
      projectDiffSyntaxTokens({
        rows: contentRows,
        side: 'stacked',
        sources: firstLoan.readers!,
      }),
    )
    expect(observed.installations[0]?.request.tokens?.length).toBeGreaterThan(0)
    const evidence = {
      source: {
        scope: read.scope,
        key: read.live.key,
        revision: read.live.revision,
        savedVersion: read.saved.snapshot.version,
      },
      installed: captureDiffSnapshot(installed),
      visible,
      firstTokens: observed.installations[0]?.request.tokens,
      service: loans.service.inspect(),
      configuration: {
        backend: firstLoan.backend.kind,
        language: firstLoan.file.languageId,
        path: firstLoan.file.path,
        theme: firstLoan.theme,
        themeId: app.read().theme.appliedThemeId,
        themeContentHash: app.read().theme.appliedThemeContentHash,
      },
    }
    context.task.meta.attachment200 = evidence
    await context.annotate(JSON.stringify(evidence), 'attachment200-finalized-paint')

    const groups = app.read().workspace.getState().workbenchPanels.editorGroups
    expect(
      await app.read().commands.placeTab({
        tabId: tab.id,
        mode: 'copy',
        target: { kind: 'edge', groupId: groups.activeGroupId, edge: 'right' },
      }),
    ).toMatchObject({ status: 'applied' })
    await expect.poll(() => loans.service.inspect().diffs.borrowed).toBe(4)
    await expect.poll(() => loans.loans.filter((loan) => !loan.released).length).toBe(2)
    const activeLoans = loans.loans.filter((loan) => !loan.released)
    expect(activeLoans[0]!.readers?.[0]).not.toBe(activeLoans[1]!.readers?.[0])
    expect(activeLoans[0]!.readers?.[0]?.tokens).toBe(activeLoans[1]!.readers?.[0]?.tokens)
    expect(activeLoans[0]!.readers?.[1]?.tokens).toBe(activeLoans[1]!.readers?.[1]?.tokens)
    const tabs = allEditorGroups(
      app.read().workspace.getState().workbenchPanels.editorGroups,
    ).flatMap((group) => group.tabs)
    const copied = tabs.find(
      (candidate) =>
        candidate.id !== tab.id &&
        candidate.content.kind === 'document' &&
        candidate.content.document.kind === 'compare-saved',
    )!
    expect(await app.read().commands.closeTab(copied.id)).toMatchObject({ status: 'applied' })
    await expect.poll(() => loans.service.inspect().diffs.borrowed).toBe(2)
    expect(
      app.read().documents.getState().getLiveEditorDocument(fileDocumentKey(path))?.buffer,
    ).toBe(document.buffer)
  },
)

test.for(['resolve', 'reject'] as const)(
  '$0 of real old-source readers cannot replace current theme/backend paint',
  { timeout: 30_000 },
  async (outcome, context) => {
    const app = await mountRetentionAcceptanceApp()
    await configureRetentionAcceptanceSyntax(app, true)
    await ensureFileSnapshotQuery(app.queryClient, path)
    expect(await app.read().commands.openFileSurface(path)).toMatchObject({ status: 'applied' })
    const phases: unknown[] = []
    const waitForLive = async (phase: 'opened' | 'edited') => {
      const diagnostics: RetentionAcceptanceReadyDiagnostics = {}
      phases.push({ phase, event: 'start', observation: liveReadinessObservation(app) })
      try {
        await awaitRetentionAcceptanceReady(app, path, diagnostics)
        phases.push({ phase, event: 'ready', observation: liveReadinessObservation(app) })
      } catch (error) {
        try {
          phases.push({
            phase,
            event: 'failed',
            lastPoll: diagnostics.last,
            observation: liveReadinessObservation(app),
          })
          context.task.meta.attachment200 = { outcome, phases }
          await context.annotate(
            JSON.stringify({ outcome, phases }),
            'actual-initial-live-readiness-failure',
          )
        } catch {
          context.task.meta.attachment200 = {
            outcome,
            phases,
            failedPhase: phase,
            lastPoll: diagnostics.last,
            diagnosticCaptureFailed: true,
          }
        }
        throw error
      }
    }
    await waitForLive('opened')
    const document = retentionAcceptanceSubject(app, path).document
    const liveTab = activeEditorTab(app.read().workspace.getState().workbenchPanels.editorGroups)!
    const live = app.read().ui.getState().controllersByTabId.get(liveTab.id)!
    live.commands.edit({ from: 0, to: 0, text: 'export const oldLoan = 10\n' })
    await waitForLive('edited')
    const loans = observeDiffSyntaxLoans()
    const observed = observeDiffEditors()
    loans.holdNext()
    expect(
      await app
        .read()
        .commands.openTabContent(documentTab({ kind: 'compare-saved', file: fileResource(path) })),
    ).toMatchObject({ status: 'applied' })
    await expect.poll(() => loans.holds[0]?.readers?.length).toBe(2)
    expect(app.container.querySelector('.editor-diff-pane')?.getAttribute('data-syntax')).toBe(
      'pending',
    )
    const held = loans.holds[0]!
    const oldReaders = held.readers!
    const editing = createEditorBufferSession(document.buffer)
    editing.setSelection(0, 'export const oldLoan = 10\n'.length)
    editing.applyText('export const currentLoan = 20\n')
    const key = settingsDocumentKey(app.queryClient)
    const cachedSettings = app.queryClient.getQueryData<SettingsSnapshot>(key)
    app.queryClient.setQueryData(
      key,
      settingsSnapshot({
        epoch: cachedSettings?.serverVersion.epoch,
        sequence: (cachedSettings?.serverVersion.sequence ?? 0) + 1,
        values: {
          'editor.syntaxHighlighting.enabled': true,
          'editor.codeTheme.dark': 'tree-sitter-dark',
        },
      }),
    )
    await expect.poll(() => app.read().theme.appliedThemeId).toBe('tree-sitter-dark')
    await expect
      .poll(() => app.container.querySelector('.editor-diff-pane')?.getAttribute('data-syntax'))
      .toBe('ready')
    const current = observed.read('stacked')
    const text = current.editor.materializeFullText()
    expect(text).toContain('currentLoan')
    expect(text).not.toContain('oldLoan')
    const currentTokens = current.delivered!.tokens.toTokens()
    expect(current.delivered!.theme).toEqual(app.read().theme.editorTheme)
    if (outcome === 'resolve') held.completion.resolve()
    else held.completion.reject(new RangeError('Controlled old reader refusal'))
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    expect(observed.read('stacked').editor.materializeFullText()).toBe(text)
    expect(observed.read('stacked').delivered!.tokens.toTokens()).toEqual(currentTokens)
    expect(observed.read('stacked').delivered!.theme).toEqual(app.read().theme.editorTheme)
    expect(loans.loans.find((loan) => !loan.released)?.backend.kind).toBe('tree-sitter')
    expect(document.buffer.materializeFullText()).toContain('currentLoan')
    const evidence = {
      outcome,
      phases,
      oldReaderCount: oldReaders.length,
      currentText: text,
      installed: captureDiffSnapshot(observed.read('stacked').delivered!),
      service: loans.service.inspect(),
    }
    context.task.meta.attachment200 = evidence
    await context.annotate(JSON.stringify(evidence), 'attachment200-stale-real-readers')
  },
)
