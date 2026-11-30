import { createContext } from 'react'
import type { CommandRuntimeBinding } from '../../state/command-runtime-binding'

export const CommandBindingContext = createContext<CommandRuntimeBinding | null>(null)
