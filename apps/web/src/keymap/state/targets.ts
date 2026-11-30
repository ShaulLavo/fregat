import type { EditorKeymapContext } from '@singapore-editor/core/editor'
import type { CommandTargetKind } from '@workspace/client-core/commands/metadata'
import { documentSourcePath } from '@/lib/documents/utils/capabilities'
import type {
  FocusPathSource,
  FocusService,
  FocusTargetSnapshot,
  FocusTargetToken,
  ResolvedFocusTarget,
} from '@/lib/focus/state/service'
import type { WorkspaceUiMode } from '@/lib/application/ui-mode'
import { editorCommandIdFromPlatform } from '@/keymap/editor-keymap'
import type { CommandInvocation, EditorCommandDefinition } from '@/keymap/state/command-bus'
import type { PlatformCommandId } from '@/keymap/types'
import type { CommandWhenSnapshot } from '@/keymap/utils/when'

export type PlatformCommandSnapshot = CommandWhenSnapshot & {
  readonly uiMode: WorkspaceUiMode
  readonly wallpaperEnabled: boolean
}

export type PlatformCommandTarget =
  | {
      readonly kind: 'diagnostic' | 'checkpoint-change'
      readonly token: FocusTargetToken
      readonly execute: () => boolean
      readonly logIdentity: string
    }
  | {
      readonly keymapContext: EditorKeymapContext | null
      readonly inputElement: HTMLElement | null
      readonly focusTarget: ResolvedFocusTarget
      readonly kind: 'editor'
      readonly logIdentity: string
      readonly token: FocusTargetToken
      readonly writable: boolean
    }
  | {
      readonly kind: 'workspace'
      readonly logIdentity: 'workspace'
    }

export function resolveCommandTarget(
  focus: FocusService,
  targetKind: CommandTargetKind,
  invocation: CommandInvocation,
  snapshot: PlatformCommandSnapshot,
): PlatformCommandTarget | null {
  if (targetKind === 'workspace') return { kind: 'workspace', logIdentity: 'workspace' }
  if (targetKind !== 'editor') {
    const action = targetKind === 'diagnostic' ? 'fixDiagnostic' : 'toggleCheckpointChange'
    const target = focus.resolveTarget({
      compatible: (candidate) => Boolean(candidate.capabilities[action]),
      origin: (invocation.origin as FocusTargetToken | null | undefined) ?? null,
      path: (invocation.event as FocusPathSource | null | undefined) ?? null,
    })
    const execute = target?.capabilities[action]
    return execute && target
      ? { kind: targetKind, execute, token: target.token, logIdentity: targetKind }
      : null
  }

  const focusTarget = focus.resolveTarget({
    compatible: editorTarget,
    exact: (target) => exactActiveEditor(target, snapshot),
    origin: (invocation.origin as FocusTargetToken | null | undefined) ?? null,
    path: (invocation.event as FocusPathSource | null | undefined) ?? null,
  })
  const capability = focusTarget?.capabilities.editor
  if (!focusTarget || !capability) return null

  return {
    keymapContext: capability.readKeymapContext?.() ?? null,
    inputElement: capability.getInputElement?.() ?? null,
    focusTarget,
    kind: 'editor',
    logIdentity: editorLogIdentity(focusTarget.id),
    token: focusTarget.token,
    writable: capability.writable,
  }
}

export function dispatchEditor(
  entry: EditorCommandDefinition<PlatformCommandId>,
  target: PlatformCommandTarget,
  invocation: CommandInvocation,
  beforeUndo: (target: FocusTargetSnapshot['id']) => void,
) {
  if (target.kind !== 'editor') return false

  const editorId = editorCommandIdFromPlatform(entry.id)
  if (!editorId) return false

  const capability = target.focusTarget.capabilities.editor
  if (!capability) return false

  if (editorId === 'undo') beforeUndo(target.focusTarget.id)
  return capability.dispatch(editorId, {
    event: invocation.event as KeyboardEvent | undefined,
  })
}

function editorTarget(target: FocusTargetSnapshot) {
  return target.id.kind === 'editor' && target.capabilities.editor !== undefined
}

function exactActiveEditor(target: FocusTargetSnapshot, snapshot: PlatformCommandSnapshot) {
  if (target.id.kind !== 'editor') return false
  if (target.layout !== snapshot.uiMode) return false
  if (target.id.side === 'old') return false
  if (snapshot.activeTabId && target.id.tabId === snapshot.activeTabId) return true
  if (target.id.tabId !== undefined) return false
  if (target.id.surface !== 'diff') return false

  const document = snapshot.activeDocument
  const diffPath =
    document?.kind === 'compare-saved' || document?.kind === 'git-diff'
      ? documentSourcePath(document)
      : null
  if (!diffPath) return false

  return target.id.key === diffPath
}

function editorLogIdentity(id: FocusTargetSnapshot['id']) {
  if (id.kind !== 'editor') return 'editor'

  return ['editor', id.surface, id.side].filter(Boolean).join(':')
}
