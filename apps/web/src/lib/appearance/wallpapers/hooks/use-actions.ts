import { wallpaperMutationKeys } from '@/lib/appearance/wallpapers/utils/mutation-keys'
import { useMutation } from '@tanstack/react-query'
import type { AssetId } from '@workspace/contracts'
import { useSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import { settingsDocumentKey } from '@/lib/settings-owner/state/owner-registry'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import { createRpcError } from '@/lib/errors/structured-errors'
import { wallpaperLibraryKey } from '@/lib/appearance/wallpapers/state/queries'

export function useWallpaperActions() {
  const owner = useSettingsOwner()
  const client = clientForQueryClient(owner)
  const defaults = {
    scope: { id: 'wallpaper-library' },
    retry: false,
    onSuccess: () => owner.invalidateQueries({ queryKey: wallpaperLibraryKey }),
  }
  const upload = useMutation(
    {
      ...defaults,
      mutationKey: wallpaperMutationKeys.upload,
      mutationFn: async (file: File) => {
        const response = await client.themes.wallpapers.post({ file })
        if (response.error) throw createRpcError(response.error)
        return response.data
      },
    },
    owner,
  )
  const remove = useMutation(
    {
      ...defaults,
      mutationKey: wallpaperMutationKeys.remove,
      mutationFn: async (id: AssetId) => {
        const response = await client.themes.wallpapers({ id }).delete.post()
        if (response.error) throw createRpcError(response.error)
        await owner.invalidateQueries({ queryKey: settingsDocumentKey(owner) })
        return response.data
      },
    },
    owner,
  )
  const install = useMutation(
    {
      ...defaults,
      mutationKey: wallpaperMutationKeys.install,
      mutationFn: async (id: AssetId) => {
        const response = await client.themes.wallpapers.catalog({ id }).post()
        if (response.error) throw createRpcError(response.error)
        return response.data
      },
    },
    owner,
  )
  return { upload, remove, install }
}
