import { expect, test } from '../../../../test/fixtures'

import {
  commandPaletteItems,
  searchFilePaletteItems,
  editorPaletteItems,
  groupedCommandItems,
  OTHER_COMMANDS_HEADING,
  quickAccessMode,
  RECENTLY_USED_COMMANDS_HEADING,
  quickAccessQuery,
} from '@/features/command-palette/utils/query'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { documentTab, tabContentKey } from '@/lib/documents/utils/tabs'
import { platformCommandSpecs } from '@/keymap/command-registry'
import { defaultPlatformKeyBindings } from '@/keymap/default-bindings'
import { displayPlatformKeyBindings, resolvedPlatformKeyBindings } from '@/keymap/active-bindings'
import { formatChord } from '@/keymap/utils/format-keys'

test('command palette items expose platform command metadata and shortcuts', () => {
  const items = commandPaletteItems(platformCommandSpecs, defaultPlatformKeyBindings('linux'))
  const quickOpen = items.find((item) => item.id === 'workspace.showQuickAccess')

  expect(quickOpen).toMatchObject({
    category: 'Workspace',
    command: { command: 'workspace.showQuickAccess', kind: 'platform' },
    shortcut: expect.stringMatching(/P$/u),
    title: 'Quick Open',
  })
  expect(quickOpen?.keywords).toContain('workbench.action.quickOpen')
})

test('command groups rank strong command matches above earlier weak fuzzy groups', () => {
  const items = commandPaletteItems(platformCommandSpecs, defaultPlatformKeyBindings('linux'))
  const groups = groupedCommandItems(items, '> color')

  expect(groups[0]?.[1].map((item) => item.id)).toEqual([
    'workspace.selectAppColors',
    'workspace.selectColorTheme',
    'workspace.openThemeStudio',
    'workspace.selectThemeBundle',
    'workspace.selectColorMode',
  ])
  expect(groups.flatMap(([, groupItems]) => groupItems.map((item) => item.id))).not.toContain(
    'workspace.toggleSidebarVisibility',
  )
})

test('includes both strokes in a chord shortcut hint', () => {
  const defaults = defaultPlatformKeyBindings('linux')
  const overrides: Parameters<typeof resolvedPlatformKeyBindings>[1] = defaults
    .filter((binding) => binding.command === 'workspace.showSettings')
    .map((binding) => ({
      keys: binding.keys,
      unbind: 'workspace.showSettings',
      context: binding.context,
    }))
  const bindings = resolvedPlatformKeyBindings(
    defaults,
    overrides.concat([
      { command: 'workspace.showSettings', keys: 'Mod+K Mod+S', context: 'Workspace' },
    ]),
    'linux',
  )
  const items = commandPaletteItems(
    platformCommandSpecs,
    displayPlatformKeyBindings(bindings, 'linux'),
  )

  expect(items.find((item) => item.id === 'workspace.showSettings')?.shortcut).toBe(
    formatChord('Mod+K Mod+S'),
  )
})

test('a query ranks matches in one flat list rather than scattering them by category', () => {
  const items = commandPaletteItems(platformCommandSpecs, defaultPlatformKeyBindings('linux'))
  const groups = groupedCommandItems(items, '> mode')

  expect(groups).toHaveLength(1)
  expect(groups[0]?.[0]).toBe('Commands')
})

test('the unfiltered command list leads with what was used most recently', () => {
  const items = commandPaletteItems(platformCommandSpecs, defaultPlatformKeyBindings('linux'))
  const groups = groupedCommandItems(items, '>', [
    'workspace.selectColorTheme',
    'workspace.toggleSidebarVisibility',
  ])

  expect(groups[0]?.[0]).toBe(RECENTLY_USED_COMMANDS_HEADING)
  expect(groups[0]?.[1].map((item) => item.id)).toEqual([
    'workspace.selectColorTheme',
    'workspace.toggleSidebarVisibility',
  ])
})

test('a promoted command is not also listed under its category', () => {
  const items = commandPaletteItems(platformCommandSpecs, defaultPlatformKeyBindings('linux'))
  const groups = groupedCommandItems(items, '>', ['workspace.selectColorTheme'])
  const idsBelowRecents = groups
    .slice(1)
    .flatMap(([, groupItems]) => groupItems.map((item) => item.id))

  expect(idsBelowRecents).not.toContain('workspace.selectColorTheme')
})

test('no recents leaves the plain category order alone', () => {
  const items = commandPaletteItems(platformCommandSpecs, defaultPlatformKeyBindings('linux'))

  expect(groupedCommandItems(items, '>', [])).toEqual(groupedCommandItems(items, '>'))
})

test('enabled commands fill all six recent slots when newer recents are disabled', () => {
  const base = commandPaletteItems(platformCommandSpecs, defaultPlatformKeyBindings('linux'))
  const recentIds = base
    .slice(-13)
    .map((item) => item.id)
    .toReversed()
  const disabledIds = new Set(recentIds.slice(0, 6))
  const items = base.map((item) => ({
    ...item,
    disabledReason: disabledIds.has(item.id) ? 'Unavailable here' : null,
  }))

  const groups = groupedCommandItems(items, '>', recentIds)

  expect(groups[0]?.[0]).toBe(RECENTLY_USED_COMMANDS_HEADING)
  expect(groups[0]?.[1].map((item) => item.id)).toEqual(recentIds.slice(6, 12))
  expect(new Set(groups.at(-1)?.[1].map((item) => item.id))).toEqual(disabledIds)
  const ids = groups.flatMap(([, group]) => group.map((item) => item.id))
  expect(ids).toHaveLength(base.length)
  expect(new Set(ids).size).toBe(base.length)
})

test('a matching recent leads the query results even when something else scores higher', () => {
  const items = commandPaletteItems(platformCommandSpecs, defaultPlatformKeyBindings('linux'))
  const ids = (recentCommandIds: readonly string[]) =>
    groupedCommandItems(items, '> color', recentCommandIds).flatMap(([, groupItems]) =>
      groupItems.map((item) => item.id),
    )

  expect(ids([])).toEqual([
    'workspace.selectAppColors',
    'workspace.selectColorTheme',
    'workspace.openThemeStudio',
    'workspace.selectThemeBundle',
    'workspace.selectColorMode',
  ])
  expect(ids(['workspace.selectColorTheme'])).toEqual([
    'workspace.selectColorTheme',
    'workspace.selectAppColors',
    'workspace.openThemeStudio',
    'workspace.selectThemeBundle',
    'workspace.selectColorMode',
  ])
})

test('a query splits recents out under their own heading, newest first', () => {
  const items = commandPaletteItems(platformCommandSpecs, defaultPlatformKeyBindings('linux'))
  const groups = groupedCommandItems(items, '> mode', [
    'workspace.showSettings',
    'workspace.showChatMode',
  ])

  expect(groups.map(([heading]) => heading)).toEqual([
    RECENTLY_USED_COMMANDS_HEADING,
    OTHER_COMMANDS_HEADING,
  ])
  expect(groups[0]?.[1].map((item) => item.id)).toEqual([
    'workspace.showSettings',
    'workspace.showChatMode',
  ])
  expect(groups[1]?.[1].map((item) => item.id)).not.toContain('workspace.showSettings')
})

test('recents that do not match the query are not dragged into the results', () => {
  const items = commandPaletteItems(platformCommandSpecs, defaultPlatformKeyBindings('linux'))
  const groups = groupedCommandItems(items, '> color', ['workspace.toggleSidebarVisibility'])

  expect(groups.flatMap(([, groupItems]) => groupItems.map((item) => item.id))).not.toContain(
    'workspace.toggleSidebarVisibility',
  )
})

test('open editor items format search buffers as search tabs', () => {
  const content = documentTab({ kind: 'search', root: filesystemPath('/repo') })

  expect(editorPaletteItems([content], content)).toEqual([
    {
      active: true,
      name: 'Search',
      content,
      key: tabContentKey(content),
      pathLabel: '/repo search results',
    },
  ])
})

test('quick access prefixes select the expected mode and query', () => {
  expect(quickAccessMode('view git')).toBe('views')
  expect(quickAccessQuery('view git')).toBe('git')
  expect(quickAccessMode('color dark')).toBe('colorMode')
  expect(quickAccessMode('code monokai')).toBe('colorTheme')
  expect(quickAccessQuery('code monokai')).toBe('monokai')
  expect(quickAccessMode('theme sage')).toBe('themeBundle')
  expect(quickAccessQuery('> save')).toBe('save')
  expect(quickAccessMode('@ Component')).toBe('symbols')
})

test('search entries preserve metadata and palette-relative labels', () => {
  expect(
    searchFilePaletteItems(
      [
        {
          path: '/repo/src/link.ts',
          type: 'symlink',
          targetType: 'file',
          birthtimeMs: 2,
          mtimeMs: 5,
          size: 10,
        },
        { path: '/repo/src/new.ts', type: 'file' },
      ],
      '/repo',
    ),
  ).toEqual([
    {
      entry: {
        path: '/repo/src/link.ts',
        name: 'link.ts',
        type: 'symlink',
        targetType: 'file',
        birthtimeMs: 2,
        mtimeMs: 5,
        size: 10,
        version: 'search:5:10',
      },
      pathLabel: 'src/link.ts',
    },
    {
      entry: {
        path: '/repo/src/new.ts',
        name: 'new.ts',
        type: 'file',
        targetType: undefined,
        birthtimeMs: 0,
        mtimeMs: 0,
        size: 0,
        version: 'search:0:0',
      },
      pathLabel: 'src/new.ts',
    },
  ])
})
