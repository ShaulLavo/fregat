import { test as base } from 'vitest'

import type { createControlledInProcessClient, createInProcessClient } from './client'
import type { TestServer } from './server'

type TestClient = ReturnType<typeof createInProcessClient>
type ControlledTestClient = ReturnType<typeof createControlledInProcessClient>

type Fixtures = {
  /** Real in-process server bound to an isolated temp workspace. */
  server: TestServer
  /** Eden client wired to `server` — typed, real routes, zero network. */
  client: TestClient
  /** Opt-in real client whose settings SSE response can be ended deterministically. */
  controlledClient: ControlledTestClient
}

// The project's own test entry point. Tests import { test, expect } from here,
// never from 'vitest' directly, so shared setup/teardown stays in one place.
export const test = base.extend<Fixtures>({
  // eslint-disable-next-line no-empty-pattern -- Vitest fixture callbacks must destructure the context object.
  server: async ({}, provide) => {
    // Pure-logic tests use this entry point too; load the server only when its fixture is requested.
    const startedAt = performance.now()
    const checkpoint = (step: string) =>
      process.stdout.write(
        `574 fixture ${JSON.stringify({ step, timestamp: new Date().toISOString(), pid: process.pid, elapsedMs: performance.now() - startedAt })}\n`,
      )
    checkpoint('server fixture entered')
    const { TEST_ENVIRONMENT_ID } = await import('./factories/chat')
    checkpoint('factory imported')
    checkpoint('server import started')
    const { makeTestServer } = await import('./server')
    checkpoint('server imported')
    checkpoint('server creation started')
    const server = await makeTestServer({ environmentId: TEST_ENVIRONMENT_ID })
    checkpoint('server created')
    await provide(server)
    checkpoint('body returned')
    checkpoint('server cleanup started')
    await server.cleanup()
    checkpoint('server cleaned')
  },
  client: async ({ server }, provide) => {
    const startedAt = performance.now()
    const checkpoint = (step: string) =>
      process.stdout.write(
        `574 client ${JSON.stringify({ step, timestamp: new Date().toISOString(), pid: process.pid, elapsedMs: performance.now() - startedAt })}\n`,
      )
    checkpoint('client fixture entered')
    const { createInProcessClient, installInProcessSocketBridge } = await import('./client')
    const { installTestClient } = await import('./factories/client-binding')
    checkpoint('client modules imported')
    const client = createInProcessClient(server)
    const restore = installTestClient(client)
    const restoreSocketBridge = installInProcessSocketBridge(server)
    checkpoint('client bound')
    try {
      await provide(client)
      checkpoint('client body returned')
    } finally {
      checkpoint('client cleanup started')
      restoreSocketBridge()
      restore()
      checkpoint('client cleaned')
    }
  },
  controlledClient: async ({ server }, provide) => {
    const { createControlledInProcessClient, installInProcessSocketBridge } =
      await import('./client')
    const { installTestClient } = await import('./factories/client-binding')
    const controlled = createControlledInProcessClient(server)
    const restore = installTestClient(controlled.client)
    const restoreSocketBridge = installInProcessSocketBridge(server)
    try {
      await provide(controlled)
    } finally {
      restoreSocketBridge()
      restore()
    }
  },
})

export { expect } from 'vitest'
