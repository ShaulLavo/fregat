import { createContext } from 'react'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'

export const ChatTransportContext = createContext<ChatSessionRuntime | null>(null)
