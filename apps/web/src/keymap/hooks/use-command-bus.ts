import { use } from 'react'

import { CommandBusContext } from '@/keymap/providers/bus-context'
import { requireContext } from '@/lib/errors/require-context'

export function useCommandBus() {
  const bus = use(CommandBusContext)
  requireContext(bus, 'CommandBusProvider is missing')
  return bus
}
