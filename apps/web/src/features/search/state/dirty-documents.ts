import type { WorkspaceSearchOpenBufferProvenance } from '@workspace/contracts'
import { fileDocumentKey, filesystemPath } from '@/lib/documents/utils/identity'
import { matchesWorkspaceRoot as isPathInWorkspace } from '@/lib/documents/utils/path-formatters'
import type { DocumentKey } from '@/lib/documents/utils/types'
import { editorBufferIncarnation } from '@/lib/editor-documents/buffer-incarnation'
import type { SearchDocument } from '@/features/search/state/document-source'
import type { OpenBufferSearchDocument } from '@/features/search/utils/providers'
import { compareFilePaths } from '@/lib/files/file-path-order'

export function dirtySearchDocuments(
  documents: Readonly<Record<DocumentKey, SearchDocument>>,
  dirtyDocumentKeys: ReadonlySet<DocumentKey>,
  rootPath: string,
) {
  const dirtyDocuments: OpenBufferSearchDocument[] = []

  for (const key of dirtyDocumentKeys) {
    const document = documents[key]
    if (document?.target.kind !== 'file') continue
    const path = document.target.resource.path
    if (!isPathInWorkspace(path, rootPath)) continue
    const snapshot = document.buffer.getTextSnapshot()
    const revision = document.buffer.getRevision()
    dirtyDocuments.push({
      path,
      provenance: {
        documentIncarnation: editorBufferIncarnation(document.buffer),
        kind: 'open-buffer',
        revision,
      },
      text: snapshot.materializeFullText(),
    })
  }

  dirtyDocuments.sort((a, b) => compareFilePaths(a.path, b.path))
  return dirtyDocuments
}

export function savedDiskVersionForOpenBuffer(
  documents: Readonly<Record<DocumentKey, SearchDocument>>,
  path: string,
  provenance: WorkspaceSearchOpenBufferProvenance,
): string | null {
  const document = documents[fileDocumentKey(filesystemPath(path))]
  if (document?.target.kind !== 'file') return null
  if (document.sync.kind !== 'file' || document.sync.orphaned) return null
  if (editorBufferIncarnation(document.buffer) !== provenance.documentIncarnation) return null

  const savedRevision = document.sync.savedBufferRevision
  if (savedRevision !== undefined) {
    return savedRevision === provenance.revision ? document.sync.fileVersion : null
  }
  if (document.buffer.isDirty()) return null
  return document.buffer.getRevision() === provenance.revision ? document.sync.fileVersion : null
}

export function dirtySearchRevisionKey(
  documents: Readonly<Record<DocumentKey, SearchDocument>>,
  dirtyDocumentKeys: ReadonlySet<DocumentKey>,
  contentRevisions: Readonly<Record<DocumentKey, string>>,
  rootPath: string,
) {
  const parts: string[] = []
  const dirtyFiles = Array.from(dirtyDocumentKeys).flatMap((key) => {
    const document = documents[key]
    if (document?.target.kind !== 'file') return []
    const path = document.target.resource.path
    return isPathInWorkspace(path, rootPath) ? [{ document, key, path }] : []
  })
  dirtyFiles.sort((left, right) => compareFilePaths(left.path, right.path))

  for (const { document, key, path } of dirtyFiles) {
    parts.push(
      path,
      liveDocumentSnapshotRevision(document),
      contentRevisions[key] ?? '',
      editorBufferIncarnation(document.buffer),
    )
  }

  return parts.join('\0')
}

function liveDocumentSnapshotRevision(document: SearchDocument) {
  if (document.sync.kind === 'file') return document.sync.mtimeMs.toString()

  return document.localRevision.toString()
}
