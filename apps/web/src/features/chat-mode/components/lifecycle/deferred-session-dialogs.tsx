import { DeferredOverlay } from '@/components/deferred-overlay'
import { sessionDialogsModuleQueryOptions } from '@/features/chat-mode/utils/session-dialogs-query'
import {
  isSessionLifecycleDialog,
  useChatLifecycleDialogStore,
} from '@/features/chat-mode/state/lifecycle-dialog-store'

/** The session action dialogs, downloaded when one first opens or when the page is idle. */
export function DeferredSessionDialogs() {
  const open = useChatLifecycleDialogStore((state) => isSessionLifecycleDialog(state.dialog))

  return (
    <DeferredOverlay
      label='session dialog'
      module={sessionDialogsModuleQueryOptions}
      open={open}
      onClose={closeSessionDialogs}
    >
      {({ SessionDialogs }) => <SessionDialogs />}
    </DeferredOverlay>
  )
}

function closeSessionDialogs() {
  const { dialog, dismiss } = useChatLifecycleDialogStore.getState()
  if (isSessionLifecycleDialog(dialog)) dismiss()
}
