import { filesystemPath } from '@/lib/documents/utils/identity'
import type { ApplyWorkspaceEditResult } from '@singapore-editor/lsp-plugin'
import type { WorkspaceEditResult } from '@workspace/contracts'
import { thrownErrorMessage } from '@/lib/errors/client-error-taxonomy'
import { createClientError } from '@workspace/client-core/errors'
import type { WorkspaceEditRecovery } from '@/features/editor/state/edit/workspace-edit-types'

export function workspaceEditError(code: string, message: string, cause?: unknown) {
  return createClientError({
    cause,
    code,
    fix: 'Run the edit again.',
    message,
    status: 409,
    why: 'The edit changes several files as one step, and one of them was busy or had changed.',
  })
}

export function recoveryResult(
  server: WorkspaceEditResult | null,
  fallbackPaths: readonly string[],
  error: unknown,
): WorkspaceEditRecovery {
  const affectedPaths = server?.affectedPaths.length ? server.affectedPaths : fallbackPaths
  const unrecoveredPaths = server?.unrecoveredPaths.length ? server.unrecoveredPaths : affectedPaths
  return {
    affectedPaths: affectedPaths.map(filesystemPath),
    generation: server?.generation ?? 0,
    operationId: server?.operationId ?? workspaceErrorOperationId(error),
    unrecoveredPaths: unrecoveredPaths.map(filesystemPath),
  }
}

function workspaceErrorOperationId(error: unknown): string {
  if (!error || typeof error !== 'object' || !('operationId' in error)) return 'unknown'
  return typeof error.operationId === 'string' ? error.operationId : 'unknown'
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
    code === 'snapshot-drift' ||
    code === 'version-mismatch' ||
    code === 'workspace-buffer-stale' ||
    code === 'workspace-path-stale' ||
    code === 'workspace-root-changed' ||
    code === 'workspace-edit-stale'
  )
}
