import { createMutationErrorNotifier } from '@/lib/error-feedback/notify-mutation-error'

export const notifyHistoryError = createMutationErrorNotifier({
  area: 'editor',
  title: 'History command failed',
})
