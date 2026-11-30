import { queryOptions } from '@tanstack/react-query'
import { entryPickerQueryKeys } from '@/features/file-picker/utils/query-keys'

export const entryPickerModuleQueryOptions = queryOptions({
  queryKey: entryPickerQueryKeys.module,
  queryFn: () => import('@/features/file-picker/components/native-entry'),
  staleTime: 'static',
  structuralSharing: false,
  gcTime: Infinity,
  // The browser may already have the chunk while offline.
  networkMode: 'always',
})
