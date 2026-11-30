import { primaryServerOrigin } from '@/lib/environments/client'
import { useEnvironmentsStore } from '@/lib/environments/store'

/** The name the primary server reports for its machine, once its descriptor has arrived. */
export function usePrimaryMachineLabel() {
  return useEnvironmentsStore((state) => state.entries[primaryServerOrigin()]?.label ?? null)
}
