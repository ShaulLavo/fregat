import { presetBinding } from '@/keymap/default-bindings'
import { createClientInvariantError } from '@/lib/errors/structured-errors'

import type { PlatformKeyBinding } from '@/keymap/types'
import { isBindableChord, type PlatformName } from '@workspace/client-core/commands/chord'

type BindingOptions = Partial<Omit<PlatformKeyBinding, 'keys' | 'chord'>> & {
  readonly platform?: PlatformName
}

export function binding(keys: string, options: BindingOptions = {}): PlatformKeyBinding {
  if (!isBindableChord(keys)) {
    throw createClientInvariantError(`Invalid test keybinding: ${keys}`)
  }
  const { platform = 'linux', ...overrides } = options
  const command = 'command' in overrides ? (overrides.command ?? null) : 'workspace.saveFile'
  const shared = {
    keys,
    context: overrides.context ?? 'Workspace',
    source: overrides.source ?? 'default',
  }
  const entry =
    overrides.entry ?? (command === null ? { ...shared, command: null } : { ...shared, command })
  return {
    ...presetBinding(entry, platform),
    ...overrides,
  }
}
