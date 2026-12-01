import { useEffect, useState } from 'react'
import type { Client } from '@workspace/client-core/transport/client'
import type {
  BatchEditResult,
  WorkspaceSearchMatch,
  WorkspaceSearchQuery,
} from '@workspace/contracts'
import { recordObservabilityInfo } from '@workspace/observability'
import { useCommandFocus } from '@/commands/hooks/use-command-focus'
import { useCommands } from '@/commands/hooks/use-commands'
import { Dialog } from '@/components/dialog'
import { Prompt } from '@/components/prompt'
import { LoadingState } from '@/components/loading-state'
import { connectionFailure } from '@/connection/utils/failure'
import {
  prepareReplacement,
  applyReplacement,
  type ReplacementPlan,
} from '@/search/state/replacement'
import type { Theme } from '@/theme/utils/theme'

type PartialResult = Extract<BatchEditResult, { status: 'partial' }>

type Phase =
  | { kind: 'editing' }
  | { kind: 'preparing' }
  | { kind: 'preview'; plan: ReplacementPlan }
  | { kind: 'applying'; plan: ReplacementPlan }
  | { kind: 'partial'; result: PartialResult }
export function ReplaceDialog({
  client,
  query,
  matches,
  searchKind,
  searchTruncated,
  theme,
  onClose,
  onApplied,
}: {
  client: Client
  query: WorkspaceSearchQuery
  matches: readonly WorkspaceSearchMatch[]
  searchKind: 'empty' | 'loading' | 'ready' | 'failed'
  searchTruncated: boolean
  theme: Theme
  onClose: () => void
  onApplied: () => void
}) {
  const [replacement, setReplacement] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [phase, setPhase] = useState<Phase>({ kind: 'editing' })
  const [message, setMessage] = useState('')
  const [lifetime] = useState(() => new AbortController())
  const commands = useCommands()
  useEffect(() => () => lifetime.abort(), [lifetime])
  useCommandFocus(
    {
      ...commands.focus.getSnapshot().scope,
      id: 'search-replace-input',
      area: 'dialog',
      textEntry: true,
      overlay: true,
      focus: () => true,
    },
    true,
  )
  const busy = phase.kind === 'preparing' || phase.kind === 'applying'
  async function submit(value: string) {
    setMessage('')
    try {
      if (phase.kind === 'editing') {
        setPhase({ kind: 'preparing' })
        const plan = await prepareReplacement({
          client,
          query,
          matches,
          replacement: value,
          signal: lifetime.signal,
        })
        if (!lifetime.signal.aborted) setPhase({ kind: 'preview', plan })
        return
      }
      if (phase.kind !== 'preview' || value !== 'replace' || !phase.plan.operations.length) return
      setPhase({ kind: 'applying', plan: phase.plan })
      const result = await applyReplacement(phase.plan)
      // `searchKind`/`searchTruncated` are what the enabling gate saw. Constant
      // today, so a regression in that gate shows up here.
      recordObservabilityInfo('tui.search.replace', {
        area: 'search',
        matchCount: matches.length,
        operationCount: phase.plan.operations.length,
        outcome: result.status,
        path: query.path,
        replacedCount: phase.plan.changedCount,
        searchKind,
        searchTruncated,
        skippedCount: phase.plan.skippedCount,
        unchangedCount: phase.plan.unchangedCount,
      })
      if (lifetime.signal.aborted) return
      if (result.status === 'partial') {
        setPhase({ kind: 'partial', result })
        return
      }
      onApplied()
    } catch (error) {
      if (lifetime.signal.aborted) return
      setMessage(connectionFailure(error).message)
      setPhase({ kind: 'editing' })
    }
  }
  const preview = phase.kind === 'preview' || phase.kind === 'applying'
  let instructions = `Replace ${JSON.stringify(query.query)} with the text below. Empty text deletes matches.`
  if (preview) {
    instructions =
      phase.plan.operations.length > 0
        ? 'Review the resulting files. Type replace to apply them.'
        : 'No eligible changes to apply. Refresh search results and try again.'
  }
  if (phase.kind === 'partial') {
    instructions = 'Replacement stopped after a file error. Press Escape to close.'
  }
  return (
    <Dialog
      title='Replace workspace matches'
      theme={theme}
      onClose={() => {
        if (busy) return
        if (phase.kind === 'partial') {
          onApplied()
          return
        }
        onClose()
      }}
      width={100}
      height={25}
    >
      <text fg={theme.mutedForeground}>{instructions}</text>
      {phase.kind !== 'partial' && (
        <Prompt
          id='search-replace-input'
          value={preview ? confirmation : replacement}
          onChange={preview ? setConfirmation : setReplacement}
          onSubmit={(value) => {
            void submit(value)
          }}
          theme={theme}
          disabled={busy}
        />
      )}
      {busy && (
        <LoadingState
          theme={theme}
          label={phase.kind === 'preparing' ? 'Preparing replacement…' : 'Applying replacement…'}
        />
      )}
      {phase.kind === 'partial' && (
        <box flexDirection='column'>
          <text fg={theme.destructive}>
            Failed on {phase.result.failed.path}: {phase.result.failed.message}
          </text>
          <text fg={theme.info}>
            Applied: {phase.result.applied.length} · Untouched: {phase.result.unattempted.length}
          </text>
          {phase.result.applied.map((item) => (
            <text key={item.index} fg={theme.primary}>
              Changed: {item.path}
            </text>
          ))}
        </box>
      )}
      {preview && <text fg={theme.info}>{previewCountSummary(phase.plan)}</text>}
      {preview && (
        <scrollbox flexGrow={1} minHeight={0}>
          {phase.plan.operations.map((operation) => (
            <box key={operation.index} flexDirection='column'>
              <text fg={theme.primary}>{'path' in operation ? operation.path : ''}</text>
              {operation.kind === 'write' && <text fg={theme.foreground}>{operation.text}</text>}
            </box>
          ))}
        </scrollbox>
      )}
      {message && <text fg={theme.destructive}>{message}</text>}
    </Dialog>
  )
}

function previewCountSummary(plan: ReplacementPlan) {
  const parts = [`${plan.changedCount} matches in ${plan.operations.length} files`]
  if (plan.unchangedCount > 0) parts.push(`${plan.unchangedCount} unchanged`)
  if (plan.skippedCount > 0) parts.push(`${plan.skippedCount} skipped`)
  return parts.join(' · ')
}
