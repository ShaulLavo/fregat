import { useQuery, useQueryClient } from '@tanstack/react-query'
import { RenderErrorBoundary } from '@workspace/ui/patterns/render-error-boundary'
import { DeferredFilePickerDialog } from '@/features/file-picker/components/deferred-dialog'
import { entryPickerModuleQueryOptions } from '@/features/file-picker/utils/native-entry-query'
import type { FolderPickerProps } from '@/components/files/file-picker'
import type { PickerPreferenceWriter } from '@/features/file-picker/components/dialog'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'

export function NativeFolderPicker(options: FolderPickerProps & PickerPreferenceWriter) {
  const queryClient = useQueryClient()
  const runtime = useQuery(
    { ...entryPickerModuleQueryOptions, enabled: options.open },
    resourceQueryClient,
  )
  if (!options.open || runtime.isPending) return null
  if (runtime.isError) return <DeferredFilePickerDialog {...options} />

  const { EntryPicker } = runtime.data
  return (
    <RenderErrorBoundary label='file picker' resetKeys={[queryClient]}>
      <EntryPicker {...options} />
    </RenderErrorBoundary>
  )
}
