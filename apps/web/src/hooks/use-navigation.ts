import { use } from 'react'
import { NavigationContext } from '@/lib/navigation/context'
import { requireContext } from '@/lib/errors/require-context'

export function useNavigation() {
  const navigation = use(NavigationContext)
  requireContext(navigation, 'NavigationProvider is missing.')
  return navigation
}
