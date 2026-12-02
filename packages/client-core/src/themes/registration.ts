import { SYNTAX_THEME_MODES } from '@workspace/contracts'
import type { VscodeTheme } from '@singapore-editor/core'

import { createClientError } from '../errors'

export type VscodeThemeDefinition = {
  readonly id: string
  readonly label: string
  readonly shikiName: string
  readonly type: 'dark' | 'light'
}

const THEME_LABEL_OVERRIDES: Readonly<Partial<Record<keyof typeof SYNTAX_THEME_MODES, string>>> = {
  'aurora-x': 'Aurora X',
  'catppuccin-frappe': 'Catppuccin Frappé',
  'dark-plus': 'Dark Plus',
  dracula: 'Dracula Theme',
  'dracula-soft': 'Dracula Theme Soft',
  'github-dark': 'GitHub Dark',
  'github-dark-default': 'GitHub Dark Default',
  'github-dark-dimmed': 'GitHub Dark Dimmed',
  'github-dark-high-contrast': 'GitHub Dark High Contrast',
  'github-light': 'GitHub Light',
  'github-light-default': 'GitHub Light Default',
  'github-light-high-contrast': 'GitHub Light High Contrast',
  laserwave: 'LaserWave',
  'light-plus': 'Light Plus',
  'one-dark-pro': 'One Dark Pro',
  'one-light': 'One Light',
  'rose-pine': 'Rosé Pine',
  'rose-pine-dawn': 'Rosé Pine Dawn',
  'rose-pine-moon': 'Rosé Pine Moon',
  'synthwave-84': "Synthwave '84",
}

function formatThemeLabel(id: keyof typeof SYNTAX_THEME_MODES): string {
  const override = THEME_LABEL_OVERRIDES[id]
  if (override) return override
  return id
    .split('-')
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(' ')
}

export const VSCODE_THEMES: readonly VscodeThemeDefinition[] = (
  Object.entries(SYNTAX_THEME_MODES) as readonly [
    keyof typeof SYNTAX_THEME_MODES,
    'dark' | 'light',
  ][]
).map(([id, type]) => ({
  id,
  label: formatThemeLabel(id),
  shikiName: id,
  type,
}))

type VscodeThemeModule = {
  readonly default: VscodeTheme
}

type VscodeThemeLoader = () => Promise<VscodeThemeModule>

const VSCODE_THEME_LOADERS = {
  andromeeda: () => import('@shikijs/themes/andromeeda'),
  'aurora-x': () => import('@shikijs/themes/aurora-x'),
  'ayu-dark': () => import('@shikijs/themes/ayu-dark'),
  'ayu-light': () => import('@shikijs/themes/ayu-light'),
  'ayu-mirage': () => import('@shikijs/themes/ayu-mirage'),
  'catppuccin-frappe': () => import('@shikijs/themes/catppuccin-frappe'),
  'catppuccin-latte': () => import('@shikijs/themes/catppuccin-latte'),
  'catppuccin-macchiato': () => import('@shikijs/themes/catppuccin-macchiato'),
  'catppuccin-mocha': () => import('@shikijs/themes/catppuccin-mocha'),
  'dark-plus': () => import('@shikijs/themes/dark-plus'),
  dracula: () => import('@shikijs/themes/dracula'),
  'dracula-soft': () => import('@shikijs/themes/dracula-soft'),
  'everforest-dark': () => import('@shikijs/themes/everforest-dark'),
  'everforest-light': () => import('@shikijs/themes/everforest-light'),
  'github-dark': () => import('@shikijs/themes/github-dark'),
  'github-dark-default': () => import('@shikijs/themes/github-dark-default'),
  'github-dark-dimmed': () => import('@shikijs/themes/github-dark-dimmed'),
  'github-dark-high-contrast': () => import('@shikijs/themes/github-dark-high-contrast'),
  'github-light': () => import('@shikijs/themes/github-light'),
  'github-light-default': () => import('@shikijs/themes/github-light-default'),
  'github-light-high-contrast': () => import('@shikijs/themes/github-light-high-contrast'),
  'gruvbox-dark-hard': () => import('@shikijs/themes/gruvbox-dark-hard'),
  'gruvbox-dark-medium': () => import('@shikijs/themes/gruvbox-dark-medium'),
  'gruvbox-dark-soft': () => import('@shikijs/themes/gruvbox-dark-soft'),
  'gruvbox-light-hard': () => import('@shikijs/themes/gruvbox-light-hard'),
  'gruvbox-light-medium': () => import('@shikijs/themes/gruvbox-light-medium'),
  'gruvbox-light-soft': () => import('@shikijs/themes/gruvbox-light-soft'),
  horizon: () => import('@shikijs/themes/horizon'),
  'horizon-bright': () => import('@shikijs/themes/horizon-bright'),
  houston: () => import('@shikijs/themes/houston'),
  'kanagawa-dragon': () => import('@shikijs/themes/kanagawa-dragon'),
  'kanagawa-lotus': () => import('@shikijs/themes/kanagawa-lotus'),
  'kanagawa-wave': () => import('@shikijs/themes/kanagawa-wave'),
  laserwave: () => import('@shikijs/themes/laserwave'),
  'light-plus': () => import('@shikijs/themes/light-plus'),
  'material-theme': () => import('@shikijs/themes/material-theme'),
  'material-theme-darker': () => import('@shikijs/themes/material-theme-darker'),
  'material-theme-lighter': () => import('@shikijs/themes/material-theme-lighter'),
  'material-theme-ocean': () => import('@shikijs/themes/material-theme-ocean'),
  'material-theme-palenight': () => import('@shikijs/themes/material-theme-palenight'),
  'min-dark': () => import('@shikijs/themes/min-dark'),
  'min-light': () => import('@shikijs/themes/min-light'),
  monokai: () => import('@shikijs/themes/monokai'),
  'night-owl': () => import('@shikijs/themes/night-owl'),
  'night-owl-light': () => import('@shikijs/themes/night-owl-light'),
  nord: () => import('@shikijs/themes/nord'),
  'one-dark-pro': () => import('@shikijs/themes/one-dark-pro'),
  'one-light': () => import('@shikijs/themes/one-light'),
  plastic: () => import('@shikijs/themes/plastic'),
  poimandres: () => import('@shikijs/themes/poimandres'),
  red: () => import('@shikijs/themes/red'),
  'rose-pine': () => import('@shikijs/themes/rose-pine'),
  'rose-pine-dawn': () => import('@shikijs/themes/rose-pine-dawn'),
  'rose-pine-moon': () => import('@shikijs/themes/rose-pine-moon'),
  'slack-dark': () => import('@shikijs/themes/slack-dark'),
  'slack-ochin': () => import('@shikijs/themes/slack-ochin'),
  'snazzy-light': () => import('@shikijs/themes/snazzy-light'),
  'solarized-dark': () => import('@shikijs/themes/solarized-dark'),
  'solarized-light': () => import('@shikijs/themes/solarized-light'),
  'synthwave-84': () => import('@shikijs/themes/synthwave-84'),
  'tokyo-night': () => import('@shikijs/themes/tokyo-night'),
  vesper: () => import('@shikijs/themes/vesper'),
  'vitesse-black': () => import('@shikijs/themes/vitesse-black'),
  'vitesse-dark': () => import('@shikijs/themes/vitesse-dark'),
  'vitesse-light': () => import('@shikijs/themes/vitesse-light'),
} satisfies Record<keyof typeof SYNTAX_THEME_MODES, VscodeThemeLoader>

export function loadVscodeThemeRegistration(
  theme: VscodeThemeDefinition | string,
): Promise<VscodeTheme> {
  const shikiName = typeof theme === 'string' ? theme : theme.shikiName
  const loaders: Readonly<Record<string, VscodeThemeLoader>> = VSCODE_THEME_LOADERS
  const loader = loaders[shikiName]
  if (!loader) {
    throw createClientError({
      code: 'UNKNOWN_SYNTAX_THEME',
      message: `Unknown code theme: ${shikiName}`,
      status: 400,
      why: 'The app has no code theme with this name.',
      fix: 'Choose another code theme.',
    })
  }

  return loader().then((module) => module.default)
}
