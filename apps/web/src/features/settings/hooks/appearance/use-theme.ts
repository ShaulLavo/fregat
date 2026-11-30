import { use } from 'react'

import { requireContext } from '@/lib/errors/require-context'

import { ThemeContext } from '@/features/settings/state/theme-context'

export function useTheme() {
  const context = use(ThemeContext)
  requireContext(context, 'useTheme must be used within AppearanceProvider')
  return context
}
