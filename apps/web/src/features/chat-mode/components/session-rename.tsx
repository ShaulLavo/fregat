import { toast } from 'sonner'

import { useSessionActions } from '@/features/chat-mode/hooks/use-session-actions'
import { useSessionRenameStore } from '@/lib/session-history/state/rename-store'
import type { SessionRenameFieldProps } from '@/components/session-slots'
import { sessionRenameOutcome } from '@/features/chat-mode/utils/session-rename'
import { InlineRenameInput } from '@workspace/ui/patterns/inline-rename-input'

export function SessionRename({ className, session }: SessionRenameFieldProps) {
  const endRename = useSessionRenameStore((state) => state.endRename)
  const { rename } = useSessionActions()

  function commit(value: string) {
    const outcome = sessionRenameOutcome(value, session.title)
    endRename()
    if (outcome.kind === 'unchanged') return
    // Said out loud rather than swallowed: an edit that vanishes without a word reads
    // exactly like a rename the server rejected.
    if (outcome.kind === 'empty') {
      toast.error('A session needs a title.')
      return
    }

    rename(session.ref, outcome.title)
  }

  return (
    <InlineRenameInput
      aria-label='Session title'
      className={className}
      initialValue={session.title}
      onCommit={commit}
      onCancel={endRename}
    />
  )
}
