import { GhosttyRuntime } from 'ghostty-webgpu'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'
import { terminalQueryKeys } from '@/features/terminal/utils/query-keys'

export function initializeGhostty() {
  return resourceQueryClient.query({
    queryKey: terminalQueryKeys.runtime,
    queryFn: async ({ signal }) => {
      const runtime = await GhosttyRuntime.create()
      if (signal.aborted) {
        runtime.dispose()
        signal.throwIfAborted()
      }
      return runtime
    },
    staleTime: 'static',
    gcTime: Infinity,
    networkMode: 'always',
    structuralSharing: false,
    retry: false,
  })
}
