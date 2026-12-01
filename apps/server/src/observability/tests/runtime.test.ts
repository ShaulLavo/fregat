import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Elysia } from 'elysia'
import { applyObservability, httpStatusLevel } from '../elysia'
import {
  captureRequestLogger,
  observeRequestOperation,
  recordRequestError,
  recordRequestWarning,
} from '../logging'
import { createInternalError, createStructuredError } from '../structured-errors'
import { readFsLogs } from 'evlog/fs'
import type { WideEvent } from 'evlog'

import { closeTestApps, createTestApp, createTestServer } from '../../../test/server'
import { MockProviderAdapter } from '../../provider/adapters/mock'
import type { ProviderDiscoveredSession } from '../../provider/types'
import { mockRuntime } from '../../../test/factories/orchestration'
import { createPushSubscriber } from '../../../test/factories/push-subscriber'
import { createPushSessionFixture } from '../../../test/factories/push-sessions'
import { createInProcessOrchestrationSocket } from '../../../test/orchestration-socket'
import { flushObservability, initializeObservability, resetObservabilityForTests } from '../runtime'
import { testSettingsOptions, type TestSettingsOverrides } from '../../settings/testing'
import { runGit } from '../../testing/git'
import type { WebOptions } from '../../web/routes'

const TRUSTED_ORIGIN = 'http://localhost:5173'
const roots: string[] = []

afterEach(async () => {
  await closeTestApps()
  await resetObservabilityForTests()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('observability runtime', () => {
  it.each(['element', 'message', 'name', 'stack', 'cause'])(
    'writes unreadable internal %s getters and preserves the server rejection',
    async (field) => {
      const logDir = await fixtureRoot()
      initializeObservability(testObservabilityEnv(logDir))
      const nested = createStructuredError({ message: 'Synthetic nested failure' })
      void nested.stack
      const items = [nested]
      Object.defineProperty(field === 'element' ? items : nested, field === 'element' ? 0 : field, {
        enumerable: true,
        get: () => {
          throw createStructuredError({ message: 'Synthetic getter failure' })
        },
      })
      const failure = createStructuredError({ message: 'Synthetic failure', internal: { items } })
      let rejection: unknown
      const app = new Elysia()
      applyObservability(app)
      app.get('/unreadable-getters', async () => {
        try {
          await observeRequestOperation(
            { area: 'test', operation: 'synthetic.getter' },
            async () => {
              throw failure
            },
          )
        } catch (error) {
          rejection = error
        }
        return { ok: true }
      })
      expect((await app.handle(new Request('http://local/unreadable-getters'))).status).toBe(200)
      expect(rejection).toBe(failure)
      const events = await flushedEvents(logDir)
      expect(events).toHaveLength(1)
      expect(JSON.stringify(events[0])).toContain('[unreadable: getter threw]')
    },
  )

  it('keeps root and nested internal context out of the session import success response', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const failure = createStructuredError({
      message: 'Synthetic discovery failure',
      internal: { observed: 'BACKEND_ONLY_ROOT' },
      cause: createStructuredError({
        message: 'Synthetic child failure',
        internal: { observed: 'BACKEND_ONLY_CHILD' },
      }),
    })
    const adapter = new FailingDiscoveryAdapter(failure)
    const server = createTestServer({
      auth: { allowedOrigins: [TRUSTED_ORIGIN] },
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
      orchestration: {
        providerRuntime: true,
        providerAdapterRegistry: mockRuntime(adapter).adapterRegistry,
      },
    })
    await server.services.orchestration.dispatchClientCommand({
      type: 'project.create',
      commandId: 'register-import-diagnostics',
      title: 'Synthetic project',
      workspaceRoot: root,
    })
    const response = await server.app.handle(
      new Request('http://local/orchestration/session-import', {
        method: 'POST',
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ providerInstanceId: adapter.adapterKey }),
      }),
    )
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(JSON.parse(body)).toMatchObject({
      failures: [{ error: { message: 'Synthetic discovery failure' } }],
    })
    expect(body).not.toContain('internal')
    expect(body).not.toContain('BACKEND_ONLY_')
    const events = await flushedEvents(logDir)
    expect(
      events.find(
        (event) =>
          event.action === 'chat.pipeline.discovery.scan' &&
          Array.isArray(event.failures) &&
          event.failures.length,
      ),
    ).toMatchObject({
      failures: [
        {
          error: {
            internal: { observed: 'BACKEND_ONLY_ROOT' },
            cause: { internal: { observed: 'BACKEND_ONLY_CHILD' } },
          },
        },
      ],
    })
  })

  it('preserves the operation rejection when internal cannot be read', async () => {
    initializeObservability(testObservabilityEnv(await fixtureRoot()))
    const error = createStructuredError({ message: 'Synthetic operation failure' })
    const getterFailure = createStructuredError({ message: 'Synthetic getter failure' })
    Object.defineProperty(error, 'internal', {
      get: () => {
        throw getterFailure
      },
    })
    await expect(
      observeRequestOperation({ area: 'test', operation: 'synthetic.failure' }, async () => {
        throw error
      }),
    ).rejects.toBe(error)
  })

  it.each([false, true])('reads diagnostic getters once with cyclic arrays %s', async (cyclic) => {
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const items: unknown[] = []
    if (cyclic) items.push(items)
    const error = createStructuredError({ message: 'Synthetic failure' })
    let internalReads = 0
    let causeReads = 0
    Object.defineProperties(error, {
      internal: {
        enumerable: true,
        get: () => {
          internalReads++
          return { items }
        },
      },
      cause: {
        enumerable: true,
        get: () => {
          causeReads++
          return undefined
        },
      },
      unavailable: {
        enumerable: true,
        get: () => {
          throw error
        },
      },
    })
    const app = new Elysia()
    applyObservability(app)
    app.get('/diagnostic-getters', () => {
      recordRequestError(error)
      return { ok: true }
    })
    expect((await app.handle(new Request('http://local/diagnostic-getters'))).status).toBe(200)
    expect(internalReads).toBe(1)
    expect(causeReads).toBe(1)
    const events = await flushedEvents(logDir)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      error: { message: 'Synthetic failure', internal: { items: cyclic ? ['[circular]'] : [] } },
    })
  })

  it('writes sanitized internal context for handled errors and nested causes', async () => {
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const cause = createStructuredError({
      message: 'Synthetic child failure',
      internal: { exitCode: 7, token: 'PRIVATE_NESTED_TOKEN' },
    })
    const error = createStructuredError({
      cause,
      code: 'server.INTERNAL_ERROR',
      message: 'Synthetic context failure',
      internal: { expected: 'ready', observed: 'stopped', password: 'PRIVATE_PASSWORD' },
    })
    expect(Object.keys(error)).not.toContain('internal')
    const app = new Elysia()
    applyObservability(app)
    app.get('/internal-context', () => {
      recordRequestError(error)
      return error.toJSON()
    })

    const response = await app.handle(new Request('http://local/internal-context'))
    const body = await response.text()
    expect(body).not.toContain('internal')
    expect(body).not.toContain('PRIVATE_')
    expect(error.internal).toEqual({
      expected: 'ready',
      observed: 'stopped',
      password: 'PRIVATE_PASSWORD',
    })
    const event = eventForPath(await flushedEvents(logDir), '/internal-context')
    expect(event).toMatchObject({
      error: {
        internal: { expected: 'ready', observed: 'stopped', password: '[redacted]' },
        cause: { internal: { exitCode: 7, token: '[redacted]' } },
      },
    })
    const text = await readLogText(logDir)
    expect(text).not.toContain('PRIVATE_')
    expect(text).toContain('"observed":"stopped"')
  })

  it('keeps internal context out of application error responses', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const app = testApp(root)
    app.get('/internal-response', () => {
      throw createStructuredError({
        code: 'server.INTERNAL_ERROR',
        message: 'Synthetic response failure',
        internal: { observed: 'BACKEND_ONLY_STATE' },
      })
    })

    const response = await app.handle(
      new Request('http://local/internal-response', {
        headers: trustedOriginHeaders(),
      }),
    )
    expect(response.status).toBe(500)
    const body = await response.text()
    expect(body).toContain('Synthetic response failure')
    expect(body).not.toContain('internal')
    expect(body).not.toContain('BACKEND_ONLY_STATE')
    expect(eventForPath(await flushedEvents(logDir), '/internal-response')).toMatchObject({
      error: { internal: { observed: 'BACKEND_ONLY_STATE' } },
    })
  })

  it('redacts credential properties on errors and nested causes in the file drain', async () => {
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const credentials = Object.fromEntries(
      [
        'authorization',
        'body',
        'content',
        'cookie',
        'password',
        'patch',
        'secret',
        'set-cookie',
        'text',
        'token',
        'x-api-key',
      ].map((key) => [key, `private-${key}`]),
    )
    let loggedError: unknown
    const app = new Elysia()
    applyObservability(app)
    app.get('/credential-error', ({ set }) => {
      const cause = Object.assign(createInternalError('nested failure'), credentials)
      const error = Object.assign(createInternalError('request failure', cause), credentials, {
        requestId: 'diagnostic-request',
      })
      const logger = captureRequestLogger()
      if (!logger) throw createInternalError('Request logger was not installed')
      const recorded = vi.spyOn(logger, 'error')
      recordRequestError(error)
      loggedError = recorded.mock.calls[0]?.[0]
      set.status = 500
      return { failed: true }
    })

    const response = await app.handle(new Request('http://local/credential-error'))
    expect(response.status).toBe(500)
    await response.text()
    const event = eventForPath(await flushedEvents(logDir), '/credential-error')
    const redacted = Object.fromEntries(Object.keys(credentials).map((key) => [key, '[redacted]']))

    expect(loggedError).toMatchObject({
      ...redacted,
      requestId: 'diagnostic-request',
      cause: redacted,
    })
    expect(event).toMatchObject({ error: { cause: redacted } })
    const serialized = JSON.stringify(event)
    for (const value of Object.values(credentials)) expect(serialized).not.toContain(value)
  })

  it('writes successful request events to the file drain and drops routine health checks', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const app = testApp(root)

    const health = await app.handle(
      new Request('http://local/health', {
        headers: trustedOriginHeaders(),
      }),
    )
    const tree = await app.handle(
      new Request('http://local/fs/tree?path=&depth=1', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(health.status).toBe(200)
    expect(tree.status).toBe(200)
    await health.text()
    await tree.text()
    const events = await flushedEvents(logDir)
    const paths = events.map((event) => event.path)
    const treeEvent = eventForPath(events, '/fs/tree')

    expect(paths).not.toContain('/health')
    expect(treeEvent).toMatchObject({
      fs: {
        operations: [
          expect.objectContaining({
            operation: 'tree',
            status: 'ok',
          }),
        ],
      },
      method: 'GET',
      source: 'be',
      status: 200,
    })
  })

  it('drops routine cache-only feed GETs while retaining failures and degraded answers', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const app = testApp(root)
    for (let read = 0; read < 3; read += 1) {
      const response = await app.handle(new Request('http://local/providers/usage/feed'))
      expect(response.status).toBe(200)
      await response.text()
    }
    expect((await flushedEvents(logDir)).map((event) => event.path)).not.toContain(
      '/providers/usage/feed',
    )

    const failing = new Elysia()
    applyObservability(failing)
    failing.get('/providers/usage/feed', ({ set }) => {
      set.status = 503
      return { unavailable: true }
    })
    const failure = await failing.handle(new Request('http://local/providers/usage/feed'))
    expect(failure.status).toBe(503)
    await failure.text()
    expect(eventForPath(await flushedEvents(logDir), '/providers/usage/feed')).toMatchObject({
      method: 'GET',
      status: 503,
      level: 'error',
    })

    const degraded = new Elysia()
    applyObservability(degraded)
    degraded.get('/providers/usage/feed', () => {
      recordRequestWarning('synthetic degraded cache')
      return { degraded: true }
    })
    const warning = await degraded.handle(new Request('http://local/providers/usage/feed'))
    expect(warning.status).toBe(200)
    await warning.text()
    expect(await flushedEvents(logDir)).toContainEqual(
      expect.objectContaining({ path: '/providers/usage/feed', status: 200, level: 'warn' }),
    )

    const errored = new Elysia()
    applyObservability(errored)
    errored.get('/providers/usage/feed', () => {
      recordRequestError(createInternalError('Synthetic cache failure'))
      return { recovered: true }
    })
    const recovered = await errored.handle(new Request('http://local/providers/usage/feed'))
    expect(recovered.status).toBe(200)
    await recovered.text()
    expect(await flushedEvents(logDir)).toContainEqual(
      expect.objectContaining({
        path: '/providers/usage/feed',
        status: 200,
        error: expect.any(Object),
      }),
    )

    const mutation = new Elysia()
    applyObservability(mutation)
    mutation.post('/providers/usage/feed', () => ({ changed: true }))
    const posted = await mutation.handle(
      new Request('http://local/providers/usage/feed', { method: 'POST' }),
    )
    expect(posted.status).toBe(200)
    await posted.text()
    expect(await flushedEvents(logDir)).toContainEqual(
      expect.objectContaining({ path: '/providers/usage/feed', method: 'POST', status: 200 }),
    )
  })

  it('fans persisted request events out to PostHog when configured', async () => {
    const fetchRecorder = installFetchRecorder()

    try {
      const root = await fixtureRoot()
      const logDir = await fixtureRoot()
      initializeObservability(
        testObservabilityEnv(logDir, {
          OBSERVABILITY_POSTHOG_API_KEY: 'phc_test',
          OBSERVABILITY_POSTHOG_DISTINCT_ID: 'platform-test',
          OBSERVABILITY_POSTHOG_EVENT_NAME: 'platform_test_log',
          OBSERVABILITY_POSTHOG_HOST: 'https://posthog.test',
          OBSERVABILITY_POSTHOG_MODE: 'events',
        }),
      )
      const app = testApp(root)

      const response = await app.handle(
        new Request('http://local/fs/tree?path=&depth=1', {
          headers: trustedOriginHeaders(),
        }),
      )

      expect(response.status).toBe(200)
      await response.text()
      const event = eventForPath(await flushedEvents(logDir), '/fs/tree')
      const request = onlyPostHogRequest(fetchRecorder.requests)
      const payload = JSON.parse(request.body)

      expect(event).toMatchObject({
        path: '/fs/tree',
        source: 'be',
        status: 200,
      })
      expect(request.url).toBe('https://posthog.test/batch/')
      expect(payload.api_key).toBe('phc_test')
      expect(postHogBatchEvent(payload, '/fs/tree')).toMatchObject({
        distinct_id: 'platform-test',
        event: 'platform_test_log',
        properties: expect.objectContaining({
          path: '/fs/tree',
          service: 'platform',
          source: 'be',
        }),
      })
    } finally {
      try {
        await closeTestApps()
        await resetObservabilityForTests()
      } finally {
        fetchRecorder.restore()
      }
    }
  })

  it('keeps failed requests even when info sampling is disabled', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(
      testObservabilityEnv(logDir, {
        OBSERVABILITY_INFO_SAMPLE_RATE: '0',
      }),
    )
    const app = testApp(root)

    const response = await app.handle(
      new Request('http://local/fs/read?path=missing.txt', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(404)
    await response.text()
    const event = eventForPath(await flushedEvents(logDir), '/fs/read')
    const serialized = JSON.stringify(event)

    expect(event).toMatchObject({
      error: {
        code: 'NOT_FOUND',
      },
      level: 'info',
      status: 404,
    })
    expect(event.error).not.toHaveProperty('stack')
    expect(serialized).not.toContain(root)
    expect(serialized).not.toContain(path.join(root, 'missing.txt'))
  })

  it('keeps other client errors at warn with their stack', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const app = testApp(root)

    const response = await app.handle(
      new Request('http://local/fs/read?path=../outside.txt', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(403)
    await response.text()
    const event = eventForPath(await flushedEvents(logDir), '/fs/read')

    expect(event).toMatchObject({
      error: { code: 'PATH_OUTSIDE_WORKSPACE', stack: expect.any(String) },
      level: 'warn',
      status: 403,
    })
  })

  it('keeps route misses at warn with their stack', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const web = path.join(root, 'web')
    await mkdir(web)
    await writeFile(path.join(web, 'index.html'), '<html></html>')
    const app = testApp(root, {}, { root: web })

    const api = await app.handle(
      new Request('http://local/nope', { headers: trustedOriginHeaders(), method: 'POST' }),
    )
    const asset = await app.handle(new Request('http://local/assets/missing.js'))

    expect([api.status, asset.status]).toEqual([404, 404])
    await Promise.all([api.text(), asset.text()])
    const events = await flushedEvents(logDir)

    expect(eventForRequest(events, 'POST', '/nope')).toMatchObject({
      error: { stack: expect.any(String) },
      errorCode: 'ROUTE_NOT_FOUND',
      level: 'warn',
      status: 404,
    })
    expect(eventForPath(events, '/assets/missing.js')).toMatchObject({
      error: { code: 'ROUTE_NOT_FOUND', stack: expect.any(String) },
      errorCode: 'ROUTE_NOT_FOUND',
      level: 'warn',
      status: 404,
    })
  })

  it.each([
    [undefined, false, 'info'],
    [200, false, 'info'],
    [304, false, 'info'],
    [400, false, 'warn'],
    [403, false, 'warn'],
    [404, false, 'info'],
    [404, true, 'warn'],
    [409, false, 'warn'],
    [500, false, 'error'],
    [503, false, 'error'],
  ] as const)('maps HTTP status %s (route miss %s) to %s', (status, routeMiss, level) => {
    expect(httpStatusLevel(status, routeMiss)).toBe(level)
  })

  it('keeps successful requests at info when a nested operation fails', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    const stalePath = path.join(root, 'stale')
    await mkdir(stalePath)
    initializeObservability(testObservabilityEnv(logDir))
    const app = testApp(root)

    const record = await app.handle(
      new Request('http://local/fs/recents', {
        body: JSON.stringify({ path: 'stale' }),
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )
    expect(record.status).toBe(200)
    await record.text()
    await rm(stalePath, { recursive: true })

    const response = await app.handle(
      new Request('http://local/fs/recents?limit=40&showHidden=true', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    await response.text()
    const event = eventForRequest(await flushedEvents(logDir), 'GET', '/fs/recents')

    expect(event).toMatchObject({
      fs: {
        operations: expect.arrayContaining([
          expect.objectContaining({ operation: 'stat', status: 'error' }),
          expect.objectContaining({ operation: 'recents', status: 'ok' }),
        ]),
      },
      level: 'info',
      status: 200,
    })
  })

  it('does not persist authorization headers', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    const token = 'secret-bearer-value'
    initializeObservability(testObservabilityEnv(logDir))
    const app = testApp(root)

    const response = await app.handle(
      new Request('http://local/fs/tree?path=&depth=1', {
        headers: trustedOriginHeaders({
          authorization: `Bearer ${token}`,
        }),
      }),
    )

    expect(response.status).toBe(200)
    await response.text()
    await flushObservability()
    const text = await readLogText(logDir)
    expect(text).not.toContain(token)
    expect(text.toLowerCase()).not.toContain('authorization')
  })

  it('records one value-free settings context for parse rejection and raw conflict', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    const hiddenValue = 'SETTING_VALUE_MUST_NOT_BE_LOGGED'
    initializeObservability(testObservabilityEnv(logDir))
    const app = testApp(root)
    const headers = trustedOriginHeaders({ 'content-type': 'application/json' })

    const invalid = await app.handle(
      new Request('http://local/settings/write', {
        body: JSON.stringify({
          mutationId: 'invalid-settings-request',
          operations: [{ key: 'editor.fontSize', kind: 'set', value: hiddenValue }],
          target: 'user',
        }),
        headers,
        method: 'POST',
      }),
    )
    const firstRaw = await app.handle(
      new Request('http://local/settings/raw', {
        body: JSON.stringify({
          baseRevision: '',
          target: 'user',
          text: '{ "editor.fontSize": 20 }\n',
          writeId: 'raw-first',
        }),
        headers,
        method: 'POST',
      }),
    )
    const staleRaw = await app.handle(
      new Request('http://local/settings/raw', {
        body: JSON.stringify({
          baseRevision: '',
          target: 'user',
          text: '{ "editor.lineHeight": 30 }\n',
          writeId: 'raw-conflict',
        }),
        headers,
        method: 'POST',
      }),
    )

    expect(invalid.status).toBe(400)
    expect(firstRaw.status).toBe(200)
    expect(staleRaw.status).toBe(409)
    await Promise.all([invalid.text(), firstRaw.text(), staleRaw.text()])
    const events = await flushedEvents(logDir)
    const invalidEvent = events.find(
      (event) => event.path === '/settings/write' && event.status === 400,
    ) as (WideEvent & Record<string, unknown>) | undefined
    const conflictEvent = events.find(
      (event) => event.path === '/settings/raw' && event.status === 409,
    ) as (WideEvent & Record<string, unknown>) | undefined

    expect(invalidEvent?.settings).toEqual({
      affectedDomainIds: [],
      coordinatorWaitMs: 0,
      error: { code: 'settings.WRITE_INVALID', status: 400 },
      mutationId: 'invalid-settings-request',
      operationKinds: ['set'],
      outcome: 'rejected',
      rebaseAttempts: 0,
      settingIds: ['editor.fontSize'],
      target: 'user',
    })
    expect(conflictEvent?.settings).toEqual({
      coordinatorWaitMs: expect.any(Number),
      error: { code: 'settings.RAW_REVISION_STALE', status: 409 },
      mutationId: 'raw-conflict',
      operationKinds: ['raw.replace'],
      outcome: 'raw-conflict',
      rebaseAttempts: 0,
      settingIds: ['editor.lineHeight'],
      target: 'user',
    })
    const serialized = JSON.stringify([invalidEvent, conflictEvent])
    expect(serialized).not.toContain(hiddenValue)
    expect(serialized).not.toContain(root)
    expect(serialized).not.toContain('editor.lineHeight": 30')
  })

  it('records complete settings context for raw credential rejection and provider secret writes without logging values', async () => {
    const root = await fixtureRoot()
    const stateHome = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const server = createTestServer({
      auth: { allowedOrigins: [TRUSTED_ORIGIN] },
      settings: testSettingsOptions(root),
      system: { stateHome },
      watch: false,
      workspaceRoot: root,
    })
    const { app } = server
    const headers = trustedOriginHeaders({ 'content-type': 'application/json' })
    const rawCredential = 'sk-never-log-raw-credential'
    const dedicatedCredential = 'sk-never-log-dedicated-credential'

    const rejected = await app.handle(
      new Request('http://local/settings/raw', {
        body: JSON.stringify({
          baseRevision: '',
          target: 'user',
          text: JSON.stringify({
            'providers.instances': [
              {
                driverKind: 'codex',
                environment: [{ name: 'CODEX_TOKEN', value: rawCredential }],
                providerInstanceId: 'codex-work',
              },
            ],
          }),
          writeId: 'reject-raw-credential',
        }),
        headers,
        method: 'POST',
      }),
    )
    const declared = await app.handle(
      new Request('http://local/settings/raw', {
        body: JSON.stringify({
          baseRevision: '',
          target: 'user',
          text: JSON.stringify({
            'providers.instances': [
              {
                driverKind: 'codex',
                environment: [{ name: 'CODEX_TOKEN', value: '' }],
                providerInstanceId: 'codex-work',
              },
            ],
          }),
          writeId: 'declare-provider-variable',
        }),
        headers,
        method: 'POST',
      }),
    )
    const savedSecret = await app.handle(
      new Request('http://local/settings/provider-secret', {
        body: JSON.stringify({
          action: 'set',
          providerInstanceId: 'codex-work',
          target: 'user',
          value: dedicatedCredential,
          variableName: 'CODEX_TOKEN',
        }),
        headers,
        method: 'POST',
      }),
    )

    expect(rejected.status).toBe(400)
    expect(declared.status).toBe(200)
    expect(savedSecret.status).toBe(200)
    await Promise.all([rejected.text(), declared.text(), savedSecret.text()])
    const events = await flushedEvents(logDir)
    const rejectedEvent = events.find(
      (event) => event.path === '/settings/raw' && event.status === 400,
    ) as (WideEvent & Record<string, unknown>) | undefined
    const secretEvent = events.find(
      (event) => event.path === '/settings/provider-secret' && event.status === 200,
    ) as (WideEvent & Record<string, unknown>) | undefined

    expect(rejectedEvent?.settings).toMatchObject({
      error: { code: 'settings.CREDENTIAL_VALUE_NOT_ALLOWED', status: 400 },
      mutationId: 'reject-raw-credential',
      operationKinds: ['raw.replace'],
      outcome: 'rejected',
      target: 'user',
    })
    expect(secretEvent?.settings).toMatchObject({
      affectedDomainIds: ['provider:codex-work'],
      operationKinds: ['provider.secret.set'],
      outcome: 'applied',
      settingIds: ['providers.instances'],
      target: 'user',
    })
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain(rawCredential)
    expect(serialized).not.toContain(dedicatedCredential)
    await expect(server.dispose()).resolves.toBeUndefined()
  })

  it('persists client logs in the shared file drain with a client source marker', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const app = testApp(root)

    const response = await app.handle(
      new Request('http://local/_log/ingest', {
        body: JSON.stringify({
          action: 'client.test',
          area: 'test',
          content: 'SECRET_CLIENT_CONTENT',
          level: 'info',
          path: 'src/app.ts',
          service: 'platform-web',
          timestamp: new Date().toISOString(),
        }),
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )

    expect(response.status).toBe(204)
    await response.text()
    const events = await flushedEvents(logDir)
    const event = eventForAction(events, 'client.test')
    const serialized = JSON.stringify(events)

    expect(event).toMatchObject({
      action: 'client.test',
      area: 'test',
      client: {
        service: 'platform-web',
        timestamp: expect.any(String),
      },
      ingest: {
        method: 'POST',
        path: '/_log/ingest',
      },
      service: 'platform',
      source: 'client',
    })
    expect(events.map((candidate) => candidate.path)).not.toContain('/_log/ingest')
    expect(serialized).not.toContain('SECRET_CLIENT_CONTENT')
  })

  it('does not persist successful dashboard reads', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const app = testApp(root)

    const response = await app.handle(
      new Request('http://local/_log/dashboard/history', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    await response.text()
    const events = await flushedEvents(logDir)

    expect(events.map((event) => event.path)).not.toContain('/_log/dashboard/history')
  })

  it('accepts batched client drain payloads', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const app = testApp(root)

    const response = await app.handle(
      new Request('http://local/_log/ingest', {
        body: JSON.stringify([
          {
            event: {
              action: 'client.batch',
              area: 'test',
              level: 'warn',
              service: 'platform-web',
              timestamp: new Date().toISOString(),
            },
          },
        ]),
        headers: trustedOriginHeaders({
          'content-type': 'application/json',
          'x-evlog-source': 'client',
        }),
        method: 'POST',
      }),
    )

    expect(response.status).toBe(204)
    await response.text()
    const event = eventForAction(await flushedEvents(logDir), 'client.batch')

    expect(event).toMatchObject({
      action: 'client.batch',
      area: 'test',
      client: {
        service: 'platform-web',
        timestamp: expect.any(String),
      },
      level: 'warn',
      source: 'client',
    })
  })

  it('records one push context per test send without endpoints, keys or payload', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const endpoint = 'https://fcm.googleapis.com/PUSH_ENDPOINT_MARKER'
    let answer: (url: string) => Promise<Response> = async () => new Response(null, { status: 201 })
    const app = createTestApp({
      auth: { allowedOrigins: [TRUSTED_ORIGIN] },
      push: { fetcher: (url) => answer(url) },
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
    })
    const subscriber = createPushSubscriber(endpoint)
    const { auth, p256dh } = subscriber.subscription.keys
    const post = (pathname: string, body?: unknown) =>
      app.handle(
        new Request(`http://local${pathname}`, {
          body: body === undefined ? undefined : JSON.stringify(body),
          headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
          method: 'POST',
        }),
      )

    const registered = await post('/push/devices', {
      label: 'Chrome on Linux',
      subscription: subscriber.subscription,
    })
    const { device } = await registered.json()
    const sent = await post(`/push/devices/${device.id}/test`)
    answer = async (url) => {
      throw new TypeError(`connect failed ${url}`)
    }
    const unreachable = await post(`/push/devices/${device.id}/test`)
    // Last: a 410 removes the device.
    answer = async () => new Response('gone', { status: 410 })
    const expired = await post(`/push/devices/${device.id}/test`)
    const rejected = await post('/push/devices', {
      label: 'L'.repeat(81),
      subscription: subscriber.subscription,
    })

    expect([sent.status, expired.status, unreachable.status, rejected.status]).toEqual([
      200, 410, 502, 400,
    ])
    await Promise.all([sent.text(), expired.text(), unreachable.text(), rejected.text()])
    const events = await flushedEvents(logDir)
    const sendPath = `/push/devices/${device.id}/test`
    const pushContext = (status: number) =>
      (
        events.find((event) => event.path === sendPath && event.status === status) as
          | (WideEvent & Record<string, unknown>)
          | undefined
      )?.push
    const secrets = JSON.parse(
      await readFile(path.join(root, '.platform-test', 'secrets.json'), 'utf8'),
    )

    expect(pushContext(200)).toEqual({
      deviceCount: 1,
      failure: null,
      kind: 'test',
      outcome: 'sent',
      service: 'google',
      status: 201,
    })
    expect(pushContext(410)).toEqual({
      deviceCount: 1,
      failure: null,
      kind: 'test',
      outcome: 'expired',
      service: 'google',
      status: 410,
    })
    expect(pushContext(502)).toEqual({
      deviceCount: 1,
      failure: 'TypeError',
      kind: 'test',
      outcome: 'unreachable',
      service: 'google',
      status: null,
    })
    const serialized = JSON.stringify(events)
    for (const secret of [
      'PUSH_ENDPOINT_MARKER',
      p256dh,
      auth,
      secrets['push.vapid.privateKey'],
      'reach this device',
    ])
      expect(serialized).not.toContain(secret)
  })

  it('records one session notice event per delivery without endpoints, titles or payload', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    initializeObservability(testObservabilityEnv(logDir))
    const fixture = await createPushSessionFixture({ root, pushNotifications: true })
    const subscriber = await fixture.register()
    await fixture.createSession()
    const socket = createInProcessOrchestrationSocket(fixture.app, TRUSTED_ORIGIN)
    socket.receive({ kind: 'presence', focused: true })
    await fixture.runTurn('turn-1')
    await fixture.settle()
    socket.disconnect()
    await fixture.runTurn('turn-2')
    await expect.poll(() => fixture.pushed.length).toBe(1)
    await fixture.settle()

    const events = (await flushedEvents(logDir)).filter(
      (event) => event.action === 'push.session_notice',
    )
    expect(events).toEqual([
      expect.objectContaining({
        deviceCount: 1,
        failed: false,
        focusedWindows: 1,
        kind: 'completion',
        suppressed: true,
      }),
      expect.objectContaining({
        deliveries: [{ failure: null, outcome: 'sent', service: 'google', status: 201 }],
        deviceCount: 1,
        focusedWindows: 0,
        kind: 'completion',
        link: 'session',
        suppressed: false,
      }),
    ])
    const serialized = JSON.stringify(events)
    const { auth, p256dh } = subscriber.subscription.keys
    for (const secret of ['fcm.googleapis.com', 'Fixture session', 'chat/t/', auth, p256dh])
      expect(serialized).not.toContain(secret)
  })

  it('records git summaries and streamed search context without persisting payload contents', async () => {
    const root = await fixtureRoot()
    const logDir = await fixtureRoot()
    const secretContent = 'needle TOP_SECRET_CONTENT'
    await writeFile(path.join(root, 'secret.txt'), secretContent)
    await initGitRepository(root)
    initializeObservability(testObservabilityEnv(logDir))
    const app = testApp(root)

    const search = await app.handle(
      new Request('http://local/fs/search/events?query=needle&includeContent=true', {
        headers: trustedOriginHeaders(),
      }),
    )
    const checkout = await app.handle(
      new Request('http://local/git/checkout', {
        body: JSON.stringify({ branch: 'missing-branch', path: '' }),
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )

    expect(search.status).toBe(200)
    expect(checkout.status).toBe(500)
    await search.text()
    await checkout.text()
    const events = await flushedEvents(logDir)
    const searchEvent = eventForPath(events, '/fs/search/events')
    const gitEvent = eventForPath(events, '/git/checkout')
    const serialized = JSON.stringify(events)

    // The summary is recorded after the last chunk, so finding it on the same event
    // is what proves the wide event stayed open for the stream it describes.
    expect(searchEvent).toMatchObject({
      fs: {
        operations: [expect.objectContaining({ operation: 'search_events', status: 'ok' })],
      },
      operation: 'search_events',
      search: {
        includeContent: true,
        queryLength: 6,
      },
    })
    expect(gitEvent.git).toMatchObject({
      commandCount: expect.any(Number),
      failedCommand: expect.objectContaining({
        action: 'checkout',
        exitCode: expect.any(Number),
      }),
    })
    expect(gitEvent).toMatchObject({ level: 'error', status: 500 })
    expect(serialized).not.toContain('TOP_SECRET_CONTENT')
    expect(serialized).not.toContain('stdout')
  })
})

function testApp(
  root: string,
  settings: TestSettingsOverrides = {},
  web?: WebOptions,
  stateHome?: string,
) {
  return createTestApp({
    auth: {
      allowedOrigins: [TRUSTED_ORIGIN],
    },
    settings: testSettingsOptions(root, settings),
    system: { stateHome },
    watch: false,
    web,
    workspaceRoot: root,
  })
}

function testObservabilityEnv(logDir: string, overrides: Record<string, string> = {}) {
  return {
    OBSERVABILITY_CONSOLE: 'false',
    OBSERVABILITY_DIR: logDir,
    OBSERVABILITY_ENABLED: 'true',
    OBSERVABILITY_INFO_SAMPLE_RATE: '100',
    NODE_ENV: 'production',
    ...overrides,
  }
}

async function fixtureRoot() {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-observability-'))
  roots.push(root)
  return root
}

function trustedOriginHeaders(headers: HeadersInit = {}) {
  return {
    ...headers,
    origin: TRUSTED_ORIGIN,
  }
}

async function flushedEvents(logDir: string) {
  await delay(0)
  await flushObservability()
  return readEvents(logDir)
}

async function readEvents(logDir: string) {
  const events: WideEvent[] = []

  for await (const event of readFsLogs({ dir: logDir })) {
    events.push(event)
  }

  return events
}

function eventForPath(events: readonly WideEvent[], path: string) {
  const event = events.find((candidate) => candidate.path === path)
  if (!event) throw new Error(`missing observability event for ${path}`)

  return event as WideEvent & Record<string, unknown>
}

function eventForRequest(events: readonly WideEvent[], method: string, path: string) {
  const event = events.find((candidate) => candidate.method === method && candidate.path === path)
  if (!event) throw new Error(`missing observability event for ${method} ${path}`)

  return event as WideEvent & Record<string, unknown>
}

function eventForAction(events: readonly WideEvent[], action: string) {
  const event = events.find((candidate) => candidate.action === action)
  if (!event) throw new Error(`missing observability event for ${action}`)

  return event as WideEvent & Record<string, unknown>
}

async function readLogText(logDir: string) {
  const files = await readdir(logDir).catch(() => [])
  const chunks = await Promise.all(
    files
      .filter((file) => file.endsWith('.jsonl'))
      .map((file) => readFile(path.join(logDir, file), 'utf8')),
  )

  return chunks.join('\n')
}

async function initGitRepository(root: string) {
  await runGit(root, ['init'])
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type FetchRecorder = {
  requests: RecordedFetchRequest[]
  restore: () => void
}

type RecordedFetchRequest = {
  body: string
  url: string
}

function installFetchRecorder(): FetchRecorder {
  const originalFetch = globalThis.fetch
  const requests: RecordedFetchRequest[] = []

  globalThis.fetch = (async (input, init) => {
    requests.push({
      body: fetchBody(init),
      url: fetchUrl(input),
    })
    return new Response('{}', { status: 200 })
  }) as typeof fetch

  return {
    requests,
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

function onlyPostHogRequest(requests: readonly RecordedFetchRequest[]) {
  expect(requests).toHaveLength(1)
  return requests[0]
}

function postHogBatchEvent(payload: PostHogPayload, eventPath: string) {
  const event = payload.batch?.find((candidate) => candidate.properties?.path === eventPath)
  if (!event) throw new Error(`missing PostHog batch event for ${eventPath}`)

  return event
}

function fetchBody(init: RequestInit | undefined) {
  return typeof init?.body === 'string' ? init.body : ''
}

function fetchUrl(input: RequestInfo | URL) {
  if (input instanceof Request) return input.url

  return String(input)
}

type PostHogPayload = {
  batch?: Array<{
    properties?: {
      path?: string
    }
  }>
}

class FailingDiscoveryAdapter extends MockProviderAdapter {
  private readonly failure: Error

  constructor(failure: Error) {
    super()
    this.failure = failure
  }

  async discoverSessions(): Promise<ProviderDiscoveredSession[]> {
    throw this.failure
  }

  async readSessionHistory() {
    return []
  }
}
