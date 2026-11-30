import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useState } from 'react'
import { DeferredFilePickerDialog } from '@/features/file-picker/components/deferred-dialog'
import type { PickedFsEntry } from '@/lib/files/file-system-types'
import type { FolderPickerProps } from '@/components/files/file-picker'
import type { PickerPreferenceWriter } from '@/features/file-picker/components/dialog'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import {
  notifyPickerCapabilitiesResult,
  nativeSelectionOptions,
} from '@/features/file-picker/utils/native-picker'
import { nativePickerCapabilitiesOptions } from '@/lib/platform/native-picker-capabilities'
import { runMutation } from '@/lib/requests/mutations/run'
import { clientErrorDescription, toClientError } from '@/lib/errors/client-error-taxonomy'
import { toastError } from '@/lib/error-feedback/toast-error'

export function EntryPicker({
  open,
  value,
  onOpenChange,
  onPick,
  setPreference,
  setLocationPreference,
}: FolderPickerProps & PickerPreferenceWriter) {
  const queryClient = useQueryClient()
  const client = clientForQueryClient(queryClient)
  const capabilities = useQuery({ ...nativePickerCapabilitiesOptions(client), enabled: open })
  const [fallback, setFallback] = useState(false)
  const native = capabilities.isSuccess && capabilities.data?.nativePicker === true && !fallback
  const startingPath = value?.path
  const picked = useEffectEvent((entry: PickedFsEntry | null) => {
    if (entry) onPick(entry)
    onOpenChange(false)
  })
  const failed = useEffectEvent((error: unknown) => {
    const failure = toClientError(error)
    toastError(
      'Could not open folder chooser',
      { description: [failure.why, clientErrorDescription(failure)].filter(Boolean).join(' ') },
      failure,
    )
    setFallback(true)
  })

  useEffect(() => {
    if (!open || capabilities.isPending) return
    notifyPickerCapabilitiesResult(queryClient, capabilities.error)
  }, [open, capabilities.isPending, capabilities.error, queryClient])

  useEffect(() => {
    if (!open || !native) return
    const controller = new AbortController()
    // The StrictMode rehearsal disposes its effect before this starts a chooser.
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      void runMutation(queryClient, nativeSelectionOptions(queryClient), {
        request: { startingPath },
        signal: controller.signal,
      }).then(
        (entry) => {
          if (!controller.signal.aborted) picked(entry)
        },
        (error: unknown) => {
          if (!controller.signal.aborted) failed(error)
        },
      )
    })
    return () => controller.abort()
  }, [native, open, queryClient, startingPath])

  if (!open || native || (capabilities.isPending && !fallback)) return null
  return (
    <DeferredFilePickerDialog
      onOpenChange={onOpenChange}
      onPick={onPick}
      open={open}
      setPreference={setPreference}
      setLocationPreference={setLocationPreference}
      value={value}
    />
  )
}
