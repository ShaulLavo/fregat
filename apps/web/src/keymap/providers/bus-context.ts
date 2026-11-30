import { createContext } from 'react'

import type { CommandDispatchTicket, CommandInvocation } from '@/keymap/state/command-bus'
import type { PlatformCommandSnapshot, PlatformCommandTarget } from '@/keymap/state/targets'
import type { PlatformCommandId } from '@/keymap/types'

type CommandInspection =
  | {
      readonly status: 'ready'
      readonly snapshot: PlatformCommandSnapshot
      readonly target: PlatformCommandTarget
    }
  | {
      readonly status: 'disabled'
      readonly reason: string
      readonly snapshot: PlatformCommandSnapshot | null
      readonly target: PlatformCommandTarget | null
    }

export type PlatformCommandBus = {
  readonly capture: (invocation: CommandInvocation) => {
    readonly dispatch: (id: PlatformCommandId) => CommandDispatchTicket
    readonly inspect: (id: PlatformCommandId) => CommandInspection
  }
  readonly dispatch: (id: PlatformCommandId, invocation: CommandInvocation) => CommandDispatchTicket
}

export const CommandBusContext = createContext<PlatformCommandBus | null>(null)
