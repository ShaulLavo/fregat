import * as v from 'valibot'
import {
  commandIdSchema,
  errorStringField,
  eventIdSchema,
  type OrchestrationCommand,
} from '@workspace/contracts'
import { recordChatPipelineWarning } from '../../observability/chat-pipeline'
import type { OrchestrationProjectedSession } from '../read-model'
import { internalCommandKey } from '../utils/repository-ids'
import type { OrchestrationProvider } from './provider-port'

export async function recoverSettledSessionRuntime(options: {
  readonly session: OrchestrationProjectedSession
  readonly providerService: OrchestrationProvider | null | undefined
  readonly enqueue: (command: OrchestrationCommand) => Promise<unknown>
  readonly isStillSettled: (sessionId: OrchestrationProjectedSession['id']) => boolean
}) {
  const { session, providerService, enqueue, isStillSettled } = options
  if (!providerService || !session.runtime || session.settledOverride !== 'settled') return
  // A stopped projection records intent; its provider can remain attached across a restart.
  try {
    if (!(await providerService.hasRuntime({ sessionId: session.id }))) return
  } catch (error) {
    await recordSettledReleaseFailure(enqueue, session, 'hasRuntime', error)
    return
  }
  await enqueue({
    type: 'session.runtime.stop',
    sessionId: session.id,
    onlyIfSettled: true,
    commandId: v.parse(
      commandIdSchema,
      internalCommandKey('settled-release-recovery', session.id, session.runtime.runtimeEpoch),
    ),
  })
  if (!isStillSettled(session.id)) return
  try {
    await providerService.stopRuntime({ sessionId: session.id })
  } catch (error) {
    await recordSettledReleaseFailure(enqueue, session, 'stopRuntime', error)
  }
}

async function recordSettledReleaseFailure(
  enqueue: (command: OrchestrationCommand) => Promise<unknown>,
  session: OrchestrationProjectedSession,
  operation: 'hasRuntime' | 'stopRuntime',
  error: unknown,
) {
  const runtimeEpoch = session.runtime?.runtimeEpoch
  if (!runtimeEpoch) return
  const code = errorStringField(error, 'code') ?? 'provider.SETTLED_RELEASE_FAILED'
  const key = internalCommandKey(
    'settled-release-failed',
    session.id,
    runtimeEpoch,
    operation,
    code,
  )
  const createdAt = session.settledAt ?? session.createdAt
  let evidenceError: unknown
  try {
    await enqueue({
      type: 'session.activity.append',
      commandId: v.parse(commandIdSchema, key),
      sessionId: session.id,
      createdAt,
      activity: {
        id: v.parse(eventIdSchema, key),
        sessionId: session.id,
        createdAt,
        turnId: null,
        tone: 'error',
        kind: 'provider.runtime.stop.failed',
        summary: 'Settled session provider cleanup needs a retry',
        payload: {
          operation,
          runtimeEpoch,
          code,
          why: 'The provider cleanup operation failed and its runtime may still be attached.',
          fix: 'Stop this session’s runtime again, or restart the server to retry cleanup.',
        },
      },
    })
  } catch (failure) {
    // Failure evidence must not prevent other sessions and reactors from recovering.
    evidenceError = failure
  }
  recordChatPipelineWarning('chat.pipeline.settled_release.recovery.failed', {
    sessionId: session.id,
    runtimeEpoch,
    operation,
    outcome: 'failed',
    retry: 'explicit-stop-or-next-restart',
    error,
    evidenceError,
  })
}
