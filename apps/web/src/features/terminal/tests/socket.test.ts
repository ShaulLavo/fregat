import { describe, expect, it } from 'vitest'

import {
  attachTerminalSocket,
  encodeTerminalClientMessage,
} from '@workspace/client-core/terminal/attachment'
import {
  parseTerminalClientMessage,
  TERMINAL_INPUT_CHUNK_BYTES,
  TERMINAL_MAX_CLIENT_FRAME_BYTES,
} from '@workspace/contracts'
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

  it('chunks large pastes below the frame ceiling while preserving byte order and open state', () => {
    const target = new EventTarget()
    const sent: Array<string | Uint8Array> = []
    let readyState = 1
    const socket: Parameters<typeof attachTerminalSocket>[0] = {
      get readyState() {
        return readyState
      },
      addEventListener(type, listener, options) {
        target.addEventListener(type, listener as EventListener, options)
      },
      removeEventListener(type, listener, options) {
        target.removeEventListener(type, listener as EventListener, options)
      },
      send(data) {
        sent.push(data)
      },
      close() {
        readyState = 3
      },
    }
    const emitMessage = (data: string) => {
      target.dispatchEvent(new MessageEvent('message', { data }))
    }

    const controller = new AbortController()
    const attachment = attachTerminalSocket(socket, {
      onMessage: () => undefined,
      onDisconnect: () => undefined,
      signal: controller.signal,
    })
    emitMessage(
      JSON.stringify({
        type: 'ready',
        generation: 1,
        shell: '/bin/sh',
        cwd: '/',
        restoredHistory: false,
      }),
    )
    emitMessage(JSON.stringify({ type: 'replay-complete' }))
    attachment.markRendered()

    const payload = new Uint8Array(TERMINAL_MAX_CLIENT_FRAME_BYTES + 17)
    for (let i = 0; i < payload.byteLength; i += 1) payload[i] = i & 0xff

    expect(attachment.send({ type: 'input', data: payload })).toBe(true)
    expect(sent.length).toBe(Math.ceil(payload.byteLength / TERMINAL_INPUT_CHUNK_BYTES))

    const reassembled = new Uint8Array(payload.byteLength)
    let offset = 0
    for (const frame of sent) {
      expect(frame).toBeInstanceOf(Uint8Array)
      const bytes = frame as Uint8Array
      expect(bytes.byteLength).toBeLessThanOrEqual(TERMINAL_MAX_CLIENT_FRAME_BYTES)
      const decoded = parseTerminalClientMessage(bytes)
      expect(decoded?.type).toBe('input')
      if (decoded?.type !== 'input') return
      reassembled.set(decoded.data, offset)
      offset += decoded.data.byteLength
    }
    expect(offset).toBe(payload.byteLength)
    expect(Buffer.compare(reassembled, payload)).toBe(0)
    expect(socket.readyState).toBe(1)

    // Subsequent input still sends cleanly on the same connection.
    const tail = new Uint8Array([0x0a])
    expect(attachment.send({ type: 'input', data: tail })).toBe(true)
    expect(parseTerminalClientMessage(sent.at(-1))).toEqual({ type: 'input', data: tail })
    controller.abort()
  })
})
