import { WorkspaceEditPreviewLoading } from '@/features/editor/components/workspace-edit-preview-loading'
import { Alert, AlertDescription } from '@workspace/ui/components/alert'
import {
  ArrowsClockwiseIcon,
  FileDashedIcon,
  FilePlusIcon,
  FileTextIcon,
  FolderSimpleIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react'
import { Button } from '@workspace/ui/components/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@workspace/ui/components/dialog'
import { EmptyState } from '@workspace/ui/components/empty-state'
import { Spinner } from '@workspace/ui/components/spinner'
import { operationDiffAttachment } from '@/lib/comparisons/diff-attachment'
import { useLayoutEffect, useRef, useState } from 'react'
import type {
  DiffPanePublication,
  DiffPanePublicationEvent,
} from '@/features/editor/state/tab-presentation'
import type { EditorDiffViewMode } from '@/features/editor/utils/language/diff-view-mode'
import { editorQueryKeys } from '@/features/editor/utils/query-keys'
import { editorMutationKeys } from '@/features/editor/utils/mutation-keys'
import { mutationOptions, queryOptions, useQuery } from '@tanstack/react-query'
import { ModuleLoadError } from '@/components/feedback/module-load-error'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'
import { runMutation } from '@/lib/requests/mutations/run'

import { useWorkspaceEditState } from '@/features/editor/hooks/use-workspace-edit-state'
import { useWorkspaceEditService } from '@/features/editor/state/edit/workspace-edit-context'
import type {
  WorkspaceEditPreview,
  WorkspaceEditPreviewRow,
} from '@/features/editor/state/edit/workspace-edit-types'
import { selectWorkspaceEditPreview } from '@/features/editor/utils/document/workspace-edit-dialog-state'
import { useFocusService } from '@/lib/focus/hooks/use-service'
import type { FocusTargetToken } from '@/lib/focus/state/service'

type PreviewEditorModule = typeof import('@/features/editor/components/diff-editor')
const loadPreviewEditor = mutationOptions({
  mutationKey: editorMutationKeys.previewDiffModule,
  scope: { id: 'editor.workspace-edit-preview.module' },
  networkMode: 'always',
  retry: false,
  mutationFn: async () => {
    const cached = resourceQueryClient.getQueryData<PreviewEditorModule>(
      editorQueryKeys.previewDiffModule,
    )
    if (cached) return cached
    return import('@/features/editor/components/diff-editor')
  },
  onSuccess: (module) =>
    resourceQueryClient.setQueryData(editorQueryKeys.previewDiffModule, module),
})
const previewEditorOptions = queryOptions({
  queryKey: editorQueryKeys.previewDiffModule,
  staleTime: 'static',
  gcTime: Infinity,
  structuralSharing: false,
  networkMode: 'always',
  retry: false,
  queryFn: () => runMutation(resourceQueryClient, loadPreviewEditor, undefined),
})

export function WorkspaceEditPreviewDialog() {
  const service = useWorkspaceEditService()
  const state = useWorkspaceEditState(selectWorkspaceEditPreview)
  const focusService = useFocusService()
  const restoreTarget = useRef<FocusTargetToken | null>(null)
  const wasOpen = useRef(false)
  const preparing = state?.phase === 'preparing'
  const awaiting = state?.phase === 'awaiting-confirmation'
  const processing = state?.phase === 'applying'
  const stale = state?.phase === 'stale'
  const partial = state?.phase === 'partial' ? state.partial : null
  const open = state !== null
  const preview = state?.preview
  const mode: EditorDiffViewMode = 'stacked'
  const operationId = preview?.operationId ?? null
  const [presentation, setPresentation] = useState<{
    operationId: string | null
    mode: EditorDiffViewMode
    publications: readonly DiffPanePublication[]
  }>(() => ({ operationId, mode, publications: [] }))
  if (presentation.operationId !== operationId || presentation.mode !== mode) {
    setPresentation({ operationId, mode, publications: [] })
  }
  const notePublication = (event: DiffPanePublicationEvent) => {
    if (!preview) return
    setPresentation((current) => {
      const publications = updateWorkspaceEditPublications(current.publications, event, preview)
      return publications === current.publications ? current : { operationId, mode, publications }
    })
  }
  const previewPresented = Boolean(
    preview && workspaceEditPreviewIsPresented(preview, presentation.publications, mode),
  )
  const editorModule = useQuery(
    {
      ...previewEditorOptions,
      enabled: preview?.rows.some((row) => row.comparison && row.file) ?? false,
    },
    resourceQueryClient,
  )
  const DiffEditor = editorModule.data?.DiffEditor

  useLayoutEffect(() => {
    if (open) return
    const captureRestoreTarget = () => {
      const { currentOwner } = focusService.getSnapshot()
      if (!currentOwner || currentOwner.capabilities.overlay) return
      restoreTarget.current = currentOwner.token
    }
    captureRestoreTarget()
    const unsubscribe = focusService.subscribe(captureRestoreTarget)
    return () => {
      unsubscribe()
    }
  }, [focusService, open])

  useLayoutEffect(() => {
    const closed = wasOpen.current && !open
    wasOpen.current = open
    if (!closed || !restoreTarget.current) return
    if (!focusService.isRegistered(restoreTarget.current)) return
    void focusService.request({ kind: 'target', token: restoreTarget.current }).completion
  }, [focusService, open])

  const close = () => {
    if (awaiting && preview) {
      service.cancelPreview(preview.operationId)
      return
    }
    if (stale || partial) service.dismissResult()
  }

  let title = preview?.label ?? 'Preparing changes'
  let description = 'Review every file this edit changes before applying.'
  if (partial) {
    title = partial.label
    description = 'The edit stopped after a file error. Check the files below.'
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && close()}>
      <DialogContent
        className='flex max-h-[min(760px,calc(100vh-2rem))] w-[min(760px,calc(100vw-2rem))] max-w-none flex-col overflow-hidden sm:max-w-none'
        finalFocus={false}
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {preparing ? <WorkspaceEditPreviewLoading /> : null}

        {partial ? (
          <div className='min-h-0 flex-1 space-y-3 overflow-y-auto pr-1'>
            <Alert variant='warning'>
              <WarningCircleIcon />
              <AlertDescription>
                <span className='font-mono'>{partial.failed.path}</span>: {partial.failed.message}
              </AlertDescription>
            </Alert>
            <div className='text-muted-foreground flex items-center justify-between text-xs'>
              <span className='tabular-nums'>Changed: {partial.appliedPaths.length}</span>
              <span className='tabular-nums'>Untouched: {partial.unattemptedCount}</span>
            </div>
            {partial.appliedPaths.length > 0 ? (
              <ul className='grid gap-1 text-xs'>
                {partial.appliedPaths.map((path) => (
                  <li
                    className='bg-card truncate rounded-lg px-3 py-1.5 font-mono'
                    key={path}
                    title={path}
                  >
                    {path}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {preview ? (
          <div className='min-h-0 flex-1 overflow-y-auto pr-1'>
            <div className='text-muted-foreground mb-3 flex items-center justify-between text-xs'>
              <span className='tabular-nums'>
                {preview.operationCount} {preview.operationCount === 1 ? 'change' : 'changes'}
              </span>
              <span>
                {preview.undoCategory === 'editor' ? 'Undo in this file' : 'Undo across all files'}
              </span>
            </div>

            {preview.annotations.length > 0 ? (
              <div className='bg-warning/10 mb-3 grid gap-1 rounded-lg p-3'>
                {preview.annotations.map((annotation) => (
                  <div className='flex items-start gap-2 text-xs' key={annotation.id}>
                    <WarningCircleIcon className='text-warning mt-0.5 size-(--icon-size-sm) shrink-0' />
                    <span>
                      <span className='font-medium'>{annotation.label}</span>
                      {annotation.description ? ` — ${annotation.description}` : ''}
                      {annotation.needsConfirmation ? ' — check before applying' : ''}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            {preview.rows.length === 0 ? (
              <EmptyState
                align='start'
                description='This edit contains no changes.'
                title='Nothing to change'
              />
            ) : (
              <ol className='grid gap-2'>
                {preview.rows.map((row) => (
                  <li
                    className='bg-card min-w-0 rounded-lg p-3'
                    key={`${row.index}:${row.path}`}
                    title={resourcePathLabel(row)}
                  >
                    <div className='flex min-w-0 items-center gap-2 text-xs'>
                      {rowIcon(row)}
                      <span className='truncate font-medium'>{operationLabel(row)}</span>
                      <span className='text-muted-foreground ml-auto shrink-0'>
                        {row.ignored ? 'No change' : targetLabel(row)}
                      </span>
                    </div>
                    <div className='text-muted-foreground text-2xs mt-1 truncate font-mono'>
                      {resourcePathLabel(row)}
                    </div>
                    {row.comparison && row.file ? (
                      <div className='mt-2 h-52 min-w-0 overflow-hidden'>
                        {DiffEditor ? (
                          <DiffEditor
                            attachment={operationDiffAttachment(row.comparison, row.file)}
                            mode={mode}
                            onPublication={notePublication}
                          />
                        ) : null}
                        {!DiffEditor && editorModule.isError ? (
                          <ModuleLoadError
                            label='the comparison'
                            onRetry={() => void editorModule.refetch()}
                          />
                        ) : null}
                        {!DiffEditor && !editorModule.isError ? (
                          <div className='flex h-full items-center justify-center'>
                            <Spinner size='md' label='Loading comparison' />
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}

            <div className='text-muted-foreground mt-3 grid gap-1 text-xs'>
              <p>
                Open files get the change as unsaved edits. Closed files, and files created, renamed
                or deleted, are saved to disk right away.
              </p>
              {preview.undoCategory === 'workspace' ? (
                <p>To undo it, use Undo multi-file edit.</p>
              ) : null}
            </div>
          </div>
        ) : null}

        {stale ? (
          <Alert variant='warning'>
            <WarningCircleIcon />
            <AlertDescription>
              {state.message ??
                'The files changed after this preview was made. Run the edit again.'}
            </AlertDescription>
          </Alert>
        ) : null}

        {processing ? (
          <div className='text-muted-foreground flex items-center gap-2 text-xs' role='status'>
            <Spinner size='sm' aria-hidden='true' />
            Changing files…
          </div>
        ) : null}

        <DialogFooter>
          <Button disabled={processing} onClick={close} type='button' variant='outline'>
            {stale || partial ? 'Close' : 'Cancel'}
          </Button>
          {partial ? null : (
            <Button
              disabled={!awaiting || processing || !previewPresented}
              onClick={() =>
                awaiting &&
                preview &&
                previewPresented &&
                service.confirmPreview(preview.operationId)
              }
              type='button'
            >
              {processing ? (
                <Spinner aria-hidden='true' data-icon='inline-start' role='presentation' />
              ) : (
                <ArrowsClockwiseIcon data-icon='inline-start' />
              )}
              Make these changes
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function updateWorkspaceEditPublications(
  current: readonly DiffPanePublication[],
  event: DiffPanePublicationEvent,
  preview: WorkspaceEditPreview,
): readonly DiffPanePublication[] {
  const incoming = event.publication
  if (!matchesPreview(incoming, preview)) return current
  if (event.kind === 'withdrawn') {
    const next = current.filter((publication) => publication !== incoming)
    return next.length === current.length ? current : next
  }
  if (current.includes(incoming)) return current
  return current
    .filter(
      (publication) =>
        publication.side !== incoming.side ||
        publication.attachment.file !== incoming.attachment.file,
    )
    .concat([incoming])
}

function targetLabel(row: WorkspaceEditPreviewRow): string {
  if (row.targetKind === 'dirty') return 'Open, has unsaved edits'
  if (row.targetKind === 'open') return 'Open, left unsaved'
  return 'Saved to disk'
}

function operationLabel(row: WorkspaceEditPreviewRow): string {
  if (row.kind === 'text-document') return 'Edit text'
  if (row.kind === 'create') return 'Create file'
  if (row.kind === 'rename') return 'Rename file'
  return 'Delete file'
}

function resourcePathLabel(row: WorkspaceEditPreviewRow): string {
  if (row.fromPath && row.toPath) return `${row.fromPath} → ${row.toPath}`
  return row.path
}

function rowIcon(row: WorkspaceEditPreviewRow) {
  if (row.kind === 'create')
    return <FilePlusIcon className='text-success size-(--icon-size) shrink-0' />
  if (row.kind === 'delete')
    return <FileDashedIcon className='text-destructive size-(--icon-size) shrink-0' />
  if (row.kind === 'rename')
    return <FolderSimpleIcon className='text-info size-(--icon-size) shrink-0' />
  return <FileTextIcon className='text-foreground size-(--icon-size) shrink-0' />
}

function matchesPreview(publication: DiffPanePublication, preview: WorkspaceEditPreview): boolean {
  const attachment = publication.attachment
  if (attachment.kind !== 'operation' || attachment.read.input.operationId !== preview.operationId)
    return false
  return preview.rows.some(
    (row) =>
      row.comparison?.kind === 'ready' &&
      row.comparison === attachment.read &&
      row.comparison.input === attachment.read.input &&
      row.file === attachment.file &&
      attachment.read.input.display === row.file,
  )
}

export function workspaceEditPreviewIsPresented(
  preview: WorkspaceEditPreview,
  publications: readonly DiffPanePublication[],
  mode: EditorDiffViewMode,
): boolean {
  const requiredSides = mode === 'split' ? ['old', 'new'] : ['stacked']
  return preview.rows.every(
    (row) =>
      row.kind !== 'text-document' ||
      requiredSides.every((side) =>
        publications.some(
          (publication) =>
            publication.side === side &&
            publication.attachment.file === row.file &&
            matchesPreview(publication, preview),
        ),
      ),
  )
}
