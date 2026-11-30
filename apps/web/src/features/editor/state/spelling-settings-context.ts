import { createContext } from 'react'

type AcceptSpellingWord = (word: string, target: 'user' | 'workspace') => void

export const EditorSpellingSettingsContext = createContext<AcceptSpellingWord | null>(null)
