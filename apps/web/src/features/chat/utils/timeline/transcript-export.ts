import type { OrchestrationSessionTranscript } from '@workspace/contracts'

export type TranscriptFormat = 'markdown' | 'json'

/** Complete: everything the projection holds, as it holds it. */
export function transcriptJson(transcript: OrchestrationSessionTranscript) {
  return `${JSON.stringify(transcript, null, 2)}\n`
}

export function transcriptFilename(title: string, format: TranscriptFormat) {
  const stem =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'session'
  return `${stem}.${format === 'markdown' ? 'md' : 'json'}`
}
