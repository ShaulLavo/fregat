import type { ProjectGroupMember } from '@workspace/client-core/chat/rail/project-grouping'
import type { ScopedProjectRef, ScopedSessionRef } from '@workspace/contracts'
import { create } from 'zustand'

export type ProjectDeleteRequest = {
  readonly members: readonly (ProjectGroupMember & { readonly sessionCount: number })[]
  /** Sessions the cascade will take with it, archived ones included. */
  readonly sessionCount: number
  readonly title: string
}

type ProjectRenameRequest = {
  readonly ref: ScopedProjectRef
  readonly title: string
}

export type SessionDeleteRequest = {
  /** One entry for a row, many for a bulk pick. Never empty. */
  readonly refs: readonly ScopedSessionRef[]
  /** The single session's title; ignored once the request covers several. */
  readonly title: string
}

type SessionSnoozeRequest = {
  readonly refs: readonly ScopedSessionRef[]
  readonly title: string
}

export type ChatLifecycleDialog =
  | {
      readonly kind: 'project-delete'
      readonly request: ProjectDeleteRequest
      readonly error: string | null
    }
  | { readonly kind: 'project-rename'; readonly request: ProjectRenameRequest }
  | { readonly kind: 'session-delete'; readonly request: SessionDeleteRequest }
  | { readonly kind: 'session-snooze'; readonly request: SessionSnoozeRequest }
  | { readonly kind: 'worktree-manager'; readonly project: ScopedProjectRef }

type ChatLifecycleDialogStore = {
  readonly dialog: ChatLifecycleDialog | null
  readonly requestProjectDelete: (request: ProjectDeleteRequest) => void
  readonly failProjectDelete: (error: string) => void
  readonly removeProjectDeleteMember: (physicalKey: string) => void
  readonly requestProjectRename: (request: ProjectRenameRequest) => void
  readonly requestSessionDelete: (request: SessionDeleteRequest) => void
  readonly requestSessionSnooze: (request: SessionSnoozeRequest) => void
  readonly openWorktreeManager: (project: ScopedProjectRef) => void
  readonly dismiss: (kind?: ChatLifecycleDialog['kind']) => void
}

/**
 * Single owner for mutually exclusive chat-mode lifecycle modals.
 * Lives outside the rail because the row or header that opens a confirmation can unmount
 * as soon as the action begins, while the dialog stays mounted above both modes.
 */
export const useChatLifecycleDialogStore = create<ChatLifecycleDialogStore>()((set) => ({
  dialog: null,
  requestProjectDelete: (request) =>
    set({ dialog: { kind: 'project-delete', request, error: null } }),
  failProjectDelete: (error) =>
    set((state) => {
      if (state.dialog?.kind !== 'project-delete') return {}
      return { dialog: { ...state.dialog, error } }
    }),
  removeProjectDeleteMember: (physicalKey) =>
    set((state) => {
      if (state.dialog?.kind !== 'project-delete') return {}
      const members = state.dialog.request.members.filter(
        (pending) => pending.physicalKey !== physicalKey,
      )
      return {
        dialog: {
          ...state.dialog,
          request: {
            ...state.dialog.request,
            members,
            sessionCount: members.reduce((sum, pending) => sum + pending.sessionCount, 0),
          },
        },
      }
    }),
  requestProjectRename: (request) => set({ dialog: { kind: 'project-rename', request } }),
  requestSessionDelete: (request) => set({ dialog: { kind: 'session-delete', request } }),
  requestSessionSnooze: (request) => set({ dialog: { kind: 'session-snooze', request } }),
  openWorktreeManager: (project) => set({ dialog: { kind: 'worktree-manager', project } }),
  dismiss: (kind) =>
    set((state) => {
      if (kind && state.dialog?.kind !== kind) return {}
      if (state.dialog === null) return {}
      return { dialog: null }
    }),
}))

export function isSessionLifecycleDialog(dialog: ChatLifecycleDialog | null): boolean {
  return (
    dialog?.kind === 'session-delete' ||
    dialog?.kind === 'session-snooze' ||
    dialog?.kind === 'worktree-manager'
  )
}
