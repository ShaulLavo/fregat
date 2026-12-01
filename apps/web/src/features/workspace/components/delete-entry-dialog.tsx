import { TrashIcon } from '@phosphor-icons/react'
import { Button } from '@workspace/ui/components/button'
import { Dialog } from '@workspace/ui/components/dialog'
import { ActionDialogContent } from '@/components/feedback/action-dialog-content'

import type { DeleteTarget } from '@/features/workspace/hooks/use-fs-actions'
import { Spinner } from '@workspace/ui/components/spinner'

export function DeleteEntryDialog({
  deleting,
  error,
  mutationsEnabled,
  onCancel,
  onConfirm,
  targets,
}: {
  readonly deleting: boolean
  readonly error: string | null
  readonly mutationsEnabled: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
  readonly targets: readonly DeleteTarget[]
}) {
  const single = targets.length === 1 ? (targets[0] ?? null) : null
  const title = single
    ? `Delete ${single.isDirectory ? 'folder' : 'file'}`
    : `Delete ${targets.length} items`

  return (
    <Dialog onOpenChange={(open) => open || onCancel()} open={targets.length > 0}>
      <ActionDialogContent
        title={title}
        description={deleteDescription(targets)}
        path={single?.path}
        error={error}
        pending={deleting}
        onCancel={onCancel}
      >
        <Button
          disabled={deleting || !mutationsEnabled}
          onClick={onConfirm}
          type='button'
          variant='destructive'
        >
          {deleting ? (
            <Spinner aria-hidden='true' data-icon='inline-start' role='presentation' />
          ) : (
            <TrashIcon data-icon='inline-start' />
          )}
          Delete permanently
        </Button>
      </ActionDialogContent>
    </Dialog>
  )
}

function deleteDescription(targets: readonly DeleteTarget[]) {
  if (targets.length === 0) return ''
  if (targets.length > 1) {
    return `Delete ${targets.length} selected items permanently? This cannot be undone.`
  }
  const target = targets[0]
  if (!target) return ''
  const subject = target.isDirectory ? `${target.name} and everything inside it` : target.name
  return `Delete ${subject} permanently? This cannot be undone.`
}
