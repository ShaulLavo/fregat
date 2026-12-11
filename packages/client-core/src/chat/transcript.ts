import * as v from 'valibot'
import {
  orchestrationSessionTranscriptSchema,
  type OrchestrationMessage,
  type OrchestrationProposedPlan,
  type OrchestrationSessionTranscript,
  type SessionId,
} from '@workspace/contracts'

import { requireEdenData } from '../transport/eden'
import { normalizeEdenDates } from '../transport/normalize-dates'
import type { Client } from '../transport/client'
import { messageMarkdown } from './message-markdown'
import { workLogEntryLabel } from './tool-label'
import { chatWorkLogEntries, type ChatWorkLogEntry } from './work-log'

export async function readSessionTranscript(
  client: Client,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<OrchestrationSessionTranscript> {
  signal.throwIfAborted()
  const response = await client.orchestration['session-transcript'].get({
    query: { sessionId },
    fetch: { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) },
  })
  signal.throwIfAborted()
  return v.parse(
    orchestrationSessionTranscriptSchema,
    normalizeEdenDates(requireEdenData(response)),
  )
}

type TranscriptPart =
  | { readonly kind: 'message'; readonly createdAt: string; readonly message: OrchestrationMessage }
  | { readonly kind: 'step'; readonly createdAt: string; readonly entry: ChatWorkLogEntry }
  | {
      readonly kind: 'plan'
      readonly createdAt: string
      readonly plan: OrchestrationProposedPlan
    }

const ROLE_HEADINGS: Record<OrchestrationMessage['role'], string> = {
  assistant: 'Assistant',
  system: 'System',
  user: 'User',
}

/** Readable: messages and plans in full, each work step as its one-line label. */
export function transcriptMarkdown(transcript: OrchestrationSessionTranscript) {
  const { session } = transcript
  const lines = [
    `# ${session.title}`,
    '',
    `- Session: \`${session.id}\``,
    `- Model: \`${session.modelSelection.model}\``,
    `- Started: ${session.createdAt}`,
  ]
  let inStepGroup = false
  for (const part of transcriptParts(transcript)) {
    if (part.kind === 'step') {
      if (!inStepGroup) lines.push('')
      lines.push(stepLine(part.entry))
      inStepGroup = true
      continue
    }
    inStepGroup = false
    lines.push('', ...partLines(part))
  }

  return `${lines.join('\n').trimEnd()}\n`
}

function transcriptParts(transcript: OrchestrationSessionTranscript): TranscriptPart[] {
  const parts: TranscriptPart[] = transcript.session.messages
    .map<TranscriptPart>((message) => ({
      kind: 'message' as const,
      createdAt: message.createdAt,
      message,
    }))
    .concat(
      chatWorkLogEntries({ activities: transcript.session.activities })
        .filter((entry) => !entry.plan)
        .map((entry) => ({ kind: 'step' as const, createdAt: entry.createdAt, entry })),
      transcript.proposedPlans.map((plan) => ({
        kind: 'plan' as const,
        createdAt: plan.createdAt,
        plan,
      })),
    )
  // A stable sort keeps each source's own order for rows stamped the same instant.
  return parts.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))
}

function partLines(part: Exclude<TranscriptPart, { kind: 'step' }>) {
  if (part.kind === 'plan') return ['## Plan', '', part.plan.planMarkdown.trim()]

  const { message } = part
  const attachments = message.attachments.map((attachment) => attachment.name)
  return [
    `## ${ROLE_HEADINGS[message.role]}`,
    '',
    messageMarkdown(message).trim() || '_(no text)_',
  ].concat(attachments.length > 0 ? ['', `Attachments: ${attachments.join(', ')}`] : [])
}

function stepLine(entry: ChatWorkLogEntry) {
  const label = workLogEntryLabel(entry, false)
  const command = entry.command?.split('\n')[0]?.trim()
  return command ? `- ${label}: ${inlineCode(command)}` : `- ${label}`
}

function inlineCode(value: string) {
  let longestRun = 0
  for (const [run] of value.matchAll(/`+/g)) longestRun = Math.max(longestRun, run.length)
  const fence = '`'.repeat(longestRun + 1)
  const padding = longestRun > 0 ? ' ' : ''
  return `${fence}${padding}${value}${padding}${fence}`
}
