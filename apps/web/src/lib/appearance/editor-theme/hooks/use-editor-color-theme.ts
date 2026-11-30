import { use } from 'react'

import { EditorColorThemeContext } from '@/lib/appearance/editor-theme/providers/context'
import { requireContext } from '@/lib/errors/require-context'

export function useEditorColorTheme() {
  const colorTheme = use(EditorColorThemeContext)
  requireContext(colorTheme, 'useEditorColorTheme must be used within an EditorColorThemeProvider')
  return colorTheme
}
