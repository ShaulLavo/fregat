import { paletteLibraryQueryKey } from '@/lib/appearance/theme-library/utils/query-keys'
import { paletteMutationKeys } from '@/features/theme-studio/utils/mutation-keys'
import { useMutation } from '@tanstack/react-query'
import { serializePalette, type Palette, type PaletteId } from '@workspace/contracts'

import { useSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import { createRpcError } from '@/lib/errors/structured-errors'

/** Library writes on the primary server. Selection stays a settings write. */
export function usePaletteActions() {
  const owner = useSettingsOwner()
  const client = () => clientForQueryClient(owner)
  const invalidate = () => owner.invalidateQueries({ queryKey: paletteLibraryQueryKey })

  const create = useMutation(
    {
      mutationKey: paletteMutationKeys.create,
      mutationFn: async (palette: Palette) => {
        const response = await client().themes.palettes.post(serializePalette(palette))
        if (response.error) throw createRpcError(response.error)

        return response.data
      },
      onSuccess: invalidate,
      retry: false,
      scope: { id: 'theme-library' },
    },
    owner,
  )
  const update = useMutation(
    {
      mutationKey: paletteMutationKeys.update,
      mutationFn: async (palette: Palette) => {
        const response = await client()
          .themes.palettes({ id: palette.id })
          .post(serializePalette(palette))
        if (response.error) throw createRpcError(response.error)

        return response.data
      },
      onSuccess: invalidate,
      retry: false,
      scope: { id: 'theme-library' },
    },
    owner,
  )
  const remove = useMutation(
    {
      mutationKey: paletteMutationKeys.delete,
      mutationFn: async (id: PaletteId) => {
        const response = await client().themes.palettes({ id }).delete.post()
        if (response.error) throw createRpcError(response.error)

        return response.data
      },
      onSuccess: invalidate,
      retry: false,
      scope: { id: 'theme-library' },
    },
    owner,
  )

  return { create, update, remove }
}
