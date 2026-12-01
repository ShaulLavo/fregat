import {
  healthDescriptorSchema,
  settingsSnapshotSchema,
  type OrchestrationWsServerMessage,
} from '@workspace/contracts'
import { parseEdenSseStream, requireEdenData } from '@workspace/client-core/transport/eden'
import { inProcessOrchestrationSocketFactory } from '@workspace/client-core/test/in-process-orchestration-socket'
import * as v from 'valibot'
import { describe } from 'vitest'
import { expect, test } from '../fixtures'

describe('independent transport contract parity', () => {
  test('infers and validates JSON, query, path params, date-shaped strings, and error statuses against the real server', async ({
    client,
  }) => {
    const health = requireEdenData(await client.health.get())
    expect(v.parse(healthDescriptorSchema, health)).toMatchObject({ ok: true })
    expect(typeof health.workspaceRoot).toBe('string')
    expect(typeof health.maxTextFileBytes).toBe('number')

    // Date-shaped file names must stay literal strings (`parseDate: false`).
    const isoFileName = '2026-12-01T12:34:56.000Z.txt'
    const created = requireEdenData(
      await client.fs['create-file'].post({
        path: isoFileName,
        content: 'transport-parity-payload',
      }),
    )
    expect(created.path).toBe(isoFileName)
    expect(typeof created.path).toBe('string')

    const stat = requireEdenData(await client.fs.stat.get({ query: { path: isoFileName } }))
    expect(stat.path).toBe(isoFileName)
    expect(stat.size).toBe('transport-parity-payload'.length)

    // Missing file surfaces the structured 404 error variant cleanly.
    const missing = await client.fs.stat.get({ query: { path: 'does-not-exist.txt' } })
    expect(missing.data).toBeNull()
    expect(missing.error?.status).toBe(404)

    // Dynamic path parameter + binary Response + DELETE route parity.
    const opened = requireEdenData(
      await client.fs['read-session'].post(undefined, { query: { path: isoFileName } }),
    )
    const rangeResult = await client.fs['read-session']({ id: opened.id }).get({
      query: { start: 0, end: opened.byteLength },
    })
    expect(rangeResult.error).toBeNull()
    expect(rangeResult.data).toBeInstanceOf(ArrayBuffer)
    expect(new TextDecoder().decode(new Uint8Array(rangeResult.data as ArrayBuffer))).toBe(
      'transport-parity-payload',
    )

    const closed = requireEdenData(await client.fs['read-session']({ id: opened.id }).delete())
    expect(closed).toEqual({ closed: true })
  })

  test('preserves typed settings mutations and SSE streaming over the standalone contract', async ({
    client,
  }) => {
    const snapshot = requireEdenData(await client.settings.get())
    const parsed = v.parse(settingsSnapshotSchema, snapshot)
    const nextTheme = parsed.values['workbench.colorTheme'] === 'dark' ? 'light' : 'dark'

    const writeResult = requireEdenData(
      await client.settings.write.post({
        mutationId: 'transport-parity-theme',
        target: 'user',
        operations: [{ kind: 'set', key: 'workbench.colorTheme', value: nextTheme }],
      }),
    )
    expect(writeResult.snapshot.values['workbench.colorTheme']).toBe(nextTheme)

    requireEdenData(
      await client.fs['create-file'].post({
        path: 'sse-parity-probe.txt',
        content: 'standalone-transport-sse-needle',
      }),
    )
    const streamResponse = await client.fs.search.events.get({
      query: {
        path: '',
        query: 'standalone-transport-sse-needle',
        includeContent: true,
        includeNames: false,
        useWorkspaceIndex: false,
      },
    })
    expect(streamResponse.error).toBeNull()

    const eventNames: string[] = []
    for await (const event of parseEdenSseStream(streamResponse.data)) {
      eventNames.push(event.event)
    }
    expect(eventNames).toContain('match')
    expect(eventNames).toContain('done')
  })

  test('preserves orchestration WebSocket protocol parity with the real server', async ({
    server,
  }) => {
    const openSocket = inProcessOrchestrationSocketFactory({
      app: server.app,
      clientOrigin: server.origin,
    })
    const socket = openSocket(`${server.origin.replace('http:', 'ws:')}/orchestration/rpc`)
    const received: OrchestrationWsServerMessage[] = []
    socket.addEventListener('message', (event) => {
      received.push(JSON.parse(String(event.data)) as OrchestrationWsServerMessage)
    })

    await expect.poll(() => received.some((message) => message.kind === 'connected')).toBe(true)
    socket.send(JSON.stringify({ kind: 'ping', requestId: 'parity-ping' }))
    await expect
      .poll(() =>
        received.some((message) => message.kind === 'pong' && message.requestId === 'parity-ping'),
      )
      .toBe(true)
    socket.close()
  })
})
