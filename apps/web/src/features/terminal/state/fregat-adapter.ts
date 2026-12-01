import type {
  HotkeyAdapter,
  Subscribable,
  TerminalAdapter,
  TerminalAttachment,
  TerminalSavedScroll,
  TerminalSessionInfo,
} from '@shaulavo/workbench/core'
import type { TerminalThemeInput } from '@shaulavo/workbench/terminal'
import type { TerminalColors } from '@workspace/contracts/themes/palette-rendering'
import type { GhosttyRuntime } from 'ghostty-webgpu'
import type { BrowserDispatcher, FocusNode } from '@shaulavo/hotkeys'

import { acquireOnTerminalPage } from '@/features/terminal/state/page'
import { attachFregatTerminal } from '@/features/terminal/state/attachment'
import { initializeGhostty } from '@/features/terminal/state/runtime'
import type { Client } from '@/lib/environments/client'
import { environmentActivitySignal } from '@/lib/environments/state/activity'

const EMPTY_SESSIONS: Subscribable<readonly TerminalSessionInfo[]> = {
  getSnapshot: () => [],
  subscribe: () => () => {},
}

const EMPTY_ID: Subscribable<string | undefined> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
}

const EMPTY_SPLIT_PAIR: Subscribable<readonly [leftId: string, rightId: string] | undefined> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
}

export function createFregatRuntimeLoader(
  origin: string,
  explicitSignal?: AbortSignal,
): (viewSignal: AbortSignal) => Promise<GhosttyRuntime> {
  return (viewSignal) =>
    acquireOnTerminalPage(
      AbortSignal.any([explicitSignal ?? environmentActivitySignal(origin), viewSignal]),
      initializeGhostty,
    )
}

export function buildFregatThemeInput(options: {
  readonly colors: TerminalColors
  readonly colorScheme: 'light' | 'dark'
  readonly fontFamily: string
  readonly fontSize: number
  readonly cursorBlink: boolean
}): TerminalThemeInput {
  const { colors, colorScheme, fontFamily, fontSize, cursorBlink } = options
  return {
    colorScheme,
    // The panel paints the backdrop (theme color or wallpaper) behind the transparent grid.
    background: colors.cursorAccent,
    foreground: colors.foreground,
    cursor: colors.cursor,
    cursorAccent: colors.cursorAccent,
    selectionBackground: colors.selection,
    selectionForeground: colors.selectionForeground,
    ansi: colors.ansi,
    backgroundOpacity: 0,
    fontFamily,
    fontSize,
    // Matches SavedViewport's exact cell height so replay handoff has zero vertical jump.
    lineHeight: 1,
    cursorBlink,
  }
}

export interface FregatSavedScrollStore {
  setPaint(paint: string | null): void
  setAdmitted(paint: string, scrollbar: TerminalSavedScroll): void
  clear(): void
  read(): TerminalSavedScroll | null
}

export function createFregatSavedScrollStore(): FregatSavedScrollStore {
  let activePaint: string | null = null
  let admitted: { readonly paint: string; readonly scrollbar: TerminalSavedScroll } | null = null
  return {
    setPaint(paint) {
      activePaint = paint
    },
    setAdmitted(paint, scrollbar) {
      admitted = { paint, scrollbar }
    },
    clear() {
      admitted = null
    },
    read() {
      return activePaint && admitted?.paint === activePaint ? admitted.scrollbar : null
    },
  }
}

export interface FregatThemeStore {
  readonly subscribable: Subscribable<TerminalThemeInput>
  update(next: TerminalThemeInput, key: string): void
}

export function createFregatThemeStore(
  initial: TerminalThemeInput,
  initialKey: string,
): FregatThemeStore {
  let current = initial
  let currentKey = initialKey
  const listeners = new Set<() => void>()
  return {
    subscribable: {
      getSnapshot: () => current,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    update(next, key) {
      if (key === currentKey) return
      current = next
      currentKey = key
      for (const listener of listeners) listener()
    },
  }
}

export function createFregatHotkeyAdapter(scope: {
  readonly dispatcher: BrowserDispatcher
  readonly parent: FocusNode<KeyboardEvent>
  readonly formatHint?: (commandId: string) => string | undefined
}): HotkeyAdapter {
  const { dispatcher, parent, formatHint } = scope
  return {
    registerCommands: () => () => {},
    getBindings: () => [],
    formatHint: (commandId) => formatHint?.(commandId),
    isTextEntryTarget: () => false,
    getTerminalParentScope: () => ({ dispatcher, parent }),
  }
}

export interface CreateFregatTerminalAdapterOptions {
  readonly origin: string
  readonly client: Client
  readonly rootPath: string
  readonly signal?: AbortSignal
  readonly getSavedScroll: () => TerminalSavedScroll | null
  readonly onFailure: (message: string) => void
  readonly onWarning: (message: string) => void
}

export interface FregatTerminalAdapter extends TerminalAdapter {
  tryWrite(attachment: TerminalAttachment, data: string): boolean
}

export function createFregatTerminalAdapter({
  origin,
  client,
  rootPath,
  signal: explicitSignal,
  getSavedScroll,
  onFailure,
  onWarning,
}: CreateFregatTerminalAdapterOptions): FregatTerminalAdapter {
  const writers = new WeakMap<TerminalAttachment, (data: string) => boolean>()

  return {
    sessions: EMPTY_SESSIONS,
    activeId: EMPTY_ID,
    splitId: EMPTY_ID,
    splitPair: EMPTY_SPLIT_PAIR,
    createSession: async () => '',
    closeSession: async () => {},
    selectSession: () => {},
    renameSession: () => {},
    toggleSplit: () => {},
    getSavedScroll: () => getSavedScroll(),
    tryWrite(attachment, data) {
      return writers.get(attachment)?.(data) ?? false
    },
    async attach(sessionId, options) {
      const { attachment, tryWrite } = await attachFregatTerminal({
        origin,
        client,
        rootPath,
        sessionId,
        owner: explicitSignal ?? environmentActivitySignal(origin),
        options,
        onFailure,
        onWarning,
      })
      writers.set(attachment, tryWrite)
      return attachment
    },
  }
}
