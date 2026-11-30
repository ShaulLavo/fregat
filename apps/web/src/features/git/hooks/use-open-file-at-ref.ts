import { filesystemPath } from '@/lib/documents/utils/identity'
import { useNavigation } from '@/hooks/use-navigation'
import { useEditorWorkspaceStoreApi } from '@/lib/workbench-layout/workspace-store'

export function useOpenFileAtRef() {
  const navigation = useNavigation()
  const owner = useEditorWorkspaceStoreApi()
  return async (path: string, ref: string) =>
    (await navigation.openFileAtRef({ owner, path: filesystemPath(path), ref })).status ===
    'applied'
}
