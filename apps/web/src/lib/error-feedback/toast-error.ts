import { toast, type ExternalToast } from 'sonner'

import type { AgentErrorInput } from '@/lib/client-logging/agent-error-report'
import { createAgentErrorActions } from '@/lib/error-feedback/fix-with-agent'

const copyError = createAgentErrorActions().fixWithAgent
let fixWithAgent = copyError

export function bindErrorToastAction(action: typeof copyError) {
  fixWithAgent = action
  return () => {
    if (fixWithAgent === action) fixWithAgent = copyError
  }
}

/** An error toast whose action hands the failure to an agent; `error` adds the catalog fields. */
export function toastError(
  title: string,
  options: ExternalToast = {},
  error: Partial<AgentErrorInput> = {},
) {
  const message = typeof options.description === 'string' ? options.description : title
  const report = { message, title, ...error }
  const fix = fixWithAgent
  return toast.error(title, {
    action: { label: 'Fix with AI', onClick: () => void fix(report) },
    ...options,
  })
}
