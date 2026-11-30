import { createContext } from 'react'

import { createAgentErrorActions } from '@/lib/error-feedback/fix-with-agent'

export const AgentErrorActionsContext = createContext(createAgentErrorActions())
