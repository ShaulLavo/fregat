import { testScopedStorage } from '../../../../../test/factories/scoped-storage'
import {
  TEST_ENVIRONMENT_ID as FIXTURE_ENVIRONMENT_ID,
  fixtureSessionId,
  sessionDetailSnapshot,
  turnDiffSummary,
} from '../../../../../test/factories/chat'
import { sessionIdSchema, turnIdSchema, type SessionId, type TurnId } from '@workspace/contracts'
import { afterEach, beforeEach } from 'vitest'
import * as v from 'valibot'

import { createInitialChatProjectionSlice } from '@workspace/client-core/chat/types'
import { syncChatProjectionSessionDetailSnapshot } from '@workspace/client-core/chat/writers'
import {
  hydrateSessionDiffScopeStoreFromStorage,
  useSessionDiffScopeStore,
} from '@/lib/chat-session/state/session-diff-scope-store'
import {
  SESSION_DIFF_SCOPE_LIMIT,
  SESSION_DIFF_SCOPE_STORAGE_KEY,
} from '@/lib/chat-session/utils/session-diff-scope-storage'
import { expect, test } from '../../../../../test/fixtures'

// The node project has no DOM, and the point of persistence is what crosses
// localStorage, so stand up a real Map-backed Storage rather than skipping it.
const STORE = new Map<string, string>()

function memoryLocalStorage(): Storage {
  return {
    get length() {
      return STORE.size
    },
    clear: () => STORE.clear(),
    getItem: (key: string) => STORE.get(key) ?? null,
    key: (index: number) => Array.from(STORE.keys())[index] ?? null,
    removeItem: (key: string) => void STORE.delete(key),
    setItem: (key: string, value: string) => void STORE.set(key, value),
  }
}

function scopeFor(sessionId: SessionId) {
  return useSessionDiffScopeStore.getState().scopeBySessionKey[
    `${FIXTURE_ENVIRONMENT_ID}:${sessionId}`
  ]?.scope
}

function parseSessionId(value: string) {
  return v.parse(sessionIdSchema, value)
}

function parseTurnId(value: string) {
  return v.parse(turnIdSchema, value)
}

function timestamp(index: number) {
  return `2026-06-01T00:00:${String(index).padStart(2, '0')}.000Z`
}

/**
 * Three real checkpoints, then a server-projected revert snapshot (historyGeneration bumped)
 * that retains only the surviving turn count — the client projection replaces its cached
 * checkpoints cleanly so `reconcileTurnScope` observes the pruned list.
 */
function turnIdsAfterRevert(sessionId: SessionId, turnIds: readonly TurnId[], turnCount: number) {
  const checkpoints = turnIds.map((turnId, index) =>
    turnDiffSummary({
      assistantMessageId: null,
      checkpointRef: `checkpoint-${index + 1}`,
      checkpointTurnCount: index + 1,
      completedAt: timestamp(index + 1),
      files: [{ additions: 3, deletions: 1, kind: 'modified', path: 'src/a.ts' }],
      sessionId,
      turnId,
    }),
  )
  let state = syncChatProjectionSessionDetailSnapshot(
    createInitialChatProjectionSlice(),
    sessionDetailSnapshot({
      session: { id: sessionId },
      checkpoints,
      snapshotSequence: 3,
      historyGeneration: 0,
    }),
  )
  state = syncChatProjectionSessionDetailSnapshot(
    state,
    sessionDetailSnapshot({
      session: { id: sessionId },
      checkpoints: checkpoints.slice(0, turnCount),
      snapshotSequence: 90 + turnCount,
      historyGeneration: 1,
    }),
  )

  return state.turnDiffIdsBySessionId[sessionId] ?? []
}

beforeEach(() => {
  STORE.clear()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: memoryLocalStorage(),
  })
  hydrateSessionDiffScopeStoreFromStorage(testScopedStorage)
})

afterEach(() => {
  STORE.clear()
  hydrateSessionDiffScopeStoreFromStorage(testScopedStorage)
  delete (globalThis as { localStorage?: Storage }).localStorage
})

test('a session starts with no remembered diff scope', () => {
  expect(scopeFor(parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb'))).toBeUndefined()
})

test('a picked scope survives a reload', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')

  useSessionDiffScopeStore
    .getState()
    .selectSessionDiffScope(
      { environmentId: FIXTURE_ENVIRONMENT_ID, sessionId },
      { kind: 'working-tree' },
    )

  // What a fresh page load does: drop the in-memory map, read storage back.
  hydrateSessionDiffScopeStoreFromStorage(testScopedStorage)
  expect(scopeFor(sessionId)).toEqual({ kind: 'working-tree' })
})

test('junk in storage falls back to no remembered scope instead of throwing', () => {
  testScopedStorage.setItem(
    SESSION_DIFF_SCOPE_STORAGE_KEY,
    '{"scopeBySessionKey":{"ad686244-5b2e-59be-805f-ef86eac80feb":{"scope":42}}}',
  )

  hydrateSessionDiffScopeStoreFromStorage(testScopedStorage)
  expect(scopeFor(parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb'))).toBeUndefined()
})

test('the map is bounded, keeping the most recently picked sessions', () => {
  const { selectSessionDiffScope } = useSessionDiffScopeStore.getState()

  for (let index = 0; index <= SESSION_DIFF_SCOPE_LIMIT; index += 1) {
    selectSessionDiffScope(
      { environmentId: FIXTURE_ENVIRONMENT_ID, sessionId: fixtureSessionId(index + 1) },
      { kind: 'working-tree' },
    )
  }

  const stored = useSessionDiffScopeStore.getState().scopeBySessionKey
  expect(Object.keys(stored)).toHaveLength(SESSION_DIFF_SCOPE_LIMIT)
  expect(scopeFor(fixtureSessionId(1))).toBeUndefined()
  expect(scopeFor(fixtureSessionId(SESSION_DIFF_SCOPE_LIMIT + 1))).toBeDefined()
})

test('a turn pick a revert deleted reconciles to the nearest surviving turn', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const turnIds = [parseTurnId('turn-1'), parseTurnId('turn-2'), parseTurnId('turn-3')]
  const { reconcileTurnScope, selectSessionDiffScope } = useSessionDiffScopeStore.getState()

  selectSessionDiffScope(
    { environmentId: FIXTURE_ENVIRONMENT_ID, sessionId },
    { filePath: 'src/a.ts', kind: 'turn', turnId: turnIds[2]! },
  )

  // The revert keeps only turn 1, which is what the server prunes to as well.
  const survivingTurnIds = turnIdsAfterRevert(sessionId, turnIds, 1)
  expect(survivingTurnIds).toEqual([turnIds[0]])

  reconcileTurnScope({ environmentId: FIXTURE_ENVIRONMENT_ID, sessionId }, survivingTurnIds)
  expect(scopeFor(sessionId)).toEqual({ filePath: null, kind: 'turn', turnId: turnIds[0] })
})

test('a reconciled pick is what a reload reads back', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const turnIds = [parseTurnId('turn-1'), parseTurnId('turn-2'), parseTurnId('turn-3')]
  const { reconcileTurnScope, selectSessionDiffScope } = useSessionDiffScopeStore.getState()

  selectSessionDiffScope(
    { environmentId: FIXTURE_ENVIRONMENT_ID, sessionId },
    { filePath: null, kind: 'turn', turnId: turnIds[2]! },
  )
  reconcileTurnScope(
    { environmentId: FIXTURE_ENVIRONMENT_ID, sessionId },
    turnIdsAfterRevert(sessionId, turnIds, 2),
  )

  hydrateSessionDiffScopeStoreFromStorage(testScopedStorage)
  expect(scopeFor(sessionId)).toEqual({ filePath: null, kind: 'turn', turnId: turnIds[1] })
})

test('a turn pick that survived the revert is left alone', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const turnIds = [parseTurnId('turn-1'), parseTurnId('turn-2'), parseTurnId('turn-3')]
  const { reconcileTurnScope, selectSessionDiffScope } = useSessionDiffScopeStore.getState()

  selectSessionDiffScope(
    { environmentId: FIXTURE_ENVIRONMENT_ID, sessionId },
    { filePath: 'src/a.ts', kind: 'turn', turnId: turnIds[0]! },
  )
  reconcileTurnScope(
    { environmentId: FIXTURE_ENVIRONMENT_ID, sessionId },
    turnIdsAfterRevert(sessionId, turnIds, 2),
  )

  expect(scopeFor(sessionId)).toEqual({ filePath: 'src/a.ts', kind: 'turn', turnId: turnIds[0] })
})

// An empty list is a session whose detail has not arrived, and a cold start hits
// that on every reload. Treating it as "the turn is gone" would make the stored
// pick unusable by construction.
test('an unloaded session does not lose its turn pick', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const turnId = parseTurnId('turn-3')
  const { reconcileTurnScope, selectSessionDiffScope } = useSessionDiffScopeStore.getState()

  selectSessionDiffScope(
    { environmentId: FIXTURE_ENVIRONMENT_ID, sessionId },
    { filePath: null, kind: 'turn', turnId },
  )
  reconcileTurnScope({ environmentId: FIXTURE_ENVIRONMENT_ID, sessionId }, [])

  expect(scopeFor(sessionId)).toEqual({ filePath: null, kind: 'turn', turnId })
})

test('a working-tree pick is never touched by a revert', () => {
  const sessionId = parseSessionId('ad686244-5b2e-59be-805f-ef86eac80feb')
  const turnIds = [parseTurnId('turn-1'), parseTurnId('turn-2')]
  const { reconcileTurnScope, selectSessionDiffScope } = useSessionDiffScopeStore.getState()

  selectSessionDiffScope(
    { environmentId: FIXTURE_ENVIRONMENT_ID, sessionId },
    { kind: 'working-tree' },
  )
  reconcileTurnScope(
    { environmentId: FIXTURE_ENVIRONMENT_ID, sessionId },
    turnIdsAfterRevert(sessionId, turnIds, 1),
  )

  expect(scopeFor(sessionId)).toEqual({ kind: 'working-tree' })
})
