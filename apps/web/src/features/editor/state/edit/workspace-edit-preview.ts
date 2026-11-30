import type { WorkspaceEditOperation } from '@singapore-editor/lsp-plugin/workspace-edit'
import { createDocumentTextSnapshot } from '@singapore-editor/core/document'
import { createTextDiff } from '@singapore-editor/diff'
import { languageIdForFilePath } from '@/lib/files/file-language'
import { operationComparisonSubject } from '@/lib/comparisons/snapshot-comparison'
import type { OperationComparisonInput } from '@/lib/comparisons/snapshot-comparison'
import type {
  WorkspaceEditPreviewRow,
  WorkspaceEditPreview,
  WorkspaceEditApplicationRequest,
  ResolvedTextOperation,
  ResolvedOperation,
  PreparedWorkspaceEdit,
} from '@/features/editor/state/edit/workspace-edit-types'
import { preparedSegment } from '@/features/editor/state/edit/workspace-edit-plan'

export function workspaceEditPreview(
  operationId: string,
  request: WorkspaceEditApplicationRequest,
  operations: readonly ResolvedOperation[],
  undoCategory: WorkspaceEditPreview['undoCategory'],
): WorkspaceEditPreview {
  return Object.freeze({
    annotations: Object.freeze(
      Array.from(request.plan.annotations, ([id, annotation]) =>
        Object.freeze({ id, ...annotation }),
      ),
    ),
    label: request.label,
    operationCount: operations.length,
    operationId,
    rows: Object.freeze(
      operations.map((operation) => Object.freeze(workspaceEditPreviewRow(operation))),
    ),
    undoCategory,
  })
}

function workspaceEditPreviewRow(resolved: ResolvedOperation): WorkspaceEditPreviewRow {
  const annotationIds = Object.freeze(operationAnnotationIds(resolved.operation))
  if (resolved.kind === 'text') {
    const segment = preparedSegment(resolved)
    return {
      comparison: null,
      file: null,
      annotationIds,
      ignored: segment?.logicalRevisionCount === 0,
      index: resolved.index,
      kind: resolved.operation.kind,
      path: resolved.path,
      targetKind: resolved.target.kind,
    }
  }
  return {
    comparison: null,
    file: null,
    annotationIds,
    ...(resolved.fromPath ? { fromPath: resolved.fromPath } : {}),
    ignored: resolved.ignored,
    index: resolved.index,
    kind: resolved.operation.kind,
    path: resolved.path,
    ...(resolved.toPath ? { toPath: resolved.toPath } : {}),
  }
}

export function operationComparisonInput(
  prepared: PreparedWorkspaceEdit,
  resolved: ResolvedTextOperation,
  environmentId: import('@workspace/contracts').EnvironmentId,
): OperationComparisonInput | null {
  const segment = preparedSegment(resolved)
  if (!segment) return null
  const old = createDocumentTextSnapshot(segment.snapshotBefore)
  const next = createDocumentTextSnapshot(segment.snapshotAfter)
  const path = resolved.path
  const languageId = languageIdForFilePath(path)
  const input: Omit<OperationComparisonInput, 'subject'> = {
    kind: 'operation',
    scope: { environmentId, rootPath: prepared.root.path },
    root: {
      generation: prepared.root.generation,
      path: prepared.root.path,
      uriPath: prepared.root.uriPath ?? prepared.root.path,
      workspacePath: prepared.root.workspacePath ?? prepared.root.path,
    },
    operationId: prepared.operationId,
    operationIndex: resolved.index,
    path,
    segment,
    old,
    new: next,
    display: createTextDiff({
      oldFile: { path, languageId, text: old.materializeFullText() },
      newFile: { path, languageId, text: next.materializeFullText() },
    }),
  }
  return { ...input, subject: operationComparisonSubject(input) }
}

function operationAnnotationIds(operation: WorkspaceEditOperation): readonly string[] {
  const ids = new Set<string>()
  if (operation.annotationId) ids.add(operation.annotationId)
  if (operation.kind === 'text-document') {
    for (const edit of operation.edits) {
      if (edit.annotationId) ids.add(edit.annotationId)
    }
  }
  return Array.from(ids)
}
