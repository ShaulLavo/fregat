import type {
  FileSystemEntryMetadata,
  OrchestrationWsClientMessage,
  SettingsSnapshot,
  WorktreeId,
} from '@workspace/contracts'
import type { HealthResponse, PlatformArch, PlatformOs } from '@workspace/contracts/transport'
import { expectTypeOf } from 'vitest'
import type { Client } from '../client'

declare const client: Client

// Valid HTTP GET, query params, dynamic path params, body payloads, and WebSockets infer contract types.
async function validContractCalls() {
  const health = await client.health.get()
  if (health.data) {
    expectTypeOf(health.data).toExtend<HealthResponse>()
    expectTypeOf(health.data.ok).toEqualTypeOf<true>()
    expectTypeOf(health.data.capabilities).toEqualTypeOf<{
      sessionSettlement: true
      sessionSnooze: true
      sessionPinning: true
      sessionPinReorder: true
      sessionActiveReorder: true
      sessionTitleRegeneration: true
    }>()
    expectTypeOf(health.data.platform).toEqualTypeOf<{
      os: PlatformOs
      arch: PlatformArch
    }>()
  }

  const stat = await client.fs.stat.get({ query: { path: 'src/index.ts' } })
  if (stat.data) {
    expectTypeOf(stat.data).toExtend<FileSystemEntryMetadata>()
  }

  const created = await client.fs['create-file'].post({
    path: 'notes.txt',
    content: 'hello',
    overwrite: true,
  })
  if (created.data) {
    expectTypeOf(created.data).toExtend<FileSystemEntryMetadata>()
  }

  const sessionRange = await client.fs['read-session']({ id: 'session-1' }).get({
    query: { start: 0, end: 64 },
  })
  if (sessionRange.data) {
    expectTypeOf(sessionRange.data).toExtend<Response>()
  }

  const settings = await client.settings.get()
  if (settings.data) {
    expectTypeOf(settings.data).toExtend<SettingsSnapshot>()
  }

  const restart = await client.terminal.restart.post({
    worktreeId: 'wt-1' as WorktreeId,
    terminalId: 'main',
  })
  if (restart.data) {
    expectTypeOf(restart.data).toExtend<{ restarted: boolean }>()
  }

  const rpcSocket = client.orchestration.rpc.subscribe()
  const ping: OrchestrationWsClientMessage = { kind: 'ping', requestId: 'req-1' }
  rpcSocket.send(ping)

  client.terminal.subscribe()
  client.lsp.subscribe()
}

// Invalid paths, HTTP methods, query parameters, body payloads, and WS messages must fail to compile.
async function invalidContractCalls() {
  // @ts-expect-error -- unknown route path
  await client.doesNotExist.get()

  // @ts-expect-error -- invalid HTTP method on /health (GET only)
  await client.health.post()

  // @ts-expect-error -- invalid HTTP method on /fs/stat (GET only)
  await client.fs.stat.delete()

  // @ts-expect-error -- invalid HTTP method on /terminal/restart (POST only)
  await client.terminal.restart.get()

  // @ts-expect-error -- missing required query object on /fs/stat
  await client.fs.stat.get({})

  // @ts-expect-error -- wrong query field type on /fs/stat
  await client.fs.stat.get({ query: { path: 123 } })

  // @ts-expect-error -- missing required `to` field on /fs/rename
  await client.fs.rename.post({ from: 'a.txt' })

  // @ts-expect-error -- wrong body field type on /terminal/restart
  await client.terminal.restart.post({ worktreeId: 42, terminalId: 'main' })

  const rpcSocket = client.orchestration.rpc.subscribe()
  // @ts-expect-error -- invalid WebSocket message discriminant
  rpcSocket.send({ kind: 'not-a-valid-rpc-message' })
}

void validContractCalls
void invalidContractCalls
