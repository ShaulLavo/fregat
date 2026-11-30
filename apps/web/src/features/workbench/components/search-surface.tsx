import type { FilesystemPath } from '@/lib/documents/utils/types'
import { useEditorTabSurfaces } from '@/features/workbench/state/editor-tab-surfaces'

export function SearchSurface({
  compact,
  rootPath,
}: {
  readonly compact?: boolean
  readonly rootPath: FilesystemPath
}) {
  const { Search } = useEditorTabSurfaces()
  return <Search compact={compact} rootPath={rootPath} />
}
