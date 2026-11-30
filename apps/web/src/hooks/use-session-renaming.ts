import { scopedSessionKey } from '@workspace/contracts'
import type { SessionRailItem } from '@workspace/client-core/chat/rail/model'

import {
  useSessionRenameStore,
  type SessionRenameSurface,
} from '@/lib/session-history/state/rename-store'

/** True while `surface` is the place renaming this session, so only it swaps for a field. */
export function useSessionRenaming(
  session: SessionRailItem | null,
  surface: SessionRenameSurface,
): boolean {
  return useSessionRenameStore(({ renaming }) =>
    Boolean(
      session && renaming?.surface === surface && scopedSessionKey(renaming.ref) === session.key,
    ),
  )
}
