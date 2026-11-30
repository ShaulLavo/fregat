import type { ScopedSessionRef } from '@workspace/contracts'
import { create } from 'zustand'

export type SessionRenameSurface = 'header' | 'rail' | 'sidebar'

type SessionRenameTarget = {
  readonly surface: SessionRenameSurface
  readonly ref: ScopedSessionRef
}

type SessionRenameStore = {
  readonly renaming: SessionRenameTarget | null
  readonly startRename: (target: SessionRenameTarget) => void
  readonly endRename: () => void
}

export const useSessionRenameStore = create<SessionRenameStore>((set) => ({
  renaming: null,
  startRename: (renaming) => set({ renaming }),
  endRename: () => set({ renaming: null }),
}))
