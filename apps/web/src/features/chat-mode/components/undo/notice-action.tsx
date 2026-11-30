import { Button } from '@workspace/ui/components/button'
import { canStepSessionLifecycleBatch } from '@workspace/client-core/chat/rail/lifecycle-undo'
import type { HistoryDirection } from '@workspace/client-core/history/undo-stack'
import { useStore } from 'zustand'
import type { sessionUndoStore } from '@/features/chat-mode/state/session-undo-history'

export function SessionUndoNoticeAction({
  batchId,
  direction,
  store,
  onClick,
}: {
  readonly batchId: number
  readonly direction: HistoryDirection
  readonly store: typeof sessionUndoStore
  readonly onClick: () => void
}) {
  const available = useStore(store, (state) =>
    canStepSessionLifecycleBatch(state[direction], batchId),
  )
  return (
    <Button size='sm' variant='secondary' disabled={!available} onClick={onClick}>
      {direction === 'undo' ? 'Undo' : 'Redo'}
    </Button>
  )
}
