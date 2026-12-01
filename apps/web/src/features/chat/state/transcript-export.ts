import { isCancelledError, queryOptions } from '@tanstack/react-query'
import type { ScopedSessionRef } from '@workspace/contracts'

import { readSessionTranscript, transcriptMarkdown } from '@workspace/client-core/chat/transcript'
import { clientLogContext } from '@/lib/environments/log-context'
import { observeClientOperation } from '@/lib/client-logging/client-logging'
import { downloadTextFile } from '@/features/chat/utils/composer/download-text-file'
import { sessionTranscriptKeys } from '@/features/chat/utils/query-keys'
import {
  transcriptFilename,
  transcriptJson,
  type TranscriptFormat,
} from '@/features/chat/utils/timeline/transcript-export'
import { copyTextToClipboard } from '@/lib/platform/clipboard'
import { confirmedEnvironmentOrigin } from '@/lib/environments/state/domain'
import { clientForQueryClient, queryClientFor } from '@/lib/environments/state/query-clients'
import { errorMessage } from '@/lib/errors/error-message'
import { toastError } from '@/lib/error-feedback/toast-error'
import { isAbortError } from '@/lib/utils/abort-error'

const MIME_TYPES: Record<TranscriptFormat, string> = {
  json: 'application/json',
  markdown: 'text/markdown',
}

function sessionTranscriptQueryOptions(ref: ScopedSessionRef) {
  return queryOptions({
    queryKey: sessionTranscriptKeys.transcript(ref.environmentId, ref.sessionId),
    queryFn: ({ client, signal }) =>
      observeTranscriptRead(ref, clientForQueryClient(client), signal),
    // Every export reads the session as it is now, and a long transcript is not
    // worth holding once it has been written out.
    gcTime: 0,
    staleTime: 0,
  })
}

function observeTranscriptRead(
  ref: ScopedSessionRef,
  client: ReturnType<typeof clientForQueryClient>,
  signal: AbortSignal,
) {
  return observeClientOperation(
    {
      ...clientLogContext(client),
      action: 'chat.session_transcript.http',
      area: 'chat',
      sessionId: ref.sessionId,
      signal,
    },
    () => readSessionTranscript(client, ref.sessionId, signal),
    (transcript) => ({
      activityCount: transcript.session.activities.length,
      messageCount: transcript.session.messages.length,
    }),
  )
}

export async function downloadSessionTranscript(ref: ScopedSessionRef, format: TranscriptFormat) {
  const transcript = await readTranscript(ref)
  if (!transcript) return

  const text = format === 'markdown' ? transcriptMarkdown(transcript) : transcriptJson(transcript)
  downloadTextFile(transcriptFilename(transcript.session.title, format), text, MIME_TYPES[format])
}

export async function copySessionTranscript(ref: ScopedSessionRef) {
  const transcript = await readTranscript(ref)
  if (!transcript) return

  await copyTextToClipboard(transcriptMarkdown(transcript), 'conversation')
}

async function readTranscript(ref: ScopedSessionRef) {
  try {
    const queryClient = queryClientFor(confirmedEnvironmentOrigin(ref.environmentId))
    return await queryClient.query(sessionTranscriptQueryOptions(ref))
  } catch (error) {
    if (isCancelledError(error) || isAbortError(error)) return null
    toastError('Could not read the conversation', {
      description: errorMessage(error, 'The session transcript could not be loaded.'),
    })
    return null
  }
}
