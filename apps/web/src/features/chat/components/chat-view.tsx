import { ComposerRootsContext } from '@/lib/chat-session/composer-attach/providers/roots-context'
import { ChatWorkspaceRootContext } from '@/features/chat/providers/workspace-root-context'
import { LoadingState } from '@workspace/ui/components/loading-state'
import { useChatProjection } from '@/lib/chat-session/hooks/use-chat-projection'
import { useComposerConnection } from '@/features/chat/hooks/composer/use-composer-connection'
import { ComposerActivityStatus } from '@/features/chat/components/composer/composer-activity-status'
import {
  composerPendingAction,
  correctionUnavailableReason,
} from '@/features/chat/utils/composer/composer-state'
import type { ModelSelection, SessionId } from '@workspace/contracts'
import { use, useEffect, useMemo, useState } from 'react'

import { notifyChatCommandError } from '@/lib/chat-session/utils/notify-command-error'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { createProjectDefaultModelCommand } from '@workspace/client-core/chat/commands'
import { dispatchChatCommand } from '@/lib/chat-session/utils/command-dispatch'
import { isChatSessionBusy } from '@workspace/client-core/chat/session-busy'
import { createChatSessionSelector } from '@workspace/client-core/chat/selectors'
import { useOptimisticMessages } from '@/features/chat/hooks/timeline/use-optimistic-messages'
import { ChatTransportContext } from '@/lib/chat-session/providers/transport-context'
import { ChatInput } from './composer/chat-input'
import { QueuedMessages } from './timeline/queued-messages'
import { useSessionComposer } from '../hooks/composer/use-session-composer'
import { ImportedChatNotice } from '@/features/chat/components/timeline/imported-chat-notice'
import { CheckpointRevertDialog } from '@/features/chat/components/checkpoint-revert-dialog'
import { ChatRuntimeStatus } from './chat-runtime-status'
import { MessagesTimeline } from './timeline/messages-timeline'
import { PendingApprovalPanel } from './requests/pending-approval-panel'
import { PendingUserInputPanel } from './requests/pending-user-input-panel'
import { PlanFollowUpBanner } from './requests/plan-follow-up-banner'
import { ChatComposerModesProvider } from '../providers/composer-modes-provider'
import { ChatPendingRequestsProvider } from '@/features/chat/components/requests/pending-requests-provider'
import { ChatPlanFollowUpProvider } from '@/features/chat/components/requests/plan-follow-up-provider'
import { ChatTimelineActionsProvider } from '@/features/chat/components/timeline/timeline-actions-provider'
import type { ChatInputDraftTarget } from '../state/chat-input-draft-store'
import { useCheckpointRewind } from '@/features/chat/hooks/timeline/use-checkpoint-rewind'
import { errorMessage } from '@/lib/errors/error-message'
import { carryOnPayload, tryAgainPayload } from '@/features/chat/utils/timeline/turn-retry'

export function ChatView({
  activeSessionId,
  switching = false,
  transport,
  onSessionCreated,
  rootPath,
}: {
  switching?: boolean
  activeSessionId: SessionId | null
  transport: ChatSessionRuntime
  /**
   * Puts a session this view created — splitting a plan off to build it — on
   * screen. Each host keeps its own selection, so only it can honour this.
   */
  onSessionCreated: (sessionId: SessionId) => void
  rootPath: string
}) {
  // Manual memo: the store keys on this selector's identity, and the compiler's cache is a cache, not an identity
  // guarantee — a recompute hands it a cold value every render.
  const sessionSelector = useMemo(
    () => createChatSessionSelector(activeSessionId),
    [activeSessionId],
  )
  // The same target ChatInput builds for itself, so a mode pick lands on the
  // draft the send path reads. Stable identity is required: it feeds the
  // composer modes context value.
  const draftTarget: ChatInputDraftTarget = {
    environmentId: transport.environmentId,
    draftKey: activeSessionId,
    rootPath,
  }
  const outerRoots = use(ComposerRootsContext)
  const session = useChatProjection(transport.environmentId, sessionSelector)
  const currentDetail = useChatProjection(
    transport.environmentId,
    (state) =>
      activeSessionId !== null && state.sessionDetailSequenceById[activeSessionId] !== undefined,
  )
  const optimisticMessages = useOptimisticMessages(transport.environmentId, activeSessionId)
  const sessionKey = `${transport.environmentId}:${activeSessionId}`
  const [sendFailure, setSendFailure] = useState<{ sessionKey: string; message: string } | null>(
    null,
  )
  const sendError = sendFailure?.sessionKey === sessionKey ? sendFailure.message : null
  const setSendError = (message: string | null) =>
    setSendFailure(message ? { sessionKey, message } : null)
  const rewind = useCheckpointRewind(transport, activeSessionId)
  const revertingCheckpoint = rewind.isPending
  const [pendingCheckpoint, setPendingCheckpoint] = useState<{
    turnCount: number
    messageId: string
  } | null>(null)
  const [previousSessionKey, setPreviousSessionKey] = useState(sessionKey)
  if (previousSessionKey !== sessionKey) {
    setPreviousSessionKey(sessionKey)
    setSendFailure(null)
    setPendingCheckpoint(null)
  }
  const busy = isChatSessionBusy(session)
  const connection = useComposerConnection(transport, activeSessionId)
  let disabledReason = connection.kind === 'live' ? null : connection.label
  if (switching) disabledReason = 'Opening conversation…'
  const composer = useSessionComposer({
    transport,
    session,
    target: draftTarget,
    blocked: disabledReason !== null || !currentDetail || revertingCheckpoint,
  })
  const { sending, interrupting } = composer
  // Stable identity is required because this is part of the timeline action context value.
  const handleRevertToCheckpoint = (turnCount: number, messageId: string) => {
    if (!currentDetail || !session || revertingCheckpoint) return
    if (busy) {
      setSendError('Stop the agent before rewinding.')
      return
    }
    setPendingCheckpoint({ turnCount, messageId })
  }

  const projectId = session?.project.id
  // Stable identity is required because this is part of the model picker context value.
  const handlePersistModelSelection = (next: ModelSelection) => {
    if (!projectId) return

    void dispatchChatCommand({
      action: 'chat.project.default_model.set',
      command: createProjectDefaultModelCommand({
        defaultModelSelection: next,
        projectId,
      }),
      dispatchCommand: transport.dispatchCommand,
      onFailed: (error) => notifyChatCommandError(error, 'Could not save the default model'),
    })
  }

  useEffect(() => {
    if (!activeSessionId || transport.closed) return

    return transport.retainSessionDetail(activeSessionId)
  }, [activeSessionId, transport])

  if (!activeSessionId || !session) {
    return (
      <LoadingState
        className='flex min-h-0 flex-1 flex-col gap-4 p-4'
        label={activeSessionId ? 'Loading session' : 'Preparing workspace chat'}
      >
        {/* Only the user message is a bubble; an assistant reply is plain text. */}
        <div className='skeleton-sweep ml-auto h-12 w-2/3 rounded-lg' />
        <div className='skeleton-sweep h-24 w-3/4 rounded-md' />
      </LoadingState>
    )
  }

  const tryAgain = tryAgainPayload(session)

  function handleConfirmRevert(restoreFiles: boolean) {
    if (
      !currentDetail ||
      !session ||
      pendingCheckpoint === null ||
      busy ||
      sending ||
      revertingCheckpoint
    )
      return
    const message = session.messages.find((entry) => entry.id === pendingCheckpoint.messageId)
    if (!message || message.role !== 'user') return
    setSendError(null)
    // The held confirm is the decision; the timeline shows the restore from here.
    setPendingCheckpoint(null)
    rewind.mutate(
      {
        message,
        turnCount: pendingCheckpoint.turnCount,
        restoreFiles,
        target: { ...draftTarget, draftKey: session.id },
      },
      {
        onError: (error) => setSendError(errorMessage(error, 'Could not rewind this session.')),
      },
    )
  }

  return (
    <ComposerRootsContext
      value={outerRoots.concat([session.worktree.path, session.worktree.canonicalPath])}
    >
      <section className='flex min-h-0 flex-1 flex-col'>
        <CheckpointRevertDialog
          turnCount={pendingCheckpoint?.turnCount ?? null}
          disabled={busy || sending || revertingCheckpoint}
          pending={revertingCheckpoint}
          onCancel={() => setPendingCheckpoint(null)}
          onConfirm={handleConfirmRevert}
          canRestoreFiles={session.worktree.kind === 'linked'}
          error={
            rewind.isError ? errorMessage(rewind.error, 'Could not rewind this session.') : null
          }
        />
        <ChatWorkspaceRootContext value={session.worktree}>
          <ChatTransportContext value={transport}>
            <ChatTimelineActionsProvider
              retry={{
                blocked: busy || composer.sendBlocked,
                carryOn: () => void composer.send(carryOnPayload(session)),
                tryAgain: tryAgain ? () => void composer.send(tryAgain) : null,
              }}
              revertToCheckpoint={handleRevertToCheckpoint}
            >
              <MessagesTimeline
                checkpointRevertPending={switching || revertingCheckpoint || !currentDetail}
                optimisticMessages={optimisticMessages}
                session={session}
              />
            </ChatTimelineActionsProvider>
          </ChatTransportContext>
        </ChatWorkspaceRootContext>
        <ChatRuntimeStatus
          key={sessionKey}
          commandFailure={sendError ?? composer.error}
          session={session}
        />
        {/* The panels sit above the composer rather than inside it: each one is a
          request holding the turn open, so it stays visible while the user
          types their answer. */}
        <ChatComposerModesProvider
          dispatchCommand={transport.dispatchCommand}
          draftTarget={draftTarget}
          sessionId={session.id}
        >
          <ChatPendingRequestsProvider
            disabledReason={disabledReason}
            transport={transport}
            sessionId={session.id}
          >
            <ComposerActivityStatus
              connection={connection}
              pendingAction={composerPendingAction({
                sending,
                interrupting,
                awaitingProjection: optimisticMessages.length > 0 && !busy,
                session,
              })}
              session={session}
            />
            <PendingApprovalPanel />
            <PendingUserInputPanel />
            <ChatPlanFollowUpProvider
              key={`plan:${sessionKey}`}
              draftTarget={draftTarget}
              disabledReason={
                disabledReason ??
                (sending || revertingCheckpoint ? 'Finishing the current action…' : null)
              }
              transport={transport}
              onSessionCreated={onSessionCreated}
              sessionId={session.id}
            >
              <PlanFollowUpBanner draftTarget={draftTarget} />
            </ChatPlanFollowUpProvider>
            {session.origin === 'discovered' && !session.latestTurn && !session.runtime ? (
              <ImportedChatNotice />
            ) : null}
            <QueuedMessages
              messages={composer.queue}
              disabled={composer.sendBlocked}
              onSendNow={composer.sendNow}
              onRestore={composer.restore}
            />
            <ChatInput
              key={`composer:${sessionKey}`}
              busy={busy}
              correctionDisabledReason={correctionUnavailableReason(session)}
              disabledReason={disabledReason}
              pendingAction={composerPendingAction({
                sending,
                interrupting,
                awaitingProjection: optimisticMessages.length > 0 && !busy,
                session,
              })}
              disabled={
                switching ||
                sending ||
                interrupting ||
                revertingCheckpoint ||
                (!busy && session.worktree.lifecycle.state !== 'ready')
              }
              draftKey={session.id}
              error={null}
              interactionMode={session.interactionMode}
              modelSelection={session.modelSelection}
              sessionProviderInstanceId={session.modelSelection.providerInstanceId}
              rootPath={rootPath}
              runtimeMode={session.runtimeMode}
              onPersistModelSelection={handlePersistModelSelection}
              onStop={composer.stop}
              onSubmit={composer.send}
            />
          </ChatPendingRequestsProvider>
        </ChatComposerModesProvider>
      </section>
    </ComposerRootsContext>
  )
}
