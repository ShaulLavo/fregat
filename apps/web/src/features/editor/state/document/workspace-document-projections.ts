import { fileDocumentKey } from '@/lib/documents/utils/identity'
import type { DocumentKey, FilesystemPath } from '@/lib/documents/utils/types'
import type {
  EditorDocumentView,
  LiveEditorDocument,
  WorkspaceDocumentDeleteProjection,
  WorkspaceDocumentRenameProjection,
  WorkspaceDocumentProjection,
  WorkspaceDocumentPathReservation,
  WorkspaceDocumentTargetStamp,
} from '@/lib/editor-documents/types'

type ProjectionRegistry = {
  readonly pathsAvailable: (
    paths: readonly FilesystemPath[],
    reservation: WorkspaceDocumentPathReservation | null,
  ) => boolean
  readonly getDocument: (key: DocumentKey) => LiveEditorDocument | null
  readonly prepareTargetStamp: (key: DocumentKey) => WorkspaceDocumentTargetStamp | null
  readonly isTargetStampCurrent: (stamp: WorkspaceDocumentTargetStamp) => boolean
  readonly getViews: (key: DocumentKey) => readonly EditorDocumentView[]
  readonly getContentRevision: (key: DocumentKey) => string | undefined
  readonly isDirty: (key: DocumentKey) => boolean
  readonly removeDocument: (key: DocumentKey) => void
  readonly restoreDocument: (projection: WorkspaceDocumentDeleteProjection) => boolean
  readonly renameDocument: (from: FilesystemPath, to: FilesystemPath) => void
}

export class WorkspaceDocumentProjections {
  constructor(private readonly registry: ProjectionRegistry) {}

  prepareRenameProjection(
    from: FilesystemPath,
    to: FilesystemPath,
    reservation: WorkspaceDocumentPathReservation | null = null,
  ): WorkspaceDocumentRenameProjection | null {
    if (!this.registry.pathsAvailable([from, to], reservation)) return null
    if (from === to) return { from, kind: 'rename', reservation, source: null, to }
    if (this.registry.getDocument(fileDocumentKey(to))) return null

    return {
      from,
      kind: 'rename',
      reservation,
      source: this.registry.prepareTargetStamp(fileDocumentKey(from)),
      to,
    }
  }

  prepareDeleteProjection(
    path: FilesystemPath,
    reservation: WorkspaceDocumentPathReservation | null = null,
  ): WorkspaceDocumentDeleteProjection | null {
    if (!this.registry.pathsAvailable([path], reservation)) return null
    const document = this.registry.getDocument(fileDocumentKey(path))
    const stamp = this.registry.prepareTargetStamp(fileDocumentKey(path))
    if (!document || !stamp) return null

    return {
      contentRevision: this.registry.getContentRevision(document.key),
      dirty: this.registry.isDirty(document.key),
      document,
      kind: 'delete',
      reservation,
      stamp,
      views: this.registry.getViews(document.key),
    }
  }

  commitProjection(projection: WorkspaceDocumentProjection): boolean {
    if (!this.projectionPathsAvailable(projection)) return false
    if (projection.kind === 'delete') return this.commitDeleteProjection(projection)
    if (!projection.source) return true
    if (!this.registry.isTargetStampCurrent(projection.source)) return false
    if (this.registry.getDocument(fileDocumentKey(projection.to))) return false

    this.registry.renameDocument(projection.from, projection.to)
    return true
  }

  rollbackProjection(projection: WorkspaceDocumentProjection): boolean {
    if (!this.projectionPathsAvailable(projection)) return false
    if (projection.kind === 'delete') return this.registry.restoreDocument(projection)
    if (!projection.source) return true
    if (this.registry.getDocument(fileDocumentKey(projection.from))) return false

    const current = this.registry.getDocument(fileDocumentKey(projection.to))
    if (current?.buffer !== projection.source.buffer) return false
    this.registry.renameDocument(projection.to, projection.from)
    return true
  }

  private projectionPathsAvailable(projection: WorkspaceDocumentProjection): boolean {
    if (projection.kind === 'delete') {
      return this.registry.pathsAvailable([projection.stamp.path], projection.reservation)
    }
    return this.registry.pathsAvailable([projection.from, projection.to], projection.reservation)
  }

  private commitDeleteProjection(projection: WorkspaceDocumentDeleteProjection): boolean {
    if (!this.registry.isTargetStampCurrent(projection.stamp)) return false
    this.registry.removeDocument(projection.document.key)
    return true
  }
}
