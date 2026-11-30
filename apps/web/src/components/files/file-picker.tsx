import { createContext, useContext, type ComponentType } from 'react'

import type { FsEntry, PickedFsEntry } from '@/lib/files/file-system-types'

type PickerVisibility = {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}

export type FolderPickerProps = PickerVisibility & {
  readonly value: PickedFsEntry | null
  readonly onPick: (entry: PickedFsEntry) => void
}

export type BrowsePickerProps = PickerVisibility &
  (
    | (FolderPickerProps & { readonly files?: undefined })
    | {
        readonly files: {
          readonly startPath: string | null
          readonly limit: number
          readonly onPick: (entries: readonly FsEntry[]) => void
        }
        readonly value?: undefined
        readonly onPick?: undefined
      }
  )

export type FilePickerProps =
  | (BrowsePickerProps & { readonly native?: false })
  | (FolderPickerProps & { readonly native: true })

export const FilePickerContext = createContext<{
  readonly Picker: ComponentType<FilePickerProps>
} | null>(null)

export function FilePicker(props: FilePickerProps) {
  const slots = useContext(FilePickerContext)
  return slots ? <slots.Picker {...props} /> : null
}
