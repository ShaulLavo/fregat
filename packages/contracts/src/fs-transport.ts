import type { DecodedText, TextEncodingLabel } from './text-encoding'

export type FsErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_ORIGIN'
  | 'DEVICE_NOT_PAIRED'
  | 'PATH_OUTSIDE_WORKSPACE'
  | 'GIT_COMMAND_FAILED'
  | 'GIT_REPOSITORY_NOT_FOUND'
  | 'NOT_FOUND'
  | 'ROUTE_NOT_FOUND'
  | 'WORKSPACE_ADDRESS_NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'FILE_CHANGED'
  | 'INVALID_PATH'
  | 'NOT_A_FILE'
  | 'NOT_A_DIRECTORY'
  | 'PERMISSION_DENIED'
  | 'FILE_TOO_LARGE'
  | 'READ_SESSION_EXPIRED'
  | 'READ_SESSION_LIMIT'
  | 'READ_RANGE_INVALID'
  | 'FILE_IS_BINARY'
  | 'LOSSY_WRITE_BLOCKED'
  | 'WORKSPACE_EDIT_INVALID'
  | 'WORKSPACE_EDIT_STALE'
  | 'WORKSPACE_EDIT_DEVICE_UNSUPPORTED'
  | 'OPERATION_FAILED'

export type FsErrorPayload = {
  error: {
    code: FsErrorCode
    message: string
    why?: string
    fix?: string
  }
}

export type Drive = {
  label: string
  path: string
  freeBytes: number | null
  totalBytes: number | null
}

export type UserPlaceKind = 'desktop' | 'documents' | 'downloads' | 'bookmark' | 'folder' | 'cloud'

export type UserPlace = {
  kind: UserPlaceKind
  label: string
  path: string
}

export type ProjectFolder = {
  label: string
  path: string
  repoCount: number
}

export type TextHeadCoverage = {
  /** Byte and UTF-16 coverage both start at zero. */
  bytesRead: number
  /** Bytes supplied to decoding after line trimming. */
  decodedBytes: number
  /** UTF-16 code units in `content`. */
  utf16Length: number
} & (
  | { kind: 'complete'; version: string; encoding: 'utf8'; lossy: false; lineTrimmed: false }
  | (Pick<DecodedText, 'encoding' | 'lossy'> & { kind: 'partial'; lineTrimmed: boolean })
  | { kind: 'lossy'; encoding: TextEncodingLabel; lossy: true; lineTrimmed: false }
)

export type TextHeadResult = {
  path: string
  content: string
  size: number
  /** The file goes on past `content`. */
  truncated: boolean
  /** File identity and metadata checked on the descriptor and named path across this read. */
  capture: {
    device: string
    inode: string
    size: number
    mtimeNs: string
    ctimeNs: string
  }
  coverage: TextHeadCoverage
}
