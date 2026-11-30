import { useState, type ReactNode } from 'react'

import { CommandBusContext } from '@/keymap/providers/bus-context'
import { CommandBindingContext } from './binding-context'
import { createAppCommandBus } from './bus'
import type { CommandRuntimeBinding } from '../../state/command-runtime-binding'

export function CommandBusProvider({
  binding,
  children,
}: {
  readonly binding: CommandRuntimeBinding
  readonly children: ReactNode
}) {
  const [bus] = useState(() => createAppCommandBus(binding.capture))
  return (
    <CommandBindingContext value={binding}>
      <CommandBusContext value={bus}>{children}</CommandBusContext>
    </CommandBindingContext>
  )
}
