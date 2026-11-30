import { createContext } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import type { FilesystemConflict } from '@/features/editor/state/conflict-state'

export type FilesystemConflictNotification = {
  readonly conflict: FilesystemConflict
  readonly onOpenDiff: () => void
  readonly onOverrideLocal: () => void
  readonly onOverrideRemote: () => void
  readonly queryClient: QueryClient
}

export type PresentFilesystemConflict = (
  notification: FilesystemConflictNotification,
) => string | number

export const WorkspaceConflictNotificationContext = createContext<
  PresentFilesystemConflict | undefined
>(undefined)
