import { useNavigation } from '@/hooks/use-navigation'
import { useMemo } from 'react'

import { createComposerAttach } from '@/features/chat/state/composer-attach'
import { useCommandBus } from '@/keymap/hooks/use-command-bus'
import type { ComposerAttach } from '@/lib/chat-session/composer-attach/providers/context'

export function useComposerAttach(): ComposerAttach {
  const bus = useCommandBus()
  const { startComposerDraft } = useNavigation()

  // Manual memo: DiagnosticFixProvider keys its useMemo on this context value.
  return useMemo(() => createComposerAttach(bus, startComposerDraft), [bus, startComposerDraft])
}
