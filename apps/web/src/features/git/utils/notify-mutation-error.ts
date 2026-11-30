import { createMutationErrorNotifier } from '@/lib/error-feedback/notify-mutation-error'

export const notifyMutationError = createMutationErrorNotifier({
  area: 'git',
  title: 'Git command failed',
})
