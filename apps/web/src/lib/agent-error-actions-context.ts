import { createContext } from 'react'

import { createAgentErrorActions } from '@/lib/fix-with-agent'

export const AgentErrorActionsContext = createContext(createAgentErrorActions())
