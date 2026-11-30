import { queryOptions } from '@tanstack/react-query'

import { sessionDialogsModuleQueryOptions } from '@/features/chat-mode/utils/session-dialogs-query'
import { providerSignInDialogModuleQueryOptions } from '@/features/chat/components/providers/sign-in-dialog-module'
import { pickerDialogModuleQueryOptions } from '@/features/environments/utils/picker-dialog-module'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'

export const themeStudioSlotModuleQueryOptions = queryOptions({
  queryKey: ['overlay', 'theme-studio-slot', 'module'],
  queryFn: () => import('@/app/overlays/theme-studio'),
  staleTime: 'static',
  structuralSharing: false,
  gcTime: Infinity,
  networkMode: 'always',
})

/** Loads every deferred overlay's code ahead of its first open. A failed load retries on open. */
export function warmDeferredOverlays() {
  for (const load of [
    () => resourceQueryClient.query(sessionDialogsModuleQueryOptions),
    () => resourceQueryClient.query(themeStudioSlotModuleQueryOptions),
    () => resourceQueryClient.query(pickerDialogModuleQueryOptions),
    () => resourceQueryClient.query(providerSignInDialogModuleQueryOptions),
  ])
    void load().catch(() => undefined)
}
