import type { ServerUpdate } from '@workspace/contracts'

import { primaryServerOrigin } from '@/lib/environments/client'
import { useEnvironmentsStore } from '@/lib/environments/store'

/** The primary server's staged-update state, as its orchestration socket last pushed it. */
export function useServerUpdate(): ServerUpdate | null {
  return useEnvironmentsStore((state) => state.updateByOrigin[primaryServerOrigin()] ?? null)
}
