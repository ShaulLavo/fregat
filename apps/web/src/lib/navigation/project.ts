import type { ConfirmedMachine } from '@/lib/environments/utils/machines'
import type { NavigationResult } from '@/lib/navigation/result'
import type { ProjectRegistrationResult } from '@workspace/contracts'

export type OpenMachineProject = (
  machine: ConfirmedMachine,
  path: string,
) => Promise<{
  readonly opened: NavigationResult
  readonly project: ProjectRegistrationResult | null
}>
