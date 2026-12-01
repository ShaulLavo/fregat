import { createContext } from 'react'
import type { EditorTheme, VscodeTheme } from '@singapore-editor/core'
import type { VscodeThemeDefinition } from '@workspace/client-core/themes/registration'
import type { SettingsSubmission } from '@workspace/client-core/settings/intent-store'

export type EditorColorThemeState = {
  readonly appliedThemeContentHash: string | null
  readonly appliedThemeId: string | null
  readonly colorMode: 'light' | 'dark'
  readonly committedThemeId: string
  readonly definition: VscodeThemeDefinition | null
  readonly editorTheme: EditorTheme
  readonly registration: VscodeTheme | null
  readonly shikiTheme: string
  readonly shikiThemeResolver: () => string
  readonly selectedThemeId: string
  readonly selectTheme: (themeId: string, initiator?: string) => SettingsSubmission
}

export const EditorColorThemeContext = createContext<EditorColorThemeState | undefined>(undefined)
