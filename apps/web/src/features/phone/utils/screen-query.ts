import { queryOptions } from '@tanstack/react-query'
import type { ComponentType } from 'react'

import type { SessionDiffScopeState } from '@/lib/chat-session/hooks/use-session-diff-scope'
import type { SessionRailSession } from '@/features/chat-mode/components/rail/session-rail'
import type { PhoneLevel } from '@/features/phone/utils/level'
import { phoneQueryKeys } from '@/features/phone/utils/query-keys'

export type ScreenProps = {
  readonly diffScope: SessionDiffScopeState
  readonly rootPath: string
  readonly session: SessionRailSession
}

type ScreenView = ComponentType<ScreenProps>
export type SessionScreenLoader = () => Promise<ScreenView>

/** Every screen is its own chunk: the phone downloads the editor only when a file opens. */
export function screenQueryOptions(level: PhoneLevel, loadSession: SessionScreenLoader) {
  return queryOptions({
    queryKey: phoneQueryKeys.screenModule(level),
    queryFn: level === 'session' ? loadSession : loaders[level],
    staleTime: 'static',
    structuralSharing: false,
    gcTime: Infinity,
    // The browser may already have the chunk while offline.
    networkMode: 'always',
  })
}

// A loader per level gives every import its own Vite preload call site.
const loaders: Record<Exclude<PhoneLevel, 'session'>, () => Promise<ScreenView>> = {
  sessions: () =>
    import('@/features/phone/components/sessions-screen').then((m) => m.SessionsScreen),
  changes: () => import('@/features/phone/components/changes-screen').then((m) => m.ChangesScreen),
  file: () => import('@/features/phone/components/file-screen').then((m) => m.FileScreen),
  terminal: () =>
    import('@/features/phone/components/terminal-screen').then((m) => m.TerminalScreen),
}
