import { queryOptions } from '@tanstack/react-query'
import { sessionDialogsQueryKeys } from '@/features/chat-mode/utils/query-keys'

// The browser may already have a chunk while offline, so these load without a network check.
export const sessionDialogsModuleQueryOptions = queryOptions({
  queryKey: sessionDialogsQueryKeys.module,
  queryFn: () => import('@/features/chat-mode/components/lifecycle/session-dialogs'),
  staleTime: 'static',
  structuralSharing: false,
  gcTime: Infinity,
  networkMode: 'always',
})
