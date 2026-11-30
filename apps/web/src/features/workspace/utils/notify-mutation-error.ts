import { createMutationErrorNotifier } from '@/lib/error-feedback/notify-mutation-error'

export const notifyMutationError = createMutationErrorNotifier({
  area: 'workspace',
  title: 'Workspace action failed',
})
