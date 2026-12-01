import {
  createInitialChatProjectionSlice,
  type ChatProjectionSlice,
} from '@workspace/client-core/chat/types'
import {
  applyChatProjectionStreamFrame,
  syncChatProjectionSessionDetailSnapshot,
  syncChatProjectionShellSnapshot,
} from '@workspace/client-core/chat/writers'
import type {
  EnvironmentId,
  OrchestrationSessionDetailSnapshot,
  OrchestrationShellSnapshot,
  OrchestrationStreamFrame,
} from '@workspace/contracts'
import { create } from 'zustand'

export type ChatProjectionState = {
  slices: Record<EnvironmentId, ChatProjectionSlice>
}

type ChatProjectionActions = {
  setSlice(environmentId: EnvironmentId, slice: ChatProjectionSlice): void
  applyStreamFrame(environmentId: EnvironmentId, frame: OrchestrationStreamFrame): void
  dropEnvironment(environmentId: EnvironmentId): void
  resetChatProjection(): void
  syncShellSnapshot(environmentId: EnvironmentId, snapshot: OrchestrationShellSnapshot): void
  syncSessionDetailSnapshot(
    environmentId: EnvironmentId,
    snapshot: OrchestrationSessionDetailSnapshot,
  ): void
}

export type ChatProjectionStore = ChatProjectionState & ChatProjectionActions

export function createInitialChatProjectionState(): ChatProjectionState {
  return { slices: {} }
}

const EMPTY_SLICE = createInitialChatProjectionSlice()

export function selectChatProjectionSlice(
  state: ChatProjectionState,
  environmentId: EnvironmentId,
): ChatProjectionSlice {
  return state.slices[environmentId] ?? EMPTY_SLICE
}

function updateSlice(
  state: ChatProjectionState,
  environmentId: EnvironmentId,
  update: (slice: ChatProjectionSlice) => ChatProjectionSlice,
): ChatProjectionState {
  const previous = state.slices[environmentId] ?? createInitialChatProjectionSlice()
  const next = update(previous)
  if (next === previous && state.slices[environmentId]) return state
  return { slices: { ...state.slices, [environmentId]: next } }
}

/**
 * Multi-environment read mirror for Web views (rail, workspace, federated panels).
 * Each environment's single `ChatOwner` owns live projection writes and mirrors its
 * immutable slice here so multi-environment selectors read from one Zustand store.
 */
export const useChatProjectionStore = create<ChatProjectionStore>((set) => ({
  ...createInitialChatProjectionState(),
  setSlice: (environmentId, slice) =>
    set((state) => {
      if (state.slices[environmentId] === slice) return state
      return { slices: { ...state.slices, [environmentId]: slice } }
    }),
  applyStreamFrame: (environmentId, frame) =>
    set((state) =>
      updateSlice(state, environmentId, (slice) => applyChatProjectionStreamFrame(slice, frame)),
    ),
  dropEnvironment: (environmentId) =>
    set((state) => {
      const { [environmentId]: _removed, ...slices } = state.slices
      return { slices }
    }),
  resetChatProjection: () => set(createInitialChatProjectionState()),
  syncShellSnapshot: (environmentId, snapshot) =>
    set((state) =>
      updateSlice(state, environmentId, (slice) =>
        syncChatProjectionShellSnapshot(slice, snapshot),
      ),
    ),
  syncSessionDetailSnapshot: (environmentId, snapshot) =>
    set((state) =>
      updateSlice(state, environmentId, (slice) =>
        syncChatProjectionSessionDetailSnapshot(slice, snapshot),
      ),
    ),
}))
