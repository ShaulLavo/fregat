import { useMemo } from 'react'
import { useCommandBus } from '@/keymap/hooks/use-command-bus'
import { useSettingValue } from '@/hooks/use-setting-value'
import { createUnicodeHoverPlugin } from '@/features/editor/state/unicode-hover-plugin'

export function useUnicodeHighlights() {
  const ambiguous = useSettingValue('editor.unicodeHighlight.ambiguousCharacters')
  const invisible = useSettingValue('editor.unicodeHighlight.invisibleCharacters')
  const allowedCharacters = useSettingValue('editor.unicodeHighlight.allowedCharacters')
  const bus = useCommandBus()
  // Manual memo: the plugin registers a hover participant, and split diff layout identity checks
  // plugin references across renders (including under test runners without the React Compiler).
  const plugin = useMemo(
    () =>
      createUnicodeHoverPlugin(() => {
        bus.dispatch('workspace.showUnicodeSettings', {
          source: { kind: 'programmatic', caller: 'editor.unicode-highlight' },
        })
      }),
    [bus],
  )
  return {
    plugin,
    options: {
      ambiguous,
      invisible,
      allowedCodePoints: Array.from(
        allowedCharacters,
        (character) => character.codePointAt(0) ?? 0,
      ),
    },
  }
}
