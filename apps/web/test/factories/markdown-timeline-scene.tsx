import type { ChatSession } from '@workspace/client-core/chat/types'
import { useEffect, useLayoutEffect, useState } from 'react'

import { ChatInput } from '@/features/chat/components/composer/chat-input'
import { MessagesTimeline } from '@/features/chat/components/timeline/messages-timeline'
import { ChatComposerModesProvider } from '@/features/chat/providers/composer-modes-provider'
import { ChatProviderSignInProvider } from '@/features/chat/components/providers/provider-sign-in-provider'
import { ChatTimelineActionsProvider } from '@/features/chat/components/timeline/timeline-actions-provider'
import { ChatTransportContext } from '@/lib/chat-session/providers/transport-context'
import { createChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { activeServerOrigin } from '@/lib/environments/client'
import { createClientInvariantError } from '@/lib/errors/structured-errors'
import { TEST_ENVIRONMENT_ID } from './chat'

export function ProductionMarkdownTimeline({
  session,
  revision,
  onCommitted,
}: {
  readonly session: ChatSession
  readonly revision: number
  readonly onCommitted: (timestamp: number) => void
}) {
  const [transport] = useState(() => createChatSessionRuntime(activeServerOrigin()))
  useEffect(() => () => transport.close(), [transport])
  useLayoutEffect(() => onCommitted(performance.now()), [onCommitted, revision])
  const busy = session.messages.at(-1)?.streaming ?? false
  return (
    <ChatTransportContext value={transport}>
      <ChatTimelineActionsProvider
        retry={{ blocked: true, carryOn: rejectAction, tryAgain: null }}
        revertToCheckpoint={rejectAction}
      >
        <ChatProviderSignInProvider>
          <section
            className='flex h-full min-h-0 flex-col'
            data-markdown-production-timeline='true'
          >
            <div className='flex min-h-0 flex-1 flex-col'>
              <MessagesTimeline optimisticMessages={[]} session={session} />
            </div>
            <ChatComposerModesProvider
              dispatchCommand={rejectAction}
              draftTarget={{
                environmentId: TEST_ENVIRONMENT_ID,
                draftKey: 'markdown-production',
                rootPath: 'repo',
              }}
              sessionId={session.id}
            >
              <ChatInput
                busy={busy}
                disabled={false}
                draftKey='markdown-production'
                error={null}
                interactionMode='default'
                modelSelection={null}
                onPersistModelSelection={rejectAction}
                onStop={rejectAction}
                onSubmit={rejectAction}
                rootPath='repo'
                runtimeMode='full-access'
              />
            </ChatComposerModesProvider>
          </section>
        </ChatProviderSignInProvider>
      </ChatTimelineActionsProvider>
    </ChatTransportContext>
  )
}

function rejectAction(): never {
  throw createClientInvariantError('A production timeline command was invoked')
}
