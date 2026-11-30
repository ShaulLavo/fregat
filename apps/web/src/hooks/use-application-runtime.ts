import { use } from 'react'
import { ApplicationRuntimeContext } from '@/lib/application/runtime-context'
import { requireContext } from '@/lib/errors/require-context'

export function useApplicationRuntime() {
  const application = use(ApplicationRuntimeContext)
  requireContext(application, 'ApplicationRuntimeProvider is missing')
  return application
}
