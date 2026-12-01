import { createContext, use, useSyncExternalStore } from 'react'
import { emptySubscription } from '@workspace/utils/subscriptions'
import type { BatchEditResult } from '@workspace/contracts'
import type {
  FileOperationDocuments,
  FileOperationLeg,
  WorkspaceEditRootSwitchReservation,
  WorkspaceMutationAffectedPaths,
  WorkspaceMutationReporter,
} from '@/lib/workspace-edits/utils/types'

export type AppliedFileOperation = {
  readonly label: string
  readonly operationId: string
  readonly result: BatchEditResult
  readonly reversible: boolean
}

export type ReversedFileOperation = {
  readonly label: string
  readonly operationId: string
  readonly result: BatchEditResult
}

type MutationAdmission = {
  readonly canMutateWorkspace: () => boolean
  readonly subscribe: (listener: () => void) => () => void
}

export type WorkspaceFileMutations = MutationAdmission & {
  readonly applyFileOperation: (
    label: string,
    legs: readonly FileOperationLeg[],
    documents: FileOperationDocuments,
  ) => Promise<AppliedFileOperation>
  readonly reverseFileOperation: (
    direction: 'redo' | 'undo',
    documents: FileOperationDocuments,
    operationId?: string,
  ) => Promise<ReversedFileOperation | null>
  readonly runWorkspaceMutation: <T>(
    affectedPaths: WorkspaceMutationAffectedPaths | 'reported',
    operation: (report: WorkspaceMutationReporter) => Promise<T>,
  ) => Promise<T>
}

export type WorkspaceRootMutations = {
  readonly acquireRootSwitchReservation: () => WorkspaceEditRootSwitchReservation | null
  readonly releaseRootSwitchReservation: (
    reservation: WorkspaceEditRootSwitchReservation,
  ) => boolean
}

export const WorkspaceFileMutationsContext = createContext<WorkspaceFileMutations | null>(null)

export function useWorkspaceFileMutations() {
  return use(WorkspaceFileMutationsContext)
}

const allowWithoutCoordinator = () => true

export function useMutationAdmission(coordinator: MutationAdmission | null): boolean {
  const canMutate = coordinator?.canMutateWorkspace ?? allowWithoutCoordinator
  return useSyncExternalStore(coordinator?.subscribe ?? emptySubscription, canMutate, canMutate)
}
