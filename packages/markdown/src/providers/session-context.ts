import { createContext } from 'react'

import type { MarkdownSessionAcquirer } from '../utils/session'

/** A host supplies its initialized Markdown session acquirer; unscoped mounts use the default Tree-sitter session. */
export const MarkdownSessionContext = createContext<MarkdownSessionAcquirer | null>(null)
