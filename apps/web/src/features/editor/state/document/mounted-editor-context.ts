import { createContext } from 'react'

import type { MountedEditorRegistry } from '@/features/editor/state/document/mounted-editor-registry'

export const MountedEditorContext = createContext<MountedEditorRegistry | null>(null)
