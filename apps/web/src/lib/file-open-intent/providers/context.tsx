import { createContext, use, type ReactNode } from 'react'

import { requireContext } from '@/lib/errors/require-context'
import type { FileOpenIntentService } from '@/lib/file-open-intent/state/service'

export type FileOpenIntentContextValue = {
  readonly previewSource?: import('@/lib/file-preview/utils/source').PreviewSourceCapability
  readonly preparationIdentity: object
  readonly service: FileOpenIntentService
}

export const FileOpenIntentContext = createContext<FileOpenIntentContextValue | null>(null)

export function FileOpenIntentProvider({
  children,
  value,
}: {
  readonly children: ReactNode
  readonly value: FileOpenIntentContextValue
}) {
  return <FileOpenIntentContext value={value}>{children}</FileOpenIntentContext>
}

export function useFileOpenIntent() {
  const value = use(FileOpenIntentContext)
  requireContext(value, 'useFileOpenIntent must be used within FileOpenIntentProvider')
  return value
}
