import {
  descriptorFor,
  resolveThemeSettings,
  variantFromSettings,
  type SettingsLayer,
  DEFAULT_SETTING_VALUES,
  type SettingId,
  type SettingsValues,
} from '@workspace/contracts'
import * as v from 'valibot'
import { createStore } from 'zustand/vanilla'
import {
  APPEARANCE_BOOT_KEYS,
  appearanceBootValuesSchema,
  type AppearanceBootValues,
} from '@workspace/contracts/html-bootstrap'
import { initialAppearanceValues, bootstrapMode } from '@/lib/application/html-bootstrap'

import { BOOT_MIRROR_KEY } from '@/lib/application/boot-keys'

const confirmedAppearance = createStore<{ values: AppearanceBootValues | null }>(() => ({
  values: null,
}))

export function resetBootAppearance() {
  confirmedAppearance.setState({ values: null })
}

function appearanceValues() {
  return resolveThemeSettings(
    confirmedAppearance.getState().values ?? initialAppearanceValues(),
    bootstrapMode('system'),
  )
}

/**
 * Also mirrored, though they are not appearance: the editor's plugin list is
 * built outside React, at module scope, so it cannot read a React query. The
 * mirror is the only synchronous source of the user's choice at that point.
 */

/**
 * The keys readable synchronously, outside React.
 *
 * Two jobs, both of which a React query cannot do. First, appearance has to be
 * right *before the first paint*, and a fetch cannot be. Second, some consumers
 * are not components at all — the editor's plugin list is a module-level
 * singleton, and the search limits are read inside async generators — so they
 * need a value they can read at call time.
 *
 * It stays a mirror, never a source: rewritten from every server snapshot, so a
 * read here is live rather than merely boot-time, and never authority.
 */
const MIRRORED_KEYS = [
  'chat.notificationMode',
  'chat.inAppNotificationsEnabled',
  'chat.sessionSortOrder',
  'chat.confirmSessionDelete',
  'chat.projectGrouping',
  'chat.projectGroupingOverrides',
  'editor.collaboration.signalingUrls',
  'editor.collaboration.iceServers',
  'editor.collaboration.transportPolicy',
  'editor.collaboration.displayName',
  'editor.collaboration.colour',
  'editor.codeTheme.dark',
  'editor.codeTheme.light',
  'editor.markdownView',
  'editor.markdownRenderedPane',
  'environments.machines',
  'editor.fileTransition.mode',
  'editor.fileEditAnimation.enabled',
  'editor.diff.viewMode',
  'editor.fontFamily',
  'editor.fontSize',
  'editor.lineHeight',
  // Read once when an editor is built, which can be before the settings document arrives.
  'editor.inputRoute',
  'editor.guides.indentation',
  'editor.minimap.enabled',
  'editor.largeFile.analysisLimitMiCodeUnits',
  'editor.maxTokenizationLineLength',
  'editor.retainedTextBudget',
  'editor.inactiveAnalysisEntryLimit',
  'editor.history.retainedStates',
  'editor.history.persist',
  'editor.history.persistDays',
  'editor.history.persistBudget',
  'editor.syntaxHighlighting.enabled',
  'editor.tabSize',
  'logs.defaultTimeRange',
  'logs.clientFailureRetention',
  // Read per pointer intent, outside React.
  'prefetch.enabled',
  'prefetch.files',
  'prefetch.diffs',
  'logs.slowThresholdMs',
  // The semantic-token controller is a plain object hanging off an LSP
  // connection, not a component, and it re-reads these on every request so the
  // switch takes effect without reconnecting. That is the second job above.
  'lsp.semanticTokens.enabled',
  'lsp.semanticTokens.servers',
  'search.caseSensitive',
  'search.defaultMatchMode',
  'search.maxResults',
  'search.maxResultFiles',
  'search.quickOpenLimit',
  'search.wholeWord',
  'server.activationTimeoutSeconds',
  'terminal.integrated.screenReader',
  'terminal.integrated.fontSize',
  'terminal.integrated.cursorBlinking',
  'terminal.integrated.scrollback',
  'terminal.integrated.lowLatencyRendering',
  'workbench.theme',
  'workbench.theme.customizations',
  'workbench.palette',
  'workbench.colorTheme',
  'workbench.density',
  'workbench.feel',
  'workbench.fontFamily',
  'workbench.surface.blur',
  'workbench.surface.contentOpacity',
  'workbench.surface.opacity',
  'window.material',
  'workbench.surface.saturation',
  'workbench.tree.indentGuides',
  'workbench.wallpaper',
] as const satisfies readonly (keyof SettingsValues)[]

/**
 * A cache of the last server-sourced appearance values, read synchronously at
 * boot so the app does not paint with the wrong theme while a fetch is in
 * flight.
 *
 * Emphatically not a layer: it is never authority after hydration, it is never
 * written from an optimistic value — a failed write would otherwise leave the
 * wrong value to survive the next reload — and a key it cannot validate simply
 * falls back to the registry default.
 */
export function readSettingsMirror(): MirroredValues {
  const stored = parseStored()
  const appearance = appearanceValues()

  // Validated per key rather than as a whole document. A whole-document parse
  // fails the moment any key is added or removed, which would make the first
  // cold boot after every deploy flash the defaults — exactly the boots where
  // people notice.
  const values = {} as Record<string, unknown>
  for (const key of MIRRORED_KEYS) {
    if (APPEARANCE_BOOT_KEYS.some((appearance) => appearance === key)) continue
    values[key] = validValue(key, stored[key])
  }

  Object.assign(values, appearance)

  return resolveThemeSettings(
    values as MirroredValues,
    typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light',
  )
}

/** One cached startup value until the confirmed settings document arrives. */
export function readSettingBootValue<K extends SettingId>(key: K): SettingsValues[K] {
  if (APPEARANCE_BOOT_KEYS.some((appearance) => appearance === key)) {
    const values: SettingsValues = { ...DEFAULT_SETTING_VALUES, ...appearanceValues() }
    return values[key]
  }
  if (!MIRRORED_KEYS.some((mirrored) => mirrored === key)) return DEFAULT_SETTING_VALUES[key]

  return validValue(key, parseStored()[key])
}

/** Called only with a snapshot the server sent. */
export function writeBootMirror(values: SettingsValues, layers: readonly SettingsLayer[] = []) {
  const theme = values['workbench.theme']
  if (theme)
    values = {
      ...values,
      'workbench.theme.customizations': {},
      'workbench.theme': {
        ...theme,
        variants: {
          light: variantFromSettings(
            resolveThemeSettings({ ...values, 'workbench.colorTheme': 'light' }, 'light', layers),
            'light',
          ),
          dark: variantFromSettings(
            resolveThemeSettings({ ...values, 'workbench.colorTheme': 'dark' }, 'dark', layers),
            'dark',
          ),
        },
      },
    }

  const mirrored: Record<string, unknown> = {}
  confirmedAppearance.setState({ values: v.parse(appearanceBootValuesSchema, values) })
  for (const key of MIRRORED_KEYS) {
    if (APPEARANCE_BOOT_KEYS.some((appearance) => appearance === key)) continue
    mirrored[key] = values[key]
  }

  try {
    localStorage.setItem(BOOT_MIRROR_KEY, JSON.stringify(mirrored))
  } catch {
    // Non-appearance preferences can still use defaults on another visit.
  }
}

function validValue<K extends SettingId>(key: K, stored: unknown): SettingsValues[K] {
  if (stored === undefined) return DEFAULT_SETTING_VALUES[key]

  const parsed = v.safeParse(descriptorFor(key).schema, stored)
  if (!parsed.success) return DEFAULT_SETTING_VALUES[key]

  return parsed.output as SettingsValues[K]
}

function parseStored(): Record<string, unknown> {
  // Only non-appearance preferences read persistent browser storage.
  try {
    const raw = localStorage.getItem(BOOT_MIRROR_KEY)
    if (!raw) return {}

    const parsed: unknown = JSON.parse(raw)

    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

type MirroredKey = (typeof MIRRORED_KEYS)[number]

export type MirroredValues = Pick<SettingsValues, MirroredKey>
