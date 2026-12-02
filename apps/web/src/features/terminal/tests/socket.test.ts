import { describe, expect, it } from 'vitest'

import { encodeTerminalClientMessage } from '@workspace/client-core/terminal/attachment'
import { parseTerminalClientMessage } from '@workspace/contracts'
import type { BrowserDispatcher, FocusNode } from '@shaulavo/hotkeys'
import { createFregatHotkeyAdapter } from '@/features/terminal/state/fregat-adapter'

describe('terminal socket client', () => {
  it('tags input and reply bytes without mutating partial UTF-8 or control bytes', () => {
    const bytes = new Uint8Array([0, 255, 226, 130, 27, 3, 4])
    const encodedInput = encodeTerminalClientMessage({ type: 'input', data: bytes })
    expect(parseTerminalClientMessage(encodedInput)).toEqual({ type: 'input', data: bytes })

    const encodedReply = encodeTerminalClientMessage({
      type: 'reply',
      generation: 42,
      data: bytes,
    })
    expect(parseTerminalClientMessage(encodedReply)).toEqual({
      type: 'reply',
      generation: 42,
      data: bytes,
    })
  })

  it('encodes client protocol messages', () => {
    expect(encodeTerminalClientMessage({ type: 'resize', cols: 120, rows: 32 })).toBe(
      '{"type":"resize","cols":120,"rows":32}',
    )
    expect(encodeTerminalClientMessage({ type: 'dispose' })).toBe('{"type":"dispose"}')
  })

  it('forwards dynamic formatHint through createFregatHotkeyAdapter', () => {
    const dispatcher = {} as BrowserDispatcher
    const parent = {} as FocusNode<KeyboardEvent>
    let hint = 'Ctrl+Shift+C'
    const adapter = createFregatHotkeyAdapter({
      dispatcher,
      parent,
      formatHint: (id) => (id === 'terminal.copy' ? hint : undefined),
    })
    expect(adapter.formatHint('terminal.copy')).toBe('Ctrl+Shift+C')
    hint = 'Alt+C'
    expect(adapter.formatHint('terminal.copy')).toBe('Alt+C')
    expect(adapter.formatHint('unknown')).toBeUndefined()
    expect(adapter.getTerminalParentScope?.()).toEqual({ dispatcher, parent })
  })
})
