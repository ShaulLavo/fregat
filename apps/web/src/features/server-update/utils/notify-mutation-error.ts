import { createMutationErrorNotifier } from '@/lib/error-feedback/notify-mutation-error'

export const notifyMutationError = createMutationErrorNotifier({
  area: 'server-update',
  title: 'Restart failed',
})
