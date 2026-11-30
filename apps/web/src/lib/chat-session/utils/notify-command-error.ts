import { createMutationErrorNotifier } from '@/lib/error-feedback/notify-mutation-error'

export function notifyChatCommandError(error: unknown, title: string) {
  createMutationErrorNotifier({ area: 'chat', title })(error)
}
