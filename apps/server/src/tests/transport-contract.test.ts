import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { closeTestApps, createTestApp } from '../../test/server'
import { testSettingsOptions } from '../settings/testing'
import { SERVER_MATCHES_TRANSPORT_CONTRACT } from '../transport-contract'

const roots: string[] = []

afterEach(async () => {
  await closeTestApps()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('server transport contract conformance', () => {
  it('matches PlatformTransportRoutes at compile time across every registered route', () => {
    expect(SERVER_MATCHES_TRANSPORT_CONTRACT).toBe(true)
  })

  it('registers the contracted HTTP and WebSocket routes at runtime', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'server-transport-contract-'))
    roots.push(root)
    const app = createTestApp({
      settings: testSettingsOptions(root),
      workspaceRoot: root,
    })
    const routeKeys = new Set(app.routes.map((route) => `${route.method} ${route.path}`))

    expect(routeKeys.has('GET /health')).toBe(true)
    expect(routeKeys.has('GET /release')).toBe(true)
    expect(routeKeys.has('GET /fs/stat')).toBe(true)
    expect(routeKeys.has('POST /fs/create-file')).toBe(true)
    expect(routeKeys.has('GET /fs/read-session/:id')).toBe(true)
    expect(routeKeys.has('DELETE /fs/read-session/:id')).toBe(true)
    expect(routeKeys.has('GET /settings')).toBe(true)
    expect(routeKeys.has('GET /settings/events')).toBe(true)
    expect(routeKeys.has('POST /terminal/restart')).toBe(true)
    expect(routeKeys.has('WS /orchestration/rpc')).toBe(true)
    expect(routeKeys.has('WS /terminal')).toBe(true)
    expect(routeKeys.has('WS /lsp')).toBe(true)
  })
})
