import { createContext } from 'react'
import type { CommandRuntimeBinding } from './runtime-binding'

export const CommandBindingContext = createContext<CommandRuntimeBinding | null>(null)
