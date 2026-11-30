import { useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'

import { FilePickerContext, type FilePickerProps } from '@/components/files/file-picker'
import { DeferredFilePickerDialog } from '@/features/file-picker/components/deferred-dialog'
import type { PickerPreferenceWriter } from '@/features/file-picker/components/dialog'
import { NativeFolderPicker } from '@/features/file-picker/components/native-folder'
import { useSettingsActions } from '@/features/settings/hooks/use-settings-actions'

function ProductFilePicker(props: FilePickerProps) {
  const { setSetting } = useSettingsActions()
  const machine = useQueryClient()
  const machineSettings = useSettingsActions(machine)
  const preferences: PickerPreferenceWriter = {
    setPreference: setSetting,
    setLocationPreference: (key, paths) => machineSettings.setSetting(key, paths, 'user'),
  }
  if (props.native) return <NativeFolderPicker {...props} {...preferences} />
  return <DeferredFilePickerDialog {...props} {...preferences} />
}

const slots = { Picker: ProductFilePicker }

export function FilePickerProvider({ children }: { readonly children: ReactNode }) {
  return <FilePickerContext value={slots}>{children}</FilePickerContext>
}
