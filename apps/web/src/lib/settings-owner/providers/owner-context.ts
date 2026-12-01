import { createContext } from 'react'
import type { SettingsOwner } from '@workspace/client-core/settings/owner'

export const SettingsOwnerContext = createContext<SettingsOwner | null>(null)
