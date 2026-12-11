import {
  DEFAULT_SETTING_VALUES,
  encodeTerminalServerMessage,
  parseTerminalServerMessage,
} from '@workspace/contracts'
import type { TerminalAttachment } from '@shaulavo/workbench/core'
import { TerminalView } from '@shaulavo/workbench/terminal'
import { isCancelledError } from '@tanstack/query-core'
import type { GhosttyRuntime, Terminal } from 'ghostty-webgpu'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { vi } from 'vitest'

import {
  createFregatRuntimeLoader,
  createFregatTerminalAdapter,
} from '@/features/terminal/state/fregat-adapter'
import { terminalCheckoutQueryOptions } from '@/features/terminal/state/register-checkout'
import { initializeGhostty } from '@/features/terminal/state/runtime'
import { terminalQueryKeys } from '@/features/terminal/utils/query-keys'
import { getClient, primaryServerOrigin } from '@/lib/environments/client'
import { primaryQueryClient } from '@/lib/environments/state/query-clients'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'

import { expect, test } from '../../../../test/fixtures'

function mountFregatTerminalView(options: {
  readonly host: HTMLDivElement
  readonly sessionId: string
  readonly signal: AbortSignal
  readonly screenReader?: boolean
  readonly onAttachStart?: () => void
  readonly onAttached?: (terminal: Terminal, attachment: TerminalAttachment) => void
  readonly onReadyChange?: (ready: boolean) => void
  readonly onExit?: (exitCode: number | null) => void
  readonly onReady: (terminal: Terminal) => void
  readonly onFailed: (message: string) => void
  readonly onWarning?: (message: string) => void
}) {
  const baseAdapter = createFregatTerminalAdapter({
    origin: primaryServerOrigin(),
    client: getClient(),
    rootPath: '.',
    signal: options.signal,
    getSavedScroll: () => null,
    onFailure: options.onFailed,
    onWarning: options.onWarning ?? (() => {}),
  })
  const adapter = options.onAttachStart
    ? {
        ...baseAdapter,
        attach: (sessionId: string, attachOptions: Parameters<typeof baseAdapter.attach>[1]) => {
          options.onAttachStart?.()
          return baseAdapter.attach(sessionId, attachOptions)
        },
      }
    : baseAdapter
  const loadRuntime = createFregatRuntimeLoader(primaryServerOrigin(), options.signal)
  const root = createRoot(options.host)
  flushSync(() => {
    root.render(
      <TerminalView
        adapter={adapter}
        sessionId={options.sessionId}
        loadRuntime={loadRuntime}
        scrollbackLimit={100}
        screenReader={options.screenReader ?? false}
        disableContextMenu
        inertWhenNotReady
        onTerminalReady={options.onReady}
        onAttached={options.onAttached}
        onReadyChange={options.onReadyChange}
        onExit={options.onExit}
        onError={() =>
          options.onFailed(
            'Could not open the terminal. Close this terminal tab and open a new one.',
          )
        }
      />,
    )
  })
  return {
    adapter: baseAdapter,
    unmount: () => {
      root.unmount()
    },
  }
}

test.each([
  'active',
  'departed',
  'beforeunload',
  'prevented-departure',
  'early-restore',
  'late-restore',
  'unmounted',
] as const)(
  'a startup WASM fetch failure belongs to its page lifecycle, %s',
  { timeout: 20_000 },
  async (phase) => {
    const queryKey = terminalQueryKeys.runtime
    resourceQueryClient.getQueryData<GhosttyRuntime>(queryKey)?.dispose()
    resourceQueryClient.removeQueries({ queryKey })
    await primaryQueryClient().query(terminalCheckoutQueryOptions('.'))
    const requested = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    const fetchBytes = globalThis.fetch
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (!url.endsWith('/bridge.wasm')) return fetchBytes(input, init)
      requested.resolve()
      return response.promise
    })
    const opening = initializeGhostty().catch((error: unknown) => error)
    await requested.promise
    const host = document.createElement('div')
    host.className = 'h-96 w-96'
    document.body.append(host)
    const onFailed = vi.fn()
    const onReady = vi.fn()
    const controller = new AbortController()
    const { unmount } = mountFregatTerminalView({
      host,
      sessionId: `wasm-startup-${phase}`,
      signal: controller.signal,
      onReady,
      onFailed,
    })
    // Allow TerminalView's effect (waitForDocumentFonts -> loadRuntime) to attach to the in-flight query.
    await document.fonts.ready
    await Promise.resolve()
    try {
      if (phase === 'unmounted') unmount()
      if (phase === 'beforeunload') window.dispatchEvent(new Event('beforeunload'))
      if (phase === 'prevented-departure') {
        const departure = new Event('beforeunload', { cancelable: true })
        departure.preventDefault()
        window.dispatchEvent(departure)
      }
      if (phase === 'departed' || phase === 'early-restore' || phase === 'late-restore')
        window.dispatchEvent(new Event('pagehide'))
      const cause = new TypeError('Failed to fetch')
      fetch.mockRestore()
      response.reject(cause)
      if (phase === 'early-restore') window.dispatchEvent(new Event('pageshow'))
      const error = await opening
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (phase === 'active' || phase === 'prevented-departure') {
        await expect.poll(() => onFailed.mock.calls.length, { timeout: 5_000 }).toBe(1)
        expect(onFailed).toHaveBeenCalledWith(
          'Could not open the terminal. Close this terminal tab and open a new one.',
        )
        expect(error).toMatchObject({ name: 'GhosttyError', operation: 'wasm.fetch', cause })
        expect(resourceQueryClient.getQueryState(queryKey)?.status).toBe('error')
        return
      }
      expect(onFailed).not.toHaveBeenCalled()
      if (phase !== 'unmounted') expect(isCancelledError(error)).toBe(true)
      if (phase === 'late-restore') window.dispatchEvent(new Event('pageshow'))
      if (phase === 'early-restore' || phase === 'late-restore') {
        await expect.poll(() => onReady.mock.calls.length, { timeout: 10_000 }).toBe(1)
        expect(host.querySelector('canvas')).not.toBeNull()
        expect(onFailed).not.toHaveBeenCalled()
        const runtime = resourceQueryClient.getQueryData<GhosttyRuntime>(queryKey)
        window.dispatchEvent(new Event('pagehide'))
        window.dispatchEvent(new Event('pageshow'))
        expect(await initializeGhostty()).toBe(runtime)
        expect(onReady).toHaveBeenCalledOnce()
        return
      }
      expect(onReady).not.toHaveBeenCalled()
    } finally {
      controller.abort()
      unmount()
      host.remove()
      fetch.mockRestore()
      resourceQueryClient.getQueryData<GhosttyRuntime>(queryKey)?.dispose()
      resourceQueryClient.removeQueries({ queryKey })
      window.dispatchEvent(new Event('pageshow'))
    }
  },
)

test.each([false, true])(
  'a cancelled terminal open recovers on page restoration, early restore %s',
  { timeout: 20_000 },
  async (earlyRestore) => {
    const client = primaryQueryClient()
    const queryKey = terminalQueryKeys.checkout('.')
    client.removeQueries({ queryKey })
    const pending = client.query({
      ...terminalCheckoutQueryOptions('.'),
      queryFn: ({ signal }) => {
        signal.throwIfAborted()
        return new Promise<never>(() => undefined)
      },
    })
    const settled = pending.catch(() => undefined)
    const host = document.createElement('div')
    host.className = 'h-96 w-96'
    document.body.append(host)
    const attachStarted = Promise.withResolvers<void>()
    let attached: TerminalAttachment | null = null
    let ready = false
    const onReady = vi.fn()
    const onAttached = vi.fn((_terminal: Terminal, attachment: TerminalAttachment) => {
      attached = attachment
    })
    const onReadyChange = vi.fn((nextReady: boolean) => {
      ready = nextReady
    })
    const onFailed = vi.fn()
    const controller = new AbortController()
    const { adapter, unmount } = mountFregatTerminalView({
      host,
      sessionId: `cancelled-open-${earlyRestore}`,
      signal: controller.signal,
      onAttachStart: () => attachStarted.resolve(),
      onAttached,
      onReadyChange,
      onReady,
      onFailed,
    })
    try {
      // Wait until adapter.attach() has entered the hanging checkout query before departing.
      await attachStarted.promise
      await Promise.resolve()
      expect(onAttached).not.toHaveBeenCalled()
      expect(ready).toBe(false)

      window.dispatchEvent(new Event('pagehide'))
      if (earlyRestore) window.dispatchEvent(new Event('pageshow'))
      await settled
      if (!earlyRestore) {
        expect(client.getQueryState(queryKey)?.fetchStatus).toBe('idle')
        expect(onAttached).not.toHaveBeenCalled()
        expect(ready).toBe(false)
        window.dispatchEvent(new Event('pageshow'))
      }

      await expect.poll(() => ready, { timeout: 10_000 }).toBe(true)
      expect(onFailed.mock.calls).toEqual([])
      expect(onReady).toHaveBeenCalledOnce()
      expect(onAttached).toHaveBeenCalledOnce()
      expect(host.querySelector('canvas')).not.toBeNull()
      // onReadyChange fires before React commits the render that lifts `inert`.
      await expect.poll(() => host.querySelector('[inert]'), { timeout: 10_000 }).toBeNull()
      const terminal = onReady.mock.calls[0]![0] as Terminal
      const marker = `restored-${earlyRestore ? 'early' : 'late'}`
      expect(adapter.tryWrite(attached!, `echo ${marker}\r`)).toBe(true)
      await expect
        .poll(() => terminal.visibleLines().join('\n'), { timeout: 10_000 })
        .toContain(marker)
      window.dispatchEvent(new Event('pageshow'))
      expect(onReady).toHaveBeenCalledOnce()
    } finally {
      controller.abort()
      unmount()
      host.remove()
      client.removeQueries({ queryKey })
      window.dispatchEvent(new Event('pageshow'))
    }
  },
)

function invokeEventListener(
  target: WebSocket,
  listener: EventListenerOrEventListenerObject,
  event: Event,
) {
  if (typeof listener === 'function') listener.call(target, event)
  else listener.handleEvent(event)
}

function captureTerminalSockets() {
  const NativeWebSocket = globalThis.WebSocket
  const state = {
    socket: null as WebSocket | null,
    opens: 0,
    holdClose: false,
    holdMessages: false,
    closeAfterReplay: false,
  }

  class CapturingWebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols)
      state.socket = this
      state.opens += 1
    }

    override addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (type !== 'close' && type !== 'message') {
        super.addEventListener(type, listener, options)
        return
      }
      const wrapped: EventListener = (event) => {
        if (type === 'close' && state.holdClose) return
        if (type === 'message' && state.holdMessages) return
        invokeEventListener(this, listener, event)
        if (!state.closeAfterReplay || !(event instanceof MessageEvent)) return
        if (parseTerminalServerMessage(event.data)?.type !== 'replay-complete') return
        this.close()
        this.dispatchEvent(new Event('close'))
      }
      super.addEventListener(type, wrapped, options)
    }
  }

  return { CapturingWebSocket, state }
}

test(
  'a terminal warning preserves a split ANSI sequence and live input until the socket closes',
  { timeout: 20_000 },
  async () => {
    await primaryQueryClient().query(terminalCheckoutQueryOptions('.'))
    const { CapturingWebSocket, state: socketState } = captureTerminalSockets()
    vi.stubGlobal('WebSocket', CapturingWebSocket)

    const host = document.createElement('div')
    host.className = 'h-96 w-96'
    document.body.append(host)
    let attached: TerminalAttachment | null = null
    let ready = false
    const onReady = vi.fn()
    const onFailed = vi.fn()
    const onWarning = vi.fn()
    const controller = new AbortController()
    const { adapter, unmount } = mountFregatTerminalView({
      host,
      sessionId: 'try-write-disconnect',
      signal: controller.signal,
      onAttached: (_terminal, attachment) => {
        attached = attachment
      },
      onReadyChange: (nextReady) => {
        ready = nextReady
      },
      onReady,
      onFailed,
      onWarning,
    })
    try {
      await expect.poll(() => ready, { timeout: 10_000 }).toBe(true)
      expect(onFailed).not.toHaveBeenCalled()
      expect(attached).not.toBeNull()
      expect(socketState.socket).not.toBeNull()

      const terminal = onReady.mock.calls[0]![0] as Terminal
      const warning = 'Terminal output could not be saved for reconnect.'
      const encoder = new TextEncoder()
      const frame = (text: string) => {
        const bytes = encodeTerminalServerMessage({
          type: 'output',
          data: encoder.encode(text),
          replyEligible: true,
        })
        if (typeof bytes === 'string') return bytes
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      }
      socketState.socket!.dispatchEvent(new MessageEvent('message', { data: frame('\r\n\x1b[31') }))
      socketState.socket!.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ type: 'warning', message: warning }),
        }),
      )
      socketState.socket!.dispatchEvent(
        new MessageEvent('message', { data: frame('mansi-marker\x1b[0m\r\n') }),
      )
      await expect
        .poll(() => terminal.visibleLines().map((line) => line.trim()))
        .toContain('ansi-marker')
      expect(terminal.visibleLines().join('\n')).not.toContain(warning)
      expect(onWarning).toHaveBeenCalledExactlyOnceWith(warning)
      expect(onFailed).not.toHaveBeenCalled()
      expect(adapter.tryWrite(attached!, 'echo open-socket-ok\r')).toBe(true)
      await expect
        .poll(() => terminal.visibleLines().join('\n'), { timeout: 10_000 })
        .toContain('open-socket-ok')

      socketState.holdClose = true
      socketState.socket!.close()
      expect(ready).toBe(true)
      expect(adapter.tryWrite(attached!, 'echo closed-socket-requeue\r')).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      controller.abort()
      unmount()
      host.remove()
    }
  },
)

test('restoring the page does not reopen an exited shell', { timeout: 20_000 }, async () => {
  await primaryQueryClient().query(terminalCheckoutQueryOptions('.'))
  const { CapturingWebSocket, state } = captureTerminalSockets()
  vi.stubGlobal('WebSocket', CapturingWebSocket)
  const controller = new AbortController()
  const host = document.createElement('div')
  host.className = 'h-96 w-96'
  document.body.append(host)
  const exited = vi.fn()
  const painted = vi.fn()
  const ready = vi.fn()
  const attached = Promise.withResolvers<TerminalAttachment>()
  const { adapter, unmount } = mountFregatTerminalView({
    host,
    sessionId: 'retained-exited-shell',
    signal: controller.signal,
    onAttached: (_terminal, attachment) => attached.resolve(attachment),
    onFailed: vi.fn(),
    onExit: exited,
    onReady: painted,
    onReadyChange: ready,
  })
  try {
    await expect.poll(() => ready.mock.lastCall?.[0]).toBe(true)
    expect(adapter.tryWrite(await attached.promise, 'exit 7\r')).toBe(true)
    await expect.poll(() => exited.mock.lastCall?.[0]).toBe(7)
    window.dispatchEvent(new Event('pagehide'))
    window.dispatchEvent(new Event('pageshow'))
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(state.opens).toBe(1)
    expect(painted).toHaveBeenCalledOnce()
  } finally {
    controller.abort()
    unmount()
    host.remove()
    vi.unstubAllGlobals()
    window.dispatchEvent(new Event('pageshow'))
  }
})

test.each([
  ['deadline', 'The terminal did not become ready.'],
  ['after replay', 'The terminal connection closed during startup.'],
] as const)(
  'reports terminal startup failure %s to the mounted view',
  { timeout: 25_000 },
  async (phase, message) => {
    await primaryQueryClient().query(terminalCheckoutQueryOptions('.'))
    const { CapturingWebSocket, state } = captureTerminalSockets()
    state.holdMessages = phase === 'deadline'
    state.closeAfterReplay = phase === 'after replay'
    vi.stubGlobal('WebSocket', CapturingWebSocket)
    const controller = new AbortController()
    const host = document.createElement('div')
    host.className = 'h-96 w-96'
    document.body.append(host)
    const onFailed = vi.fn()
    const ready = vi.fn()
    const { unmount } = mountFregatTerminalView({
      host,
      sessionId: `terminal-startup-${phase}`,
      signal: controller.signal,
      onFailed,
      onReady: vi.fn(),
      onReadyChange: ready,
    })
    try {
      await expect.poll(() => state.socket?.readyState, { timeout: 20_000 }).toBe(WebSocket.CLOSED)
      expect(ready).not.toHaveBeenCalledWith(true)
      expect(onFailed).toHaveBeenCalledWith(message)
    } finally {
      controller.abort()
      unmount()
      host.remove()
      vi.unstubAllGlobals()
    }
  },
)

test.each([undefined, false, true])(
  'the mounted terminal applies screen-reader setting %s and releases its mirror',
  { timeout: 20_000 },
  async (enabled) => {
    const initiallyEnabled = enabled ?? DEFAULT_SETTING_VALUES['terminal.integrated.screenReader']
    await primaryQueryClient().query(terminalCheckoutQueryOptions('.'))
    const host = document.createElement('div')
    host.className = 'h-96 w-96'
    document.body.append(host)
    const onReady = vi.fn()
    const onFailed = vi.fn()
    const controller = new AbortController()
    const { unmount } = mountFregatTerminalView({
      host,
      sessionId: 'screen-reader-mount',
      signal: controller.signal,
      screenReader: initiallyEnabled,
      onReady,
      onFailed,
    })
    try {
      await expect
        .poll(() => onReady.mock.calls.length + onFailed.mock.calls.length, { timeout: 10_000 })
        .toBe(1)
      expect(onFailed).not.toHaveBeenCalled()
      const terminal = onReady.mock.calls[0]![0] as Terminal
      // Stop PTY replay and shell output before this test owns the displayed text.
      controller.abort()
      expect(terminal.lifecycle).toBe('open')
      expect(Boolean(host.querySelector('[aria-label="Terminal screen"]'))).toBe(initiallyEnabled)
      expect(terminal.setAccessibilityEnabled(false)).toBe(initiallyEnabled)
      expect(host.querySelector('[aria-label="Terminal screen"]')).toBeNull()
      await terminal.write('\x1b[2J\x1b[Hscreen-reader output')
      await expect.poll(() => terminal.visibleLines().join('\n')).toContain('screen-reader output')
      expect(terminal.setAccessibilityEnabled(true)).toBe(true)
      const mirror = host.querySelector('[aria-label="Terminal screen"]')!
      expect(mirror.textContent).toContain('screen-reader output')
      await terminal.write(' refreshed')
      await expect.poll(() => mirror.textContent).toContain('screen-reader output refreshed')
      const terminalRoot = terminal.element!
      unmount()
      expect(terminal.lifecycle).toBe('disposed')
      expect(terminal.element).toBeUndefined()
      expect(mirror.isConnected).toBe(false)
      expect(terminalRoot.isConnected).toBe(false)
      expect(host.children).toHaveLength(0)
    } finally {
      controller.abort()
      unmount()
      host.remove()
    }
  },
)
