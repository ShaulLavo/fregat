import type { NavigationResult } from '@/lib/navigation/result'
export function supersededNavigation(): Promise<NavigationResult> {
  return Promise.resolve({ status: 'superseded' })
}
