import { createContext, useContext, type ComponentType } from 'react'

import type { MachineDefinition } from '@workspace/contracts'

export type MachineFormProps = {
  readonly name?: string
  readonly machine?: MachineDefinition
  readonly intent?: 'manage' | 'connect'
  readonly onCancel: () => void
  readonly onSaved: (name: string) => void
}

export const MachineFormContext = createContext<{
  readonly Form: ComponentType<MachineFormProps>
} | null>(null)

export function MachineForm(props: MachineFormProps) {
  const slots = useContext(MachineFormContext)
  return slots ? <slots.Form {...props} /> : null
}
