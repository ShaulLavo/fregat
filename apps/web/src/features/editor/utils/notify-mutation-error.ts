import { createMutationErrorNotifier } from '@/lib/error-feedback/notify-mutation-error'

export const notifyMutationError = createMutationErrorNotifier({
  area: 'editor',
  title: 'Save failed',
})
