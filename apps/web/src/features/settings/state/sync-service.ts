import {
  errorStringField,
  type SettingsRawWriteResult,
  type SettingsSnapshot,
  type SettingsWriteTarget,
} from '@workspace/contracts'
import type { DocumentKey, SettingsDocumentRef } from '@/lib/documents/utils/types'
import type { QueryClient } from '@tanstack/react-query'
import type { SettingsOwner } from '@workspace/client-core/settings/owner'

import type { LiveEditorDocument } from '@/lib/editor-documents/types'
import { clientInstanceId } from '@/lib/environments/instance-id'
import { createClientInvariantError } from '@/lib/errors/structured-errors'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import { clientLogContext } from '@/lib/environments/log-context'
import { observeClientOperation } from '@/lib/client-logging/client-logging'
import { settingsOwnerFor } from '@/lib/settings-owner/state/owner-registry'

type SettingsDocumentStore = {
  readonly getState: () => {
    readonly getLiveEditorDocument: (key: DocumentKey) => LiveEditorDocument | null
    readonly dirtyDocumentKeys: ReadonlySet<DocumentKey>
    readonly markSettingsDocumentSaved: (input: {
      readonly documentKey: DocumentKey
      readonly revision: string
      readonly savedContentRevision: string
      readonly savedText: string
    }) => boolean
    readonly markSettingsDocumentConflict: (
      key: DocumentKey,
      confirmedText: string | null,
      revision: string | null,
    ) => boolean
  }
}

let fallbackRawWriteSequence = 0

/** Saves raw JSON with compare-and-swap through the shared settings owner. */
export class SettingsSyncService {
  constructor(
    private readonly documentStore: SettingsDocumentStore,
    private readonly queryClient: QueryClient,
  ) {}

  save(document: LiveEditorDocument): Promise<boolean> {
    if (!isWritableSettingsDocument(document)) {
      throw createClientInvariantError(`Cannot save ${document.key} as settings text`)
    }
    const owner = settingsOwnerFor(this.queryClient)
    return owner.runRawSave(document.target.target, document.key, () =>
      this.observedSave(owner, document),
    )
  }

  private observedSave(owner: SettingsOwner, captured: LiveEditorDocument): Promise<boolean> {
    const document = this.documentStore.getState().getLiveEditorDocument(captured.key) ?? captured
    if (!isWritableSettingsDocument(document)) return Promise.resolve(false)
    const priorSyncState = document.sync.state
    return observeClientOperation(
      {
        ...clientLogContext(clientForQueryClient(this.queryClient)),
        action: 'settings.buffer-save',
        area: 'settings',
        documentKey: document.key,
        priorSyncState,
        target: document.target.target,
      },
      () =>
        priorSyncState === 'conflict' ? Promise.resolve(false) : this.write(owner, document, false),
      (acknowledged) => this.summarizeSave(document.key, priorSyncState, acknowledged),
    )
  }

  private summarizeSave(
    documentKey: DocumentKey,
    priorSyncState: Extract<LiveEditorDocument['sync'], { readonly kind: 'settings' }>['state'],
    acknowledged: boolean,
  ) {
    const state = this.documentStore.getState()
    const current = state.getLiveEditorDocument(documentKey)
    const syncState = current?.sync.kind === 'settings' ? current.sync.state : null
    let outcome = acknowledged ? 'accepted' : 'not-current'
    if (!acknowledged && syncState === 'conflict') {
      outcome = priorSyncState === 'conflict' ? 'conflict' : 'stale'
    }
    return { acknowledged, dirty: state.dirtyDocumentKeys.has(documentKey), outcome, syncState }
  }

  async overwrite(document: LiveEditorDocument): Promise<void> {
    if (!isWritableSettingsDocument(document)) {
      throw createClientInvariantError(`Cannot overwrite ${document.key} as settings text`)
    }
    if (document.sync.state !== 'conflict') return
    if (document.sync.revision === null) return

    const owner = settingsOwnerFor(this.queryClient)
    await this.write(owner, document, true)
  }

  private async write(
    owner: SettingsOwner,
    document: LiveEditorDocument,
    allowMatchingConflictCompletion: boolean,
  ): Promise<boolean> {
    if (!isWritableSettingsDocument(document)) return false

    const sync = document.sync
    const target = document.target.target
    if (sync.revision === null) return false

    const baseRevision = sync.revision
    const posted = document.buffer.materializeFullText()
    const savedContentRevision = document.contentRevision
    let outcome: Awaited<ReturnType<SettingsOwner['commitRawWrite']>>
    try {
      outcome = await owner.commitRawWrite({
        baseRevision,
        target,
        text: posted,
        writeId: rawWriteId(),
      })
    } catch (error) {
      if (errorStringField(error, 'code') !== 'settings.RAW_REVISION_STALE') throw error

      await this.enterConflict(owner, document.key, target)
      return false
    }

    return this.finishAdmittedWrite(
      document,
      target,
      posted,
      savedContentRevision,
      baseRevision,
      allowMatchingConflictCompletion,
      outcome.result,
      outcome.admission.snapshot,
    )
  }

  private finishAdmittedWrite(
    document: LiveEditorDocument,
    target: SettingsWriteTarget,
    posted: string,
    savedContentRevision: string,
    baseRevision: string,
    allowMatchingConflictCompletion: boolean,
    result: SettingsRawWriteResult,
    snapshot: SettingsSnapshot | undefined,
  ): boolean {
    if (!snapshot) return false

    const confirmedFile = snapshot.layers.find((layer) => layer.id === target)?.file
    const writtenFile = result.snapshot.layers.find((layer) => layer.id === target)?.file
    if (!confirmedFile || !writtenFile) return false
    if (confirmedFile.text !== writtenFile.text) {
      this.documentStore
        .getState()
        .markSettingsDocumentConflict(document.key, confirmedFile.text, confirmedFile.revision)
      return false
    }

    return this.finishWrite(
      document,
      posted,
      savedContentRevision,
      baseRevision,
      allowMatchingConflictCompletion,
      confirmedFile,
    )
  }

  private finishWrite(
    document: LiveEditorDocument,
    posted: string,
    savedContentRevision: string,
    baseRevision: string,
    allowMatchingConflictCompletion: boolean,
    written: { readonly revision: string; readonly text: string },
  ): boolean {
    const current = this.documentStore.getState().getLiveEditorDocument(document.key)
    if (current?.sync.kind === 'settings' && current.sync.state === 'conflict') {
      if (!allowMatchingConflictCompletion) return false
      const stillAtBase = current.sync.revision === baseRevision
      const alreadyReconciledWrite =
        current.sync.revision === written.revision && current.sync.confirmedText === written.text
      if (!stillAtBase && !alreadyReconciledWrite) return false
    }

    const state = this.documentStore.getState()
    if (written.text !== posted) {
      state.markSettingsDocumentConflict(document.key, written.text, written.revision)
      return false
    }
    return state.markSettingsDocumentSaved({
      documentKey: document.key,
      revision: written.revision,
      savedContentRevision,
      savedText: posted,
    })
  }

  private async enterConflict(
    owner: SettingsOwner,
    documentKey: DocumentKey,
    target: SettingsWriteTarget,
  ) {
    const cached = owner.getSnapshot().snapshot
    let snapshot: SettingsSnapshot | undefined
    try {
      snapshot = await owner.refresh()
    } catch {
      const cachedFile = cached?.layers.find((layer) => layer.id === target)?.file
      this.documentStore
        .getState()
        .markSettingsDocumentConflict(documentKey, cachedFile?.text ?? null, null)
      this.scheduleConflictRefresh(owner, documentKey, target)
      return
    }
    const file = snapshot.layers.find((layer) => layer.id === target)?.file
    if (!file) {
      this.documentStore.getState().markSettingsDocumentConflict(documentKey, null, null)
      return
    }

    this.documentStore
      .getState()
      .markSettingsDocumentConflict(documentKey, file.text, file.revision)
  }

  private scheduleConflictRefresh(
    owner: SettingsOwner,
    documentKey: DocumentKey,
    target: SettingsWriteTarget,
  ) {
    void this.queryClient.invalidateQueries({ queryKey: owner.documentKey })
    void owner
      .refresh()
      .then((snapshot) => {
        const file = snapshot.layers.find((layer) => layer.id === target)?.file
        if (!file) return

        this.documentStore
          .getState()
          .markSettingsDocumentConflict(documentKey, file.text, file.revision)
      })
      .catch(() => undefined)
  }
}

type WritableSettingsDocument = LiveEditorDocument & {
  readonly sync: Extract<LiveEditorDocument['sync'], { readonly kind: 'settings' }>
  readonly target: SettingsDocumentRef & { readonly target: SettingsWriteTarget }
}

/** The defaults document is settings text too, but the registry has no file to write. */
function isWritableSettingsDocument(
  document: LiveEditorDocument,
): document is WritableSettingsDocument {
  if (document.sync.kind !== 'settings' || document.target.kind !== 'settings-json') return false

  return document.target.target !== 'default'
}

function rawWriteId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()

  fallbackRawWriteSequence += 1
  return `${clientInstanceId()}:settings-raw:${Date.now()}:${fallbackRawWriteSequence}`
}
