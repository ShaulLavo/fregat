export type WorkspaceResourceType = 'directory' | 'file'

export type WorkspaceResourcePrecondition =
  | { readonly kind: 'missing' }
  | {
      /** Exists as `type`; `empty: true` requires an empty directory before deletion. */
      readonly kind: 'present'
      readonly type: WorkspaceResourceType
      readonly empty?: boolean
    }
  | {
      readonly kind: 'snapshot'
      readonly mtimeMs?: number
      readonly version: string
    }
  | {
      readonly kind: 'prior'
      readonly operationIndex: number
    }

export type BatchEditOperation =
  | {
      readonly expected: Extract<WorkspaceResourcePrecondition, { kind: 'snapshot' | 'prior' }>
      readonly index: number
      readonly kind: 'write'
      readonly path: string
      readonly text: string
    }
  | {
      readonly content?: string
      readonly destination: WorkspaceResourcePrecondition
      readonly folder?: boolean
      readonly ignoreIfExists: boolean
      readonly index: number
      readonly kind: 'create'
      readonly overwrite: boolean
      readonly path: string
    }
  | {
      readonly destination: Extract<WorkspaceResourcePrecondition, { kind: 'missing' | 'prior' }>
      readonly index: number
      readonly kind: 'copy'
      readonly newPath: string
      readonly oldPath: string
      readonly recursive?: boolean
      readonly source: Exclude<WorkspaceResourcePrecondition, { kind: 'missing' }>
    }
  | {
      readonly destination: WorkspaceResourcePrecondition
      readonly ignoreIfExists: boolean
      readonly index: number
      readonly kind: 'rename'
      readonly newPath: string
      readonly oldPath: string
      readonly overwrite: boolean
      readonly source: Exclude<WorkspaceResourcePrecondition, { kind: 'missing' }>
    }
  | {
      readonly expected: WorkspaceResourcePrecondition
      readonly ignoreIfNotExists: boolean
      readonly index: number
      readonly kind: 'delete'
      readonly path: string
      readonly recursive: boolean
    }

export type BatchEditRequest = {
  readonly operations: readonly BatchEditOperation[]
  readonly workspace: string
  readonly writeId: string
}

export type BatchEditResultEntry =
  | {
      readonly exists: false
      readonly path: string
    }
  | {
      readonly exists: true
      readonly mtimeMs: number
      readonly path: string
      readonly size: number
      readonly type: 'file'
      readonly version: string
    }
  | {
      readonly exists: true
      readonly mtimeMs: number
      readonly path: string
      readonly type: 'directory'
    }

export type BatchEditAppliedOperation = {
  readonly entries: readonly BatchEditResultEntry[]
  readonly ignored?: boolean
  readonly index: number
  readonly kind: BatchEditOperation['kind']
  readonly newPath?: string
  readonly oldPath?: string
  readonly path: string
}

export type BatchEditFailureDetail = {
  readonly code: string
  readonly fix?: string
  readonly index: number
  readonly kind: BatchEditOperation['kind']
  readonly message: string
  readonly newPath?: string
  readonly oldPath?: string
  readonly path: string
  readonly why?: string
}

export type BatchEditResult =
  | {
      readonly applied: readonly BatchEditAppliedOperation[]
      readonly entries: readonly BatchEditResultEntry[]
      readonly status: 'applied'
      readonly writeId: string
    }
  | {
      readonly applied: readonly BatchEditAppliedOperation[]
      readonly entries: readonly BatchEditResultEntry[]
      readonly failed: BatchEditFailureDetail
      readonly status: 'partial'
      readonly unattempted: readonly number[]
      readonly writeId: string
    }
