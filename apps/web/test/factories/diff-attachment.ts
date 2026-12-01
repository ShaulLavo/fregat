import {
  createDiffEditorOptions,
  createDiffPlugin,
  type DiffPaneElements,
  type DiffPaneProjection,
  type DiffProjection,
  type DiffSplitLayout,
} from '@singapore-editor/diff/editor'
import {
  createDiffRegionStore,
  type DiffFile,
  type DiffGutterSide,
  type DiffRenderRow,
  type DiffSyntaxSourceReader,
} from '@singapore-editor/diff'
import type { EditorToken } from '@singapore-editor/core'
import { highlightingService } from '@/lib/content/highlighting/state/service'
import type { DiffAttachment } from '@/lib/comparisons/diff-attachment'
import { Editor } from '@singapore-editor/dom'
import type { EditorViewSnapshot, EditorViewContributionContext } from '@singapore-editor/dom'
import {
  bindDiffPlugin,
  createDiffPresentationBinding,
  diffPresentationDocumentId,
  subscribeDiffPresentationInstalls,
} from '@/features/editor/state/diff-presentation'
import {
  createTabPresentation,
  type DiffPanePresentation,
  type DiffPanePublicationSink,
} from '@/features/editor/state/tab-presentation'
import { onTestFinished, vi } from 'vitest'

export function projectionControl(
  file: DiffFile,
  subject = file.path,
  revision = 'initial',
): DiffAttachment {
  return { kind: 'projection-control', subject, revision, file }
}

export function observeDiffEditors() {
  const installations: {
    readonly editor: Editor
    readonly request: {
      readonly documentId: string
      readonly tokens: readonly EditorToken[]
    }
  }[] = []
  const mounted: {
    editor: Editor
    context: EditorViewContributionContext | null
    delivered: EditorViewSnapshot | null
  }[] = []
  const editors = new Map<
    DiffGutterSide,
    {
      editor: Editor
      context: EditorViewContributionContext | null
      delivered: EditorViewSnapshot | null
    }
  >()
  const stop = subscribeDiffPresentationInstalls(({ editor, side, documentId, tokens }) => {
    installations.push({ editor, request: { documentId, tokens } })
    if (editors.get(side)?.editor === editor) return
    const entry: {
      editor: Editor
      context: EditorViewContributionContext | null
      delivered: EditorViewSnapshot | null
    } = {
      editor,
      context: null,
      delivered: null,
    }
    editors.set(side, entry)
    mounted.push(entry)
    editor.addPlugin({
      name: 'diff-editor-observer',
      activate: (owner) =>
        owner.registerViewContribution({
          createContribution(context) {
            entry.context = context
            return {
              update(snapshot) {
                entry.delivered = snapshot
              },
              dispose() {
                entry.context = null
                entry.delivered = null
              },
            }
          },
        }),
    })
  })
  onTestFinished(() => stop())
  return {
    installations,
    all() {
      return mounted.filter((entry) => entry.context !== null)
    },
    read(side: DiffGutterSide) {
      const entry = editors.get(side)
      if (!entry?.context) throw new RangeError('Actual diff editor observer is unavailable')
      return {
        editor: entry.editor,
        snapshot: entry.context.getSnapshot(),
        delivered: entry.delivered,
      }
    },
  }
}

export function captureDiffSnapshot(snapshot: EditorViewSnapshot) {
  return {
    documentId: snapshot.documentId,
    languageId: snapshot.languageId,
    text: snapshot.textSnapshot.readRange(0, snapshot.textSnapshot.length),
    textVersion: snapshot.textVersion,
    syncPoint: snapshot.documentSyncPoint,
    tokens: snapshot.tokens.toTokens(),
    theme: snapshot.theme,
    syntaxStatus: snapshot.syntaxStatus,
    initialHighlightStatus: snapshot.initialHighlightStatus,
    visible: snapshot.toVisibleSnapshot()?.toJSON() ?? null,
  }
}

export function observeDiffSyntaxLoans() {
  const service = highlightingService()
  const loans: {
    readonly file: DiffFile
    readonly side: DiffGutterSide
    readonly backend: ReturnType<typeof service.documentBackend>
    readonly theme: ReturnType<Parameters<typeof service.borrowDiffSyntax>[0]['current']>
    readers: readonly DiffSyntaxSourceReader[] | null
    failed: boolean
    released: boolean
  }[] = []
  const holds: {
    readers: readonly DiffSyntaxSourceReader[] | null
    readonly completion: ReturnType<typeof Promise.withResolvers<void>>
  }[] = []
  let holdNext = false
  const borrowDiffSyntax = service.borrowDiffSyntax
  const observed = vi.spyOn(service, 'borrowDiffSyntax').mockImplementation((theme) => {
    const actualBorrow = borrowDiffSyntax.call(service, theme)
    return (request) => {
      const loan: (typeof loans)[number] = {
        file: request.file,
        side: request.side,
        backend: service.documentBackend(theme),
        theme: theme.current(),
        readers: null,
        failed: false,
        released: false,
      }
      loans.push(loan)
      const held: (typeof holds)[number] | null = holdNext
        ? { readers: null, completion: Promise.withResolvers<void>() }
        : null
      holdNext = false
      if (held) holds.push(held)
      request.signal.addEventListener(
        'abort',
        () => {
          loan.released = true
        },
        { once: true },
      )
      const prepared = actualBorrow(request)
      if (!prepared) return null
      if (!held) {
        if (prepared instanceof Promise) {
          return prepared.then(
            (readers) => {
              loan.readers = readers
              return readers
            },
            (error) => {
              loan.failed = true
              throw error
            },
          )
        }
        loan.readers = prepared
        return prepared
      }
      return Promise.resolve(prepared).then(async (readers) => {
        loan.readers = readers
        held.readers = readers
        await held.completion.promise
        return readers
      })
    }
  })
  onTestFinished(() => {
    for (const held of holds) held.completion.resolve()
    observed.mockRestore()
  })
  return {
    loans,
    holds,
    holdNext: () => {
      holdNext = true
    },
    service,
  }
}

function bufferRowOffset(rows: readonly DiffRenderRow[], targetIndex: number): number {
  let offset = 0
  for (let index = 0; index < targetIndex; index += 1) {
    const row = rows[index]!
    if (row.oldLineNumber !== undefined || row.newLineNumber !== undefined) {
      offset += row.text.length + 1
    }
  }
  return offset
}

export function mountDiffProjectionControl(
  initial: DiffAttachment,
  side: DiffGutterSide = 'stacked',
  presentation: DiffPanePresentation = createTabPresentation().diffPanes[side],
  onPublication?: DiffPanePublicationSink,
) {
  const host = document.createElement('div')
  document.body.append(host)
  const auxHost = side === 'stacked' ? null : document.createElement('div')
  if (auxHost) {
    auxHost.style.display = 'none'
    document.body.append(auxHost)
  }
  const regions = createDiffRegionStore()
  const binding = createDiffPresentationBinding(presentation, side, onPublication)
  const configuration = {
    backend: { kind: 'tree-sitter' as const, provider: null },
    theme: null,
    enabled: false,
  }
  let current = initial
  let context: EditorViewContributionContext | null = null
  let delivered: EditorViewSnapshot | null = null
  let targetEditor: Editor | null = null

  const observerPlugin = {
    name: 'diff-control-observer',
    activate: (owner: Parameters<typeof binding.plugin.activate>[0]) =>
      owner.registerViewContribution({
        createContribution(view) {
          context = view
          return {
            update(snapshot) {
              delivered = snapshot
            },
            dispose() {
              context = null
              delivered = null
            },
          }
        },
      }),
  }

  function paneProjectionFrom(projection: DiffProjection | null): DiffPaneProjection | null {
    if (!projection) return null
    return side === 'old' ? projection.original : projection.modified
  }

  let reconcileReady = false
  function reconcileFrom(projection: DiffProjection | null) {
    if (!reconcileReady || !targetEditor) return
    const pane = paneProjectionFrom(projection)
    if (pane) binding.reconcile(targetEditor, current, pane, configuration)
  }

  const splitLayout: DiffSplitLayout | undefined =
    side === 'stacked'
      ? undefined
      : {
          renderPanes(elements: DiffPaneElements) {
            if (side === 'old') {
              host.append(elements.original)
              auxHost?.append(elements.modified)
            } else {
              auxHost?.append(elements.original)
              host.append(elements.modified)
            }
          },
          paneOptions:
            side === 'old'
              ? { original: { plugins: [binding.plugin, observerPlugin] } }
              : undefined,
        }

  const makeOptions = (attachment: DiffAttachment) => ({
    source: { kind: 'patch' as const, file: attachment.file },
    mode: side === 'stacked' ? ('unified' as const) : ('split' as const),
    regions,
    syntaxHighlight: false,
    splitLayout,
    onProjectionChange: (projection: DiffProjection) => reconcileFrom(projection),
  })

  const plugin = createDiffPlugin(makeOptions(initial))
  const releasePlugin = bindDiffPlugin(presentation, plugin)

  const mountRoot = side === 'old' ? auxHost! : host
  const primaryEditor = new Editor(mountRoot, {
    ...createDiffEditorOptions(),
    plugins: side === 'old' ? [plugin] : [plugin, binding.plugin, observerPlugin],
  })
  targetEditor = side === 'old' ? plugin.originalEditor! : primaryEditor
  reconcileReady = true

  function currentProjection(): DiffPaneProjection {
    const pane = paneProjectionFrom(plugin.getProjection())
    if (!pane) throw new RangeError('Diff control projection is missing')
    return pane
  }

  function publish(attachment: DiffAttachment) {
    current = attachment
    plugin.configure(makeOptions(attachment))
    reconcileFrom(plugin.getProjection())
  }
  reconcileFrom(plugin.getProjection())

  onTestFinished(() => {
    releasePlugin()
    binding.detach()
    primaryEditor.dispose()
    host.remove()
    auxHost?.remove()
  })

  const editor = targetEditor
  return {
    host,
    editor,
    plugin,
    regions,
    presentation,
    publish,
    binding,
    documentId: () => diffPresentationDocumentId(editor),
    rows: () => currentProjection().rows,
    tokens: () => currentProjection().tokens,
    snapshot() {
      if (!context) throw new RangeError('Diff control view is missing')
      return context.getSnapshot()
    },
    delivered() {
      return delivered
    },
    context() {
      if (!context) throw new RangeError('Diff control view is missing')
      return context
    },
    offset(line: number, sourceSide: 'old' | 'new' = 'new') {
      const rows = currentProjection().rows
      const row = rows.findIndex(
        (entry) => (sourceSide === 'old' ? entry.oldLineNumber : entry.newLineNumber) === line,
      )
      if (row < 0) throw new RangeError('Diff control source line is hidden')
      return bufferRowOffset(rows, row)
    },
  }
}
