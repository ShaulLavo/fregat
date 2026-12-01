import type { ApplyWorkspaceEditResult } from '@singapore-editor/lsp-plugin'
import { thrownErrorMessage } from '@/lib/errors/client-error-taxonomy'
import { createClientError } from '@workspace/client-core/errors'

export function workspaceEditError(code: string, message: string, cause?: unknown) {
  return createClientError({
    cause,
    code,
    fix: 'Run the edit again.',
    message,
    status: 409,
    why: 'A target file was busy or changed before the edit could be applied.',
  })
}

export function resultForPreparationError(
  error: unknown,
  signal: AbortSignal,
): ApplyWorkspaceEditResult {
  if (signal.aborted || isAbortFailure(error)) return { status: 'cancelled' }
  return failureResult(error)
}

export function failureResult(error: unknown): ApplyWorkspaceEditResult {
  return failedResult(errorCode(error), thrownErrorMessage(error))
}

export function failedResult(code: string, message: string): ApplyWorkspaceEditResult {
  return { code, message, status: 'failed' }
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object' || !('code' in error)) return 'workspace-edit-failed'
  return typeof error.code === 'string' ? error.code : 'workspace-edit-failed'
}

function isAbortFailure(error: unknown): boolean {
  if (error instanceof DOMException) return error.name === 'AbortError'
  if (!(error instanceof Error)) return false
  return error.name === 'AbortError'
}

export function isStaleWorkspaceEditCode(code: string): boolean {
  return (
    code === 'WORKSPACE_EDIT_STALE' ||
    code === 'snapshot-drift' ||
    code === 'version-mismatch' ||
    code === 'workspace-buffer-stale' ||
    code === 'workspace-path-stale' ||
    code === 'workspace-root-changed' ||
    code === 'workspace-edit-stale'
  )
}
