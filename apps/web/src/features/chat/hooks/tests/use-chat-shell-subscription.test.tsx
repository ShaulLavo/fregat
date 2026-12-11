import type { OrchestrationStreamFrame } from '@workspace/contracts'
import { act, renderHook, waitFor } from '@testing-library/react'
import { createChatOwner, type ChatWakeSource } from '@workspace/client-core/chat/owner'
import type { OrchestrationRpcClient } from '@workspace/client-core/transport/orchestration-rpc-client'
import { onTestFinished } from 'vitest'

import { createOrchestrationRpcClient } from '@/lib/chat-session/transport/orchestration-rpc-client'
import { FakeOrchestrationSocket } from '@workspace/client-core/test/orchestration-socket'
import { useChatShellSubscription } from '@/features/chat/hooks/use-chat-shell-subscription'
import { useChatProjectionStore } from '@/lib/chat-session/state/chat-projection-store'
import { environmentClientFor } from '@/lib/environments/client'
import { queryClientFor } from '@/lib/environments/state/query-clients'
import { createClientError } from '@workspace/client-core/errors'
import { TEST_ENVIRONMENT_ID } from '../../../../../test/factories/chat'
import { expect, test } from '../../../../../test/fixtures'

test('a dropped shell stream reconnects instead of dying', async () => {
  useChatProjectionStore.getState().resetChatProjection()
  const { attempts, transport } = createShellTransport([{ fail: dropped() }])

  const { result, unmount } = renderHook(() => useChatShellSubscription(transport))
  onTestFinished(() => {
    unmount()
    transport.dispose()
  })

  await waitFor(() => expect(result.current.phase).toBe('reconnecting'))
  expect(result.current.attempt).toBe(1)
  expect(result.current.error?.message).toBe('Shell stream dropped.')

  // Returning to the app probes immediately rather than serving the rest of the
  // rung: the deadline here is below the 250ms first rung on purpose.
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })

  await waitFor(() => expect(attempts()).toBe(2), { interval: 5, timeout: 120 })
})

test('a rejected shell socket parks instead of retrying forever', async () => {
  useChatProjectionStore.getState().resetChatProjection()
  const { attempts, transport } = createShellTransport([{ fail: rejected() }])

  const { result, unmount } = renderHook(() => useChatShellSubscription(transport))
  onTestFinished(() => {
    unmount()
    transport.dispose()
  })

  await waitFor(() => expect(result.current.phase).toBe('blocked'))
  await new Promise((resolve) => setTimeout(resolve, 400))

  expect(attempts()).toBe(1)
  expect(result.current.error?.message).toBe('Shell socket rejected.')
})

test('an offline browser parks until the network comes back', async () => {
  useChatProjectionStore.getState().resetChatProjection()
  const { attempts, transport } = createShellTransport()
  setOnline(false)

  const { result, unmount } = renderHook(() => useChatShellSubscription(transport))
  onTestFinished(() => {
    setOnline(true)
    unmount()
    transport.dispose()
  })

  await waitFor(() => expect(result.current.phase).toBe('offline'))
  expect(attempts()).toBe(0)

  setOnline(true)
  act(() => {
    window.dispatchEvent(new Event('online'))
  })

  await waitFor(() => expect(attempts()).toBe(1))
})

type ScriptedAttempt = {
  fail?: unknown
}

function createShellTransport(script: ScriptedAttempt[] = []) {
  let attemptCount = 0
  const origin = 'http://shell-sub.test'
  const rpc = {
    openStream: () => {
      const attempt = script[attemptCount] ?? {}
      attemptCount += 1
      const frames = (async function* (): AsyncGenerator<OrchestrationStreamFrame> {
        if (attempt.fail) throw attempt.fail
        yield await new Promise<OrchestrationStreamFrame>(() => undefined)
      })()
      return {
        frames,
        updateInterest: () => {},
        close: () => {},
      }
    },
  } as unknown as OrchestrationRpcClient

  const transport = createChatOwner({
    client: environmentClientFor(origin),
    environmentId: TEST_ENVIRONMENT_ID,
    queryClient: queryClientFor(origin),
    rpc,
    isOnline: () => window.navigator.onLine !== false,
    createWakeSource: browserWakeSource,
  })

  return { attempts: () => attemptCount, transport }
}

function browserWakeSource(): ChatWakeSource {
  const waiters = new Set<(woke: boolean) => void>()
  const wake = () => {
    for (const resolve of Array.from(waiters)) resolve(true)
  }
  window.addEventListener('online', wake)
  window.addEventListener('focus', wake)
  return {
    stop() {
      window.removeEventListener('online', wake)
      window.removeEventListener('focus', wake)
      for (const resolve of Array.from(waiters)) resolve(false)
    },
    wait(delayMs) {
      return new Promise<boolean>((resolve) => {
        const settle = (woke: boolean) => {
          waiters.delete(settle)
          if (timer !== null) clearTimeout(timer)
          resolve(woke)
        }
        const timer = delayMs === null ? null : setTimeout(() => settle(false), delayMs)
        waiters.add(settle)
      })
    },
  }
}

function setOnline(online: boolean) {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    get: () => online,
  })
}

function dropped() {
  return createClientError({
    code: 'ORCHESTRATION_WS_CLOSED',
    message: 'Shell stream dropped.',
    status: 502,
    why: 'The test shell stream dropped mid-flight.',
    fix: 'Reconnect.',
  })
}

function rejected() {
  return createClientError({
    code: 'ORCHESTRATION_WS_UNAUTHORIZED',
    message: 'Shell socket rejected.',
    status: 401,
    why: 'The test server refused the socket.',
    fix: 'Sign in again.',
  })
}

test.each([
  { code: 1000, phase: 'reconnecting' },
  { code: 1008, phase: 'blocked' },
])('a silent socket close $code enters $phase', async ({ code, phase }) => {
  const origin = 'http://shell-close.test'
  const socket = new FakeOrchestrationSocket()
  const rpc = createOrchestrationRpcClient({
    origin,
    createSocket: () => socket,
  })
  const transport = createChatOwner({
    client: environmentClientFor(origin),
    environmentId: TEST_ENVIRONMENT_ID,
    queryClient: queryClientFor(origin),
    rpc,
  })
  const view = renderHook(() => useChatShellSubscription(transport))
  act(() => {
    socket.open(false)
    socket.serverClose({ code, wasClean: true })
  })
  await waitFor(() => expect(view.result.current.phase).toBe(phase))
  view.unmount()
  transport.dispose()
  rpc.close()
})
