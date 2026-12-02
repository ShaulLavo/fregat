import serverPackage from '../../package.json' with { type: 'json' }
import { textWriteRequest } from '../../test/file-transport'
import { readTextResponse } from '../../test/file-transport'
import { randomUUID } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  lstat,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { Database } from 'bun:sqlite'
import {
  healthDescriptorSchema,
  ORCHESTRATION_WS_PROTOCOL_VERSION,
  providerInstanceIdSchema,
} from '@workspace/contracts'
import * as v from 'valibot'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, startServer } from '../app'
import {
  closeTestApps,
  createTestApp,
  createTestDatabase,
  createTestServer,
} from '../../test/server'
import { createFakePtyFactory } from '../../test/factories/terminal'
import { createInProcessTerminalSocket } from '../../test/terminal-socket'
import { createInternalError } from '../observability/structured-errors'
import { MockProviderAdapter } from '../provider/adapters/mock'
import { ProviderAdapterRegistry } from '../provider/provider-adapter-registry'
import { testSettingsOptions } from '../settings/testing'
import { textFileVersion } from '../fs/io/version'
import { FsError } from '../fs/errors'
import { defaultBatchEditDriver, type BatchEditDriver } from '../fs/batch-edit'
import { runGit } from '../testing/git'

const TRUSTED_ORIGIN = 'http://localhost:5173'
const roots: string[] = []

afterEach(async () => {
  await closeTestApps()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('fs rpc auth', () => {
  it('returns a stable authenticated descriptor for each independent database', async () => {
    const first = testApp(await fixtureRoot())
    const second = testApp(await fixtureRoot())
    const healthRequest = () =>
      new Request('http://local/health', {
        headers: trustedOriginHeaders(),
      })
    const firstDescriptor = v.parse(
      healthDescriptorSchema,
      await (await first.handle(healthRequest())).json(),
    )
    const repeated = v.parse(
      healthDescriptorSchema,
      await (await first.handle(healthRequest())).json(),
    )
    const secondDescriptor = v.parse(
      healthDescriptorSchema,
      await (await second.handle(healthRequest())).json(),
    )

    expect(firstDescriptor).toMatchObject({
      ok: true,
      label: hostname(),
      protocolVersion: ORCHESTRATION_WS_PROTOCOL_VERSION,
      serverVersion: serverPackage.version,
      platform: { os: process.platform, arch: process.arch },
    })
    expect(repeated.environmentId).toBe(firstDescriptor.environmentId)
    expect(secondDescriptor.environmentId).not.toBe(firstDescriptor.environmentId)
  })

  it('accepts trusted local app origins', async () => {
    const app = testApp(await fixtureRoot())
    const response = await app.handle(
      new Request('http://local/health', {
        headers: { origin: TRUSTED_ORIGIN },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true })
  })

  it('rejects requests without an origin', async () => {
    const app = testApp(await fixtureRoot())
    const response = await app.handle(new Request('http://local/health'))

    expect(response.status).toBe(401)
    expect(await errorCode(response)).toBe('UNAUTHORIZED')
  })

  // A download link on the dev page (5173) navigates to the API port (3001) without an Origin.
  it('accepts a same-site navigation whose referrer is an allowlisted origin', async () => {
    const app = testApp(await fixtureRoot())
    const navigation = (referer: string, site: string) =>
      app.handle(
        new Request('http://local/health', {
          headers: { referer, 'sec-fetch-mode': 'navigate', 'sec-fetch-site': site },
        }),
      )

    expect((await navigation(`${TRUSTED_ORIGIN}/chat`, 'same-site')).status).toBe(200)
    const foreign = await navigation('http://localhost:8080/page', 'same-site')
    expect(foreign.status).toBe(401)
    expect(await errorCode(foreign)).toBe('UNAUTHORIZED')
    const crossSite = await navigation(`${TRUSTED_ORIGIN}/chat`, 'cross-site')
    expect(crossSite.status).toBe(401)
    expect(await errorCode(crossSite)).toBe('UNAUTHORIZED')
  })

  it('rejects disallowed origins', async () => {
    const app = testApp(await fixtureRoot())
    const response = await app.handle(
      new Request('http://local/health', {
        headers: { origin: 'http://evil.localhost' },
      }),
    )

    expect(response.status).toBe(403)
    expect(await errorCode(response)).toBe('FORBIDDEN_ORIGIN')
  })

  it('sets CORS headers for trusted origins', async () => {
    const app = testApp(await fixtureRoot())
    const response = await app.handle(
      new Request('http://local/health', {
        headers: { origin: TRUSTED_ORIGIN },
      }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe(TRUSTED_ORIGIN)
  })

  it.each(['PUT', 'DELETE'])(
    'allows attachment %s preflights only for trusted origins',
    async (method) => {
      const app = testApp(await fixtureRoot())
      const preflight = (origin: string) =>
        app.handle(
          new Request('http://local/attachments/uploads/upload-example', {
            method: 'OPTIONS',
            headers: {
              origin,
              'access-control-request-method': method,
              'access-control-request-headers': 'content-type',
            },
          }),
        )
      const allowed = await preflight(TRUSTED_ORIGIN)
      expect(allowed.headers.get('access-control-allow-origin')).toBe(TRUSTED_ORIGIN)
      expect(allowed.headers.get('access-control-allow-methods')?.split(/,\s*/)).toContain(method)
      expect(
        (await preflight('http://evil.localhost')).headers.get('access-control-allow-origin'),
      ).toBeNull()
    },
  )

  // The regression gate: before the exact-origin collapse this returned 200,
  // because dev-origin mode widened the allowlist to any loopback port.
  it('rejects a loopback origin that is not on the allowlist', async () => {
    const app = testApp(await fixtureRoot())
    const response = await app.handle(
      new Request('http://local/health', {
        headers: { origin: 'http://localhost:9999' },
      }),
    )

    expect(response.status).toBe(403)
    expect(await errorCode(response)).toBe('FORBIDDEN_ORIGIN')
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })

  // localhost and 127.0.0.1 are different origins for the same socket, which is
  // why the launcher has to emit both spellings.
  it('accepts every launcher-listed spelling of the web origin', async () => {
    const app = testApp(await fixtureRoot(), {
      allowedOrigins: ['http://127.0.0.1:5173', 'http://localhost:5173'],
    })

    for (const origin of ['http://127.0.0.1:5173', 'http://localhost:5173']) {
      const response = await app.handle(new Request('http://local/health', { headers: { origin } }))

      expect(response.status).toBe(200)
      expect(response.headers.get('access-control-allow-origin')).toBe(origin)
    }
  })
})

describe('fs rpc filesystem limits', () => {
  it('returns byte size mtime decoded content and content version for valid UTF-8', async () => {
    const root = await fixtureRoot()
    const content = 'héllo\n'
    await writeFile(path.join(root, 'utf8.txt'), content)
    const app = testApp(root)
    const response = await app.handle(
      new Request('http://local/fs/read?path=utf8.txt', {
        headers: trustedOriginHeaders(),
      }),
    )
    const result = (await readTextResponse(response)) as Record<string, unknown>

    expect(response.status).toBe(200)
    expect(result).toMatchObject({
      content,
      path: 'utf8.txt',
      size: Buffer.byteLength(content),
      version: textFileVersion(content),
    })
    expect(result.mtimeMs).toEqual(expect.any(Number))
  })

  it('preserves one leading UTF-8 BOM as U+FEFF in decoded content and content version', async () => {
    const root = await fixtureRoot()
    const content = '\uFEFFhello'
    await writeFile(path.join(root, 'bom.txt'), content)
    const app = testApp(root)
    const response = await app.handle(
      new Request('http://local/fs/read?path=bom.txt', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    expect(await readTextResponse(response)).toMatchObject({
      content,
      size: Buffer.byteLength(content),
      version: textFileVersion(content),
    })
  })

  it('serves malformed UTF-8 as replacement characters and marks the read lossy', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'malformed.txt'), new Uint8Array([0x66, 0x80, 0x6f]))
    const app = testApp(root)
    const response = await app.handle(
      new Request('http://local/fs/read?path=malformed.txt', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    expect(await readTextResponse(response)).toMatchObject({
      content: 'f\uFFFDo',
      encoding: 'utf8',
      lossy: true,
      seemsBinary: false,
      size: 3,
    })
  })

  it('serves a NUL-bearing file as text and flags it as seeming binary', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'nul.txt'), 'left\0right')
    const app = testApp(root)
    const response = await app.handle(
      new Request('http://local/fs/read?path=nul.txt', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    expect(await readTextResponse(response)).toMatchObject({
      content: 'left\0right',
      // Valid UTF-8 throughout, so the bytes still round-trip even though it looks binary.
      lossy: false,
      seemsBinary: true,
    })
  })

  it('refuses a binary-looking file only when the caller asks for text only', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'nul.txt'), 'left\0right')
    const app = testApp(root)
    const response = await app.handle(
      new Request('http://local/fs/read?path=nul.txt&acceptTextOnly=true', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(415)
    expect(await errorCode(response)).toBe('FILE_IS_BINARY')
  })

  it('decodes a UTF-16 file instead of refusing it, and marks it lossy', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'utf16.txt'), Buffer.from('\uFEFFhello', 'utf16le'))
    const app = testApp(root)
    const response = await app.handle(
      new Request('http://local/fs/read?path=utf16.txt&acceptTextOnly=true', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    expect(await readTextResponse(response)).toMatchObject({
      content: '\uFEFFhello',
      encoding: 'utf16le',
      // We only ever write UTF-8 back, so a UTF-16 source cannot round-trip through an edit.
      lossy: true,
      seemsBinary: false,
    })
  })

  it('never fails a read of a readable regular file, whatever its bytes', async () => {
    const root = await fixtureRoot()
    const bytes = new Uint8Array(1024)
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 256
    await writeFile(path.join(root, 'random.bin'), bytes)
    const app = testApp(root)
    const response = await app.handle(
      new Request('http://local/fs/read?path=random.bin', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    expect(await readTextResponse(response)).toMatchObject({ seemsBinary: true, size: 1024 })
  })

  it('hashes original malformed bytes and carries Unicode paths in headers', async () => {
    const root = await fixtureRoot()
    const name = 'שלום 文.txt'
    const bytes = new Uint8Array([0x66, 0x80, 0x6f])
    await writeFile(path.join(root, name), bytes)
    const response = await testApp(root).handle(
      new Request(`http://local/fs/read?path=${encodeURIComponent(name)}`, {
        headers: trustedOriginHeaders(),
      }),
    )
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('x-fs-version')).toBe(textFileVersion(bytes))
    expect(response.headers.get('x-fs-version')).not.toBe(textFileVersion('f�' + 'o'))
    expect(await readTextResponse(response)).toMatchObject({ path: name, content: 'f�o', size: 3 })
  })

  it('saves raw UTF-8 BOMs and enforces the outgoing file size cap', async () => {
    const root = await fixtureRoot()
    const app = testApp(root, { maxTextFileBytes: 5 })
    const content = '\uFEFFé'
    const saved = await app.handle(
      textWriteRequest('http://local/fs/write', {
        method: 'POST',
        headers: trustedOriginHeaders(),
        body: { path: 'bom.txt', content },
      }),
    )
    expect(saved.status).toBe(200)
    expect(await readFile(path.join(root, 'bom.txt'))).toEqual(Buffer.from(content))
    const refused = await app.handle(
      textWriteRequest('http://local/fs/write', {
        method: 'POST',
        headers: trustedOriginHeaders(),
        body: { path: 'bom.txt', content: content + 'a' },
      }),
    )
    expect(refused.status).toBe(413)
    expect(await errorCode(refused)).toBe('FILE_TOO_LARGE')
    expect(await readFile(path.join(root, 'bom.txt'))).toEqual(Buffer.from(content))
  })

  it.each([
    { body: { path: 'omitted.txt' }, bytes: Buffer.from(''), status: 200 },
    { body: { path: 'empty.txt', content: '' }, bytes: Buffer.from(''), status: 200 },
    { body: { path: 'ascii.txt', content: 'abcde' }, bytes: Buffer.from('abcde'), status: 200 },
    {
      body: { path: 'false.txt', overwrite: false },
      bytes: Buffer.from(''),
      status: 200,
    },
    {
      body: { path: 'exact.txt', content: 'éabc' },
      bytes: Buffer.from('éabc'),
      status: 200,
    },
    {
      body: { path: 'false-exact.txt', content: 'éabc', overwrite: false },
      bytes: Buffer.from('éabc'),
      status: 200,
    },
    { body: { path: 'over.txt', content: 'éabcd' }, bytes: Buffer.from('éabcd'), status: 413 },
    {
      body: { path: 'false-over.txt', content: 'éabcd', overwrite: false },
      bytes: Buffer.from('éabcd'),
      status: 413,
    },
  ])('enforces the byte cap for exclusive creates: %#', async ({ body, bytes, status }) => {
    const root = await fixtureRoot()
    const app = testApp(root, { maxTextFileBytes: 5 })
    const response = await app.handle(
      new Request('http://local/fs/create-file', {
        body: JSON.stringify(body),
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )

    expect(response.status).toBe(status)
    const target = path.join(root, body.path)
    if (status === 413) {
      expect(await errorCode(response)).toBe('FILE_TOO_LARGE')
      await expect(lstat(target)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readdir(root)).toEqual([])
      return
    }

    expect(await readFile(target)).toEqual(bytes)
  })

  it.each([
    { path: 'overwrite-exact.txt', content: 'éabc', bytes: Buffer.from('éabc'), status: 200 },
    { path: 'overwrite-over.txt', content: 'éabcd', bytes: Buffer.from('base'), status: 413 },
  ])(
    'keeps overwrite byte-cap protection: %#',
    async ({ path: targetPath, content, bytes, status }) => {
      const root = await fixtureRoot()
      const target = path.join(root, targetPath)
      await writeFile(target, 'base')
      const app = testApp(root, { maxTextFileBytes: 5 })
      const response = await app.handle(
        new Request('http://local/fs/create-file', {
          body: JSON.stringify({ content, overwrite: true, path: targetPath }),
          headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
          method: 'POST',
        }),
      )

      expect(response.status).toBe(status)
      if (status === 413) {
        expect(await errorCode(response)).toBe('FILE_TOO_LARGE')
      }
      expect(await readFile(target)).toEqual(bytes)
      expect(await readdir(root)).toEqual([targetPath])
    },
  )

  it('preserves existing bytes when an exclusive create collides', async () => {
    const root = await fixtureRoot()
    const target = path.join(root, 'occupied.txt')
    await writeFile(target, 'before')
    const app = testApp(root, { maxTextFileBytes: 5 })
    const response = await app.handle(
      new Request('http://local/fs/create-file', {
        body: JSON.stringify({ content: 'after', path: 'occupied.txt' }),
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )

    expect(response.status).toBe(409)
    expect(await errorCode(response)).toBe('ALREADY_EXISTS')
    expect(await readFile(target)).toEqual(Buffer.from('before'))
  })

  it('refuses to overwrite a file whose bytes do not round-trip as UTF-8', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'malformed.txt'), new Uint8Array([0x66, 0x80, 0x6f]))
    const app = testApp(root)
    const response = await app.handle(
      textWriteRequest('http://local/fs/write', {
        body: { content: 'f\uFFFDo', path: 'malformed.txt' },
        headers: { ...trustedOriginHeaders(), 'content-type': 'application/json' },
        method: 'POST',
      }),
    )

    expect(response.status).toBe(409)
    expect(await errorCode(response)).toBe('LOSSY_WRITE_BLOCKED')
    expect(await readFile(path.join(root, 'malformed.txt'))).toEqual(
      Buffer.from([0x66, 0x80, 0x6f]),
    )
  })

  it('allows overwriting a NUL-bearing file, because those bytes do round-trip', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'nul.txt'), 'left\0right')
    const app = testApp(root)
    const response = await app.handle(
      textWriteRequest('http://local/fs/write', {
        body: { content: 'edited', path: 'nul.txt' },
        headers: { ...trustedOriginHeaders(), 'content-type': 'application/json' },
        method: 'POST',
      }),
    )

    expect(response.status).toBe(200)
    expect(await readFile(path.join(root, 'nul.txt'), 'utf8')).toBe('edited')
  })

  it('reports home as the default browsing path while keeping root selectable', async () => {
    const root = await fixtureRoot()
    const home = path.join(root, 'home')
    await mkdir(home, { recursive: true })
    const app = testApp(root, { homeDirectory: home })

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
    expect(await health.json()).toMatchObject({
      defaultPath: 'home',
      homePath: 'home',
      systemRoot: path.parse(home).root,
      workspaceRoot: root,
    })
    expect(tree.status).toBe(200)
    expect(await tree.json()).toMatchObject({ path: '' })
  })

  it('reports no index at boot, then one for the root a project stream holds', async () => {
    const root = await fixtureRoot()
    await mkdir(path.join(root, 'repo'), { recursive: true })
    const app = testApp(root, { watch: false })
    const health = async () =>
      (await (
        await app.handle(new Request('http://local/health', { headers: trustedOriginHeaders() }))
      ).json()) as { workspaceIndexes: { holderCount: number; scanRoot: string | null }[] }

    expect((await health()).workspaceIndexes).toEqual([])

    const stream = await app.handle(
      new Request('http://local/fs/events?path=repo', { headers: trustedOriginHeaders() }),
    )
    const events = createSseReader(stream)
    expect(await events.next()).toMatchObject({ type: 'ready' })

    expect((await health()).workspaceIndexes).toMatchObject([
      { holderCount: 1, scanRoot: path.join(root, 'repo') },
    ])
    await events.close()
  })

  it('rejects text reads above the configured cap', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'large.txt'), '')
    await truncate(path.join(root, 'large.txt'), 6)
    const app = testApp(root, { maxTextFileBytes: 5 })
    const response = await app.handle(
      new Request('http://local/fs/read?path=large.txt', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(413)
    expect(await errorCode(response)).toBe('FILE_TOO_LARGE')
  })

  it('applies the text size guard before malformed UTF-8 decoding', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'large-malformed.txt'), new Uint8Array([0x80, 0x80]))
    const app = testApp(root, { maxTextFileBytes: 1 })
    const response = await app.handle(
      new Request('http://local/fs/read?path=large-malformed.txt', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(413)
    expect(await errorCode(response)).toBe('FILE_TOO_LARGE')
  })

  it('conflicts when a base-version write target disappeared', async () => {
    const root = await fixtureRoot()
    const app = testApp(root)
    const response = await app.handle(
      textWriteRequest('http://local/fs/write', {
        body: {
          baseVersion: textFileVersion('before'),
          content: 'after',
          path: 'missing.txt',
        },
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )

    expect(response.status).toBe(409)
    expect(await errorCode(response)).toBe('FILE_CHANGED')
  })

  it('loads symlink directory targets through the tree API with the default root', async () => {
    const root = await fixtureRoot()
    const outside = await fixtureRoot()
    await mkdir(path.join(outside, 'target'), { recursive: true })
    await writeFile(path.join(outside, 'target', 'secret.txt'), 'hidden')
    await symlink(path.join(outside, 'target'), path.join(root, 'linked'))
    const app = createTestApp({
      auth: { allowedOrigins: [TRUSTED_ORIGIN] },
      settings: testSettingsOptions(root),
      watch: false,
    })
    const rootPath = path.relative(path.parse(root).root, root).replaceAll(path.sep, '/')
    const linkedPath = `${rootPath}/linked`

    const response = await app.handle(
      new Request(`http://local/fs/tree?${new URLSearchParams({ path: rootPath, depth: '2' })}`, {
        headers: trustedOriginHeaders(),
      }),
    )
    const payload = (await response.json()) as {
      entries: Array<{
        children?: Array<{ path: string; type: string }>
        path: string
        targetType?: string
        type: string
      }>
    }
    const linked = payload.entries.find((entry) => entry.path === linkedPath)

    expect(response.status).toBe(200)
    expect(linked).toMatchObject({
      path: linkedPath,
      targetType: 'directory',
      type: 'symlink',
    })
    expect(linked?.children).toContainEqual(
      expect.objectContaining({ path: `${linkedPath}/secret.txt`, type: 'file' }),
    )
    expect((await lstat(path.join(root, 'linked'))).isSymbolicLink()).toBe(true)
  })

  it('reads and writes symlink file targets without replacing the link with the default root', async () => {
    const root = await fixtureRoot()
    const outside = await fixtureRoot()
    const target = path.join(outside, 'target.txt')
    const linked = path.join(root, 'linked.txt')
    await writeFile(target, 'before')
    await symlink(target, linked)
    const app = createTestApp({
      auth: { allowedOrigins: [TRUSTED_ORIGIN] },
      settings: testSettingsOptions(root),
      watch: false,
    })
    const linkedPath = path.relative(path.parse(linked).root, linked).replaceAll(path.sep, '/')

    const read = await app.handle(
      new Request(`http://local/fs/read?${new URLSearchParams({ path: linkedPath })}`, {
        headers: trustedOriginHeaders(),
      }),
    )
    const written = await app.handle(
      textWriteRequest('http://local/fs/write', {
        body: { path: linkedPath, content: 'after' },
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )

    expect(read.status).toBe(200)
    expect(await readTextResponse(read)).toMatchObject({
      content: 'before',
      path: linkedPath,
    })
    expect(written.status).toBe(200)
    expect(await written.json()).toMatchObject({
      path: linkedPath,
      targetType: 'file',
      type: 'symlink',
    })
    expect(await readFile(target, 'utf8')).toBe('after')
    expect((await lstat(linked)).isSymbolicLink()).toBe(true)
  })

  it('filters ignored tree entries and keeps directory-first sorting', async () => {
    const root = await fixtureRoot()
    await Promise.all([
      mkdir(path.join(root, '.git'), { recursive: true }),
      mkdir(path.join(root, 'z-dir'), { recursive: true }),
      mkdir(path.join(root, 'a-dir'), { recursive: true }),
      writeFile(path.join(root, 'b.txt'), 'ok'),
      writeFile(path.join(root, 'a.txt'), 'ok'),
    ])
    const app = testApp(root)

    const response = await app.handle(
      new Request('http://local/fs/tree?path=&depth=1', {
        headers: trustedOriginHeaders(),
      }),
    )
    const payload = (await response.json()) as {
      entries: Array<{ path: string }>
    }

    expect(response.status).toBe(200)
    expect(payload.entries.map((entry) => entry.path)).toEqual(['a-dir', 'z-dir', 'a.txt', 'b.txt'])
  })

  it('loads large directories through bounded concurrent stat reads', async () => {
    const root = await fixtureRoot()
    await Promise.all(
      Array.from({ length: 96 }, (_, index) =>
        writeFile(path.join(root, `file-${index}.txt`), 'ok'),
      ),
    )
    const app = testApp(root, { treeConcurrency: 4 })

    const response = await app.handle(
      new Request('http://local/fs/tree?path=&depth=1', {
        headers: trustedOriginHeaders(),
      }),
    )
    const payload = (await response.json()) as {
      entries: Array<{ path: string }>
    }

    expect(response.status).toBe(200)
    expect(payload.entries).toHaveLength(96)
  })

  it('reports native watcher state', async () => {
    const enabled = testApp(await fixtureRoot())
    const disabled = testApp(await fixtureRoot(), { watch: false })

    const enabledHealth = await enabled.handle(
      new Request('http://local/health', {
        headers: trustedOriginHeaders(),
      }),
    )
    const disabledHealth = await disabled.handle(
      new Request('http://local/health', {
        headers: trustedOriginHeaders(),
      }),
    )

    const enabledPayload = await enabledHealth.json()
    const disabledPayload = await disabledHealth.json()

    expect(enabledPayload).toMatchObject({
      watchEnabled: true,
      workspaceIndexes: [],
    })
    expect(enabledPayload.nativeWatcherCount).toEqual(expect.any(Number))
    expect(disabledPayload).toMatchObject({
      nativeWatcherCount: 0,
      watchEnabled: false,
      workspaceIndexes: [],
    })
  })

  it('keeps workspace indexing off for system-root browsing without a configured workspace', async () => {
    const root = await fixtureRoot()
    const app = createTestApp({
      auth: {
        allowedOrigins: [TRUSTED_ORIGIN],
      },
      homeDirectory: root,
      settings: testSettingsOptions(root),
      systemRoot: root,
    })

    const health = await app.handle(
      new Request('http://local/health', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({
      nativeWatcherCount: 0,
      watchEnabled: true,
      workspaceIndexes: [],
      workspaceRoot: root,
    })
  })
})

describe('fs batch edit rpc', () => {
  it('applies an ordered batch in a single request and keeps responses content-free', async () => {
    const root = await fixtureRoot()
    const target = path.join(root, 'route.txt')
    await writeFile(target, 'before')
    const stats = await lstat(target)
    const app = testApp(root)
    const writeId = randomUUID()
    const response = await postBatchEdit(app, {
      operations: [
        {
          expected: {
            kind: 'snapshot',
            mtimeMs: stats.mtimeMs,
            version: textFileVersion('before'),
          },
          index: 0,
          kind: 'write',
          path: 'route.txt',
          text: 'after',
        },
      ],
      workspace: '',
      writeId,
    })

    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result).toMatchObject({
      applied: [expect.objectContaining({ index: 0, kind: 'write', path: 'route.txt' })],
      entries: [expect.objectContaining({ exists: true, path: 'route.txt', type: 'file' })],
      status: 'applied',
      writeId,
    })
    expect(await readFile(target, 'utf8')).toBe('after')
    expect(JSON.stringify(result)).not.toMatch(/before|after|stage|\/private\//u)
  })

  it('rejects a stale upfront batch with zero writes', async () => {
    const root = await fixtureRoot()
    const firstPath = path.join(root, 'first.txt')
    const secondPath = path.join(root, 'second.txt')
    await writeFile(firstPath, 'first-before')
    await writeFile(secondPath, 'second-before')
    const [firstStats, secondStats] = await Promise.all([lstat(firstPath), lstat(secondPath)])
    const app = testApp(root)

    const response = await postBatchEdit(app, {
      operations: [
        batchWriteOperation(0, 'first.txt', 'first-before', 'first-after', firstStats.mtimeMs),
        batchWriteOperation(1, 'second.txt', 'wrong-version', 'second-after', secondStats.mtimeMs),
      ],
      workspace: '',
      writeId: randomUUID(),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'WORKSPACE_EDIT_STALE' } })
    expect(await readFile(firstPath, 'utf8')).toBe('first-before')
    expect(await readFile(secondPath, 'utf8')).toBe('second-before')
  })

  it('returns a structured partial payload when a later atomic rename fails', async () => {
    const root = await fixtureRoot()
    const firstPath = path.join(root, 'first.txt')
    const secondPath = path.join(root, 'second.txt')
    await writeFile(firstPath, 'first-before')
    await writeFile(secondPath, 'second-before')
    const [firstStats, secondStats] = await Promise.all([lstat(firstPath), lstat(secondPath)])
    const app = testApp(root, { batchEditDriver: failingCommitDriver(secondPath) })
    const writeId = randomUUID()

    const response = await postBatchEdit(app, {
      operations: [
        batchWriteOperation(0, 'first.txt', 'first-before', 'first-after', firstStats.mtimeMs),
        batchWriteOperation(1, 'second.txt', 'second-before', 'second-after', secondStats.mtimeMs),
      ],
      workspace: '',
      writeId,
    })

    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result).toMatchObject({
      applied: [expect.objectContaining({ index: 0, kind: 'write', path: 'first.txt' })],
      failed: expect.objectContaining({
        code: 'OPERATION_FAILED',
        index: 1,
        kind: 'write',
        path: 'second.txt',
      }),
      status: 'partial',
      unattempted: [],
      writeId,
    })
    expect(await readFile(firstPath, 'utf8')).toBe('first-after')
    expect(await readFile(secondPath, 'utf8')).toBe('second-before')
    expect(JSON.stringify(result)).not.toMatch(/first-before|first-after|stage|\/private\//u)
  })
})

describe('fs rpc search', () => {
  it('streams name matches with file metadata', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'metadata-target.ts'), 'needle')
    const app = testApp(root)
    const stream = await app.handle(
      new Request('http://local/fs/search/events?query=metadata&includeContent=false', {
        headers: trustedOriginHeaders(),
      }),
    )
    const events = createSseReader(stream)
    const match = await events.next()

    expect(match).toMatchObject({
      match: {
        birthtimeMs: expect.any(Number),
        kind: 'name',
        mtimeMs: expect.any(Number),
        path: 'metadata-target.ts',
        size: 6,
        source: 'disk',
        type: 'file',
      },
    })
    await events.close()
  })
})

describe('fs rpc events', () => {
  it('delivers child path changes to parent path subscriptions', async () => {
    const root = await fixtureRoot()
    await mkdir(path.join(root, 'src'), { recursive: true })
    const app = testApp(root, { watch: false })
    const stream = await app.handle(
      new Request('http://local/fs/events?path=src', {
        headers: trustedOriginHeaders(),
      }),
    )
    const events = createSseReader(stream)

    expect(await events.next()).toMatchObject({ type: 'ready' })

    const created = app.handle(
      new Request('http://local/fs/create-file', {
        body: JSON.stringify({ path: 'src/child.txt', content: 'ok' }),
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )

    expect(await events.next()).toMatchObject({
      path: 'src/child.txt',
      type: 'created',
    })
    expect((await created).status).toBe(200)
    await events.close()
  })

  it('includes entry metadata on changed events for existing files', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'file.txt'), 'before')
    const app = testApp(root, { watch: false })
    const stream = await app.handle(
      new Request('http://local/fs/events', {
        headers: trustedOriginHeaders(),
      }),
    )
    const events = createSseReader(stream)

    expect(await events.next()).toMatchObject({ type: 'ready' })

    const changed = app.handle(
      textWriteRequest('http://local/fs/write', {
        body: { path: 'file.txt', content: 'after' },
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )
    const event = await events.next()

    expect(event).toMatchObject({
      entry: {
        name: 'file.txt',
        path: 'file.txt',
        size: 5,
        type: 'file',
      },
      path: 'file.txt',
      type: 'changed',
    })
    expect(typeof event.entry).toBe('object')
    expect(typeof (event.entry as Record<string, unknown>).mtimeMs).toBe('number')
    expect((await changed).status).toBe(200)
    await events.close()
  })

  it('does not include entry metadata on deleted events', async () => {
    const root = await fixtureRoot()
    const app = testApp(root, { watch: false })
    const stream = await app.handle(
      new Request('http://local/fs/events', {
        headers: trustedOriginHeaders(),
      }),
    )
    const events = createSseReader(stream)

    expect(await events.next()).toMatchObject({ type: 'ready' })

    const created = await app.handle(
      new Request('http://local/fs/create-file', {
        body: JSON.stringify({ path: 'gone.txt', content: 'ok' }),
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )
    expect(created.status).toBe(200)
    expect(await events.next()).toMatchObject({ type: 'created' })

    const deleted = app.handle(
      new Request('http://local/fs/delete', {
        body: JSON.stringify({ path: 'gone.txt' }),
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )
    const event = await events.next()

    expect(event).toMatchObject({
      path: 'gone.txt',
      type: 'deleted',
    })
    expect(event).not.toHaveProperty('entry')
    expect((await deleted).status).toBe(200)
    await events.close()
  })

  it('filters ignored path changes out of event streams', async () => {
    const root = await fixtureRoot()
    await mkdir(path.join(root, 'node_modules'), { recursive: true })
    const app = testApp(root, { watch: false })
    const stream = await app.handle(
      new Request('http://local/fs/events', {
        headers: trustedOriginHeaders(),
      }),
    )
    const events = createSseReader(stream)

    expect(await events.next()).toMatchObject({ type: 'ready' })

    const created = await app.handle(
      new Request('http://local/fs/create-file', {
        body: JSON.stringify({ path: 'node_modules/ignored.txt' }),
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )

    expect(created.status).toBe(200)

    // The ignored create must emit nothing. Drain deterministically by issuing a
    // visible create: since the stream is ordered, if the ignored create had
    // emitted it would arrive before this sentinel.
    const sentinel = await app.handle(
      new Request('http://local/fs/create-file', {
        body: JSON.stringify({ path: 'visible.txt' }),
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )

    expect(sentinel.status).toBe(200)
    expect(await nextEvent(events)).toMatchObject({ path: 'visible.txt', type: 'created' })
    await events.close()
  })

  it('reports external file creations from the native watcher', async () => {
    const root = await fixtureRoot()
    const app = testApp(root)
    const stream = await app.handle(
      new Request('http://local/fs/events', {
        headers: trustedOriginHeaders(),
      }),
    )
    const events = createSseReader(stream)

    await waitForNativeWatcher(events)

    await writeFile(path.join(root, 'external-create.txt'), 'ok')
    const created = await nextMatchingEvent(
      events,
      (candidate) => candidate.type === 'created' && candidate.path === 'external-create.txt',
    )

    expect(created).toMatchObject({
      entry: {
        name: 'external-create.txt',
        path: 'external-create.txt',
        type: 'file',
      },
      path: 'external-create.txt',
      type: 'created',
    })
    // Non-atomic writeFile issues open(O_CREAT) before write(); under load, inotify can stat the
    // 0-byte inode on `created` and report the 2-byte payload on a follow-up `changed` (or `created`
    // under macOS FSEvents) event.
    const settled =
      eventEntrySize(created) === 2
        ? created
        : await nextMatchingEvent(
            events,
            (candidate) =>
              (candidate.type === 'created' || candidate.type === 'changed') &&
              candidate.path === 'external-create.txt' &&
              eventEntrySize(candidate) === 2,
          )
    expect(settled).toMatchObject({
      entry: {
        name: 'external-create.txt',
        path: 'external-create.txt',
        size: 2,
        type: 'file',
      },
      path: 'external-create.txt',
    })
    await events.close()
  })

  it('reports external file updates from the native watcher', async () => {
    const root = await fixtureRoot()
    // Seed before the watcher exists, the way the deletion test does. Creating
    // and then updating a file through a live watcher puts both writes in one
    // inotify batch, which coalesces them into the single `created` event — so
    // the update this test is about would never arrive on its own.
    await writeFile(path.join(root, 'external-update.txt'), 'before')

    const app = testApp(root)
    const stream = await app.handle(
      new Request('http://local/fs/events', {
        headers: trustedOriginHeaders(),
      }),
    )
    const events = createSseReader(stream)

    await waitForNativeWatcher(events)

    await writeFile(path.join(root, 'external-update.txt'), 'after')
    const event = await nextMatchingEvent(
      events,
      (candidate) =>
        candidate.type === 'changed' &&
        candidate.path === 'external-update.txt' &&
        eventEntrySize(candidate) === 5,
    )

    expect(event).toMatchObject({
      entry: {
        name: 'external-update.txt',
        path: 'external-update.txt',
        size: 5,
        type: 'file',
      },
      path: 'external-update.txt',
      type: 'changed',
    })
    await events.close()
  })

  it('reports external file deletions from the native watcher', async () => {
    const root = await fixtureRoot()
    await writeFile(path.join(root, 'external-delete.txt'), 'ok')
    const app = testApp(root)
    const stream = await app.handle(
      new Request('http://local/fs/events', {
        headers: trustedOriginHeaders(),
      }),
    )
    const events = createSseReader(stream)

    await waitForNativeWatcher(events)

    await rm(path.join(root, 'external-delete.txt'))
    const event = await nextMatchingEvent(
      events,
      (candidate) => candidate.type === 'deleted' && candidate.path === 'external-delete.txt',
    )

    expect(event).toMatchObject({
      path: 'external-delete.txt',
      type: 'deleted',
    })
    expect(event).not.toHaveProperty('entry')
    await events.close()
  })

  it('filters ignored external path changes out of event streams', async () => {
    const root = await fixtureRoot()
    const app = testApp(root)
    const stream = await app.handle(
      new Request('http://local/fs/events', {
        headers: trustedOriginHeaders(),
      }),
    )
    const events = createSseReader(stream)

    await waitForNativeWatcher(events)

    await mkdir(path.join(root, 'node_modules'), { recursive: true })
    await writeFile(path.join(root, 'node_modules', 'ignored.txt'), 'ok')
    await mkdir(path.join(root, 'logs'), { recursive: true })
    await writeFile(path.join(root, 'logs', '2026-05-25.jsonl'), '{}\n')

    // The ignored external changes must emit nothing, and a visible write is the
    // sentinel that proves the watcher got that far. Linux delivers a burst of
    // writes as one coalesced batch, so the sentinel needs its own batch or its
    // event is merged into an ignored one and never surfaces at all.
    await settleWatcher()

    await writeFile(path.join(root, 'visible.txt'), 'ok')
    // Drain rather than demanding the sentinel be first: batching decides the
    // order, so a leak is "an ignored path appeared", not "it appeared early".
    const event = await nextMatchingEvent(events, (candidate) => {
      expect(candidate.path).not.toMatch(/^(node_modules|logs)\//)
      return candidate.path === 'visible.txt'
    })

    expect(event).toMatchObject({ path: 'visible.txt' })
    await events.close()
  })
})

describe('git rpc', () => {
  it('reports status, diffs, and staged files', async () => {
    const root = await fixtureRoot()
    await initGitRepository(root)
    await writeFile(path.join(root, 'tracked.txt'), 'before\n')
    await runGit(root, ['add', 'tracked.txt'])
    await runGit(root, ['commit', '-m', 'initial'])
    await writeFile(path.join(root, 'tracked.txt'), 'after\n')
    await writeFile(path.join(root, 'new.txt'), 'new\n')
    const app = testApp(root)

    const status = await app.handle(
      new Request('http://local/git/status', {
        headers: trustedOriginHeaders(),
      }),
    )
    const diff = await app.handle(
      new Request('http://local/git/diff?path=tracked.txt', {
        headers: trustedOriginHeaders(),
      }),
    )
    const untrackedDiff = await app.handle(
      new Request('http://local/git/diff?path=new.txt', {
        headers: trustedOriginHeaders(),
      }),
    )
    const staged = await app.handle(
      new Request('http://local/git/stage', {
        body: JSON.stringify({ paths: ['tracked.txt'] }),
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        method: 'POST',
      }),
    )

    expect(status.status).toBe(200)
    const statusPayload = (await status.json()) as GitStatusTestPayload
    expect(statusPayload.repository).toMatchObject({ path: '' })
    expect(statusPayload.files).toContainEqual(
      expect.objectContaining({ path: 'new.txt', status: 'untracked' }),
    )
    expect(statusPayload.files).toContainEqual(
      expect.objectContaining({ path: 'tracked.txt', status: 'modified' }),
    )
    expect(diff.status).toBe(200)
    const diffPayload = (await diff.json()) as GitDiffTestPayload
    expect(diffPayload).toMatchObject([
      {
        path: 'tracked.txt',
        staged: false,
        hunks: [
          {
            changes: [
              { oldLine: 1, text: 'before', type: 'deleted' },
              { newLine: 1, text: 'after', type: 'added' },
            ],
          },
        ],
      },
    ])
    expect(diffPayload[0].oldObjectId).toEqual(expect.any(String))
    expect(diffPayload[0].newObjectId).toEqual(expect.any(String))
    expect(diffPayload[0].oldText).toBe('before\n')
    expect(diffPayload[0].newText).toBe('after\n')
    expect(untrackedDiff.status).toBe(200)
    const untrackedDiffPayload = (await untrackedDiff.json()) as GitDiffTestPayload
    expect(untrackedDiffPayload).toMatchObject([
      {
        oldFileMissing: true,
        path: 'new.txt',
        staged: false,
        hunks: [
          {
            changes: [{ newLine: 1, text: 'new', type: 'added' }],
          },
        ],
      },
    ])
    expect(untrackedDiffPayload[0].oldText).toBe('')
    expect(untrackedDiffPayload[0].newText).toBe('new\n')
    expect(staged.status).toBe(200)
    const stagedPayload = (await staged.json()) as GitStatusTestPayload
    expect(stagedPayload.files).toContainEqual(
      expect.objectContaining({ path: 'new.txt', status: 'untracked' }),
    )
    expect(stagedPayload.files).toContainEqual(
      expect.objectContaining({
        index: 'modified',
        path: 'tracked.txt',
        status: 'modified',
        worktree: 'unmodified',
      }),
    )
  })

  it('renders staged blob snapshots after the index changes', async () => {
    const root = await fixtureRoot()
    await initGitRepository(root)
    await writeFile(path.join(root, 'tracked.txt'), 'before\n')
    await runGit(root, ['add', 'tracked.txt'])
    await runGit(root, ['commit', '-m', 'initial'])
    await writeFile(path.join(root, 'tracked.txt'), 'after\n')
    await runGit(root, ['add', 'tracked.txt'])
    const app = testApp(root)

    const live = await app.handle(
      new Request('http://local/git/diff?path=tracked.txt&staged=true', {
        headers: trustedOriginHeaders(),
      }),
    )
    expect(live.status).toBe(200)
    const [snapshot] = (await live.json()) as GitDiffTestPayload
    await runGit(root, ['restore', '--staged', 'tracked.txt'])

    const stale = await app.handle(
      new Request(`http://local/git/diff/blob?${blobDiffParams(snapshot)}`, {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(stale.status).toBe(200)
    expect(await stale.json()).toMatchObject([
      {
        newObjectId: snapshot.newObjectId,
        oldObjectId: snapshot.oldObjectId,
        newText: 'after\n',
        oldText: 'before\n',
        path: 'tracked.txt',
        hunks: [
          {
            changes: [
              { oldLine: 1, text: 'before', type: 'deleted' },
              { newLine: 1, text: 'after', type: 'added' },
            ],
          },
        ],
      },
    ])
  })

  it('pins large live diffs without materializing their content', async () => {
    const root = await fixtureRoot()
    await initGitRepository(root)
    await writeFile(path.join(root, 'binary.dat'), new Uint8Array([0, 1, 2]))
    await writeFile(path.join(root, 'large.txt'), 'one\n')
    await runGit(root, ['add', 'binary.dat', 'large.txt'])
    await runGit(root, ['commit', '-m', 'initial'])
    await writeFile(path.join(root, 'binary.dat'), new Uint8Array([0, 1, 3]))
    await writeFile(path.join(root, 'large.txt'), 'x'.repeat(1024 * 1024 + 1))
    await mkdir(path.join(root, '.platform-test'), { recursive: true })
    await writeFile(
      path.join(root, '.platform-test', 'settings.json'),
      JSON.stringify({ 'git.maxDiffFileSizeMiB': 1 }),
    )
    const app = testApp(root)

    const binary = await app.handle(
      new Request('http://local/git/diff?path=binary.dat', {
        headers: trustedOriginHeaders(),
      }),
    )
    const large = await app.handle(
      new Request('http://local/git/diff?path=large.txt', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(binary.status).toBe(200)
    const [binaryDiff] = (await binary.json()) as GitDiffTestPayload
    expect(binaryDiff.path).toBe('binary.dat')
    expect(binaryDiff.hunks).toEqual([])
    expect(binaryDiff.oldObjectId).toBeUndefined()
    expect(binaryDiff.newObjectId).toBeUndefined()
    expect(binaryDiff.oldText).toBeUndefined()
    expect(binaryDiff.newText).toBeUndefined()

    expect(large.status).toBe(200)
    const [largeDiff] = (await large.json()) as GitDiffTestPayload
    expect(largeDiff.path).toBe('large.txt')
    expect(largeDiff.hunks).toEqual([])
    expect(largeDiff.omitted).toBe('size')
    expect(largeDiff.oldObjectId).toEqual(expect.any(String))
    expect(largeDiff.newObjectId).toEqual(expect.any(String))
    expect(largeDiff.oldText).toBeUndefined()
    expect(largeDiff.newText).toBeUndefined()
  })

  it('reports untracked files above the diff limit', async () => {
    const root = await fixtureRoot()
    await initGitRepository(root)
    await writeFile(path.join(root, 'large.txt'), 'x'.repeat(1024 * 1024 + 1))
    await mkdir(path.join(root, '.platform-test'), { recursive: true })
    await writeFile(
      path.join(root, '.platform-test', 'settings.json'),
      JSON.stringify({ 'git.maxDiffFileSizeMiB': 1 }),
    )
    const app = testApp(root)

    const response = await app.handle(
      new Request('http://local/git/diff?path=large.txt', {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject([{ path: 'large.txt', omitted: 'size', patch: '' }])
  })

  it('omits blob text when the opened snapshot exceeds the text limit', async () => {
    const root = await fixtureRoot()
    await initGitRepository(root)
    await writeFile(path.join(root, 'old.txt'), 'one\n')
    await writeFile(path.join(root, 'new.txt'), 'x'.repeat(1024 * 1024 + 1))
    const oldObject = await runGit(root, ['hash-object', '-w', 'old.txt'])
    const newObject = await runGit(root, ['hash-object', '-w', 'new.txt'])
    const params = new URLSearchParams({
      newObjectId: newObject.stdout.trim(),
      oldObjectId: oldObject.stdout.trim(),
      path: 'large.txt',
    })
    await mkdir(path.join(root, '.platform-test'), { recursive: true })
    await writeFile(
      path.join(root, '.platform-test', 'settings.json'),
      JSON.stringify({ 'git.maxDiffFileSizeMiB': 1 }),
    )
    const app = testApp(root)

    const response = await app.handle(
      new Request(`http://local/git/diff/blob?${params}`, {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    const [diff] = (await response.json()) as GitDiffTestPayload
    expect(diff.hunks).toEqual([])
    expect(diff.omitted).toBe('size')
    expect(diff.oldObjectId).toBe(oldObject.stdout.trim())
    expect(diff.newObjectId).toBe(newObject.stdout.trim())
    expect(diff.oldText).toBeUndefined()
    expect(diff.newText).toBeUndefined()
  })

  it('renders unstaged blob snapshots after the worktree changes again', async () => {
    const root = await fixtureRoot()
    await initGitRepository(root)
    await writeFile(path.join(root, 'tracked.txt'), 'before\n')
    await runGit(root, ['add', 'tracked.txt'])
    await runGit(root, ['commit', '-m', 'initial'])
    await writeFile(path.join(root, 'tracked.txt'), 'after\n')
    const app = testApp(root)

    const live = await app.handle(
      new Request('http://local/git/diff?path=tracked.txt', {
        headers: trustedOriginHeaders(),
      }),
    )
    expect(live.status).toBe(200)
    const [snapshot] = (await live.json()) as GitDiffTestPayload
    await writeFile(path.join(root, 'tracked.txt'), 'later\n')

    const stale = await app.handle(
      new Request(`http://local/git/diff/blob?${blobDiffParams(snapshot)}`, {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(stale.status).toBe(200)
    expect(await stale.json()).toMatchObject([
      {
        path: 'tracked.txt',
        hunks: [
          {
            changes: [
              { oldLine: 1, text: 'before', type: 'deleted' },
              { newLine: 1, text: 'after', type: 'added' },
            ],
          },
        ],
      },
    ])
  })

  it('renders untracked blob snapshots after the file is deleted', async () => {
    const root = await fixtureRoot()
    await initGitRepository(root)
    await writeFile(path.join(root, 'new.txt'), 'new\n')
    const app = testApp(root)

    const live = await app.handle(
      new Request('http://local/git/diff?path=new.txt', {
        headers: trustedOriginHeaders(),
      }),
    )
    expect(live.status).toBe(200)
    const [snapshot] = (await live.json()) as GitDiffTestPayload
    await rm(path.join(root, 'new.txt'))

    const stale = await app.handle(
      new Request(`http://local/git/diff/blob?${blobDiffParams(snapshot)}`, {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(stale.status).toBe(200)
    expect(await stale.json()).toMatchObject([
      {
        oldFileMissing: true,
        path: 'new.txt',
        hunks: [
          {
            changes: [{ newLine: 1, text: 'new', type: 'added' }],
          },
        ],
      },
    ])
  })

  it('sends the whole file for a rename with no content change', async () => {
    const root = await fixtureRoot()
    await initGitRepository(root)
    await writeFile(path.join(root, 'old.txt'), 'one\ntwo\nthree\n')
    await runGit(root, ['add', 'old.txt'])
    await runGit(root, ['commit', '-m', 'initial'])
    await runGit(root, ['mv', 'old.txt', 'new.txt'])
    const app = testApp(root)

    const live = await app.handle(
      new Request('http://local/git/diff?path=new.txt&staged=true', {
        headers: trustedOriginHeaders(),
      }),
    )
    const [snapshot] = (await live.json()) as GitDiffTestPayload

    const blob = await app.handle(
      new Request(`http://local/git/diff/blob?${blobDiffParams(snapshot)}`, {
        headers: trustedOriginHeaders(),
      }),
    )

    // Identical blobs make an empty patch, so there is no entry to parse out of it. The viewer
    // still opened a file, and text on both sides is what lets it draw one instead of a sentence.
    expect(blob.status).toBe(200)
    expect(await blob.json()).toMatchObject([
      {
        hunks: [],
        newText: 'one\ntwo\nthree\n',
        oldPath: 'old.txt',
        oldText: 'one\ntwo\nthree\n',
        path: 'new.txt',
      },
    ])
  })

  it('renders deletion and rename blob snapshots with stable paths', async () => {
    const root = await fixtureRoot()
    await initGitRepository(root)
    await writeFile(path.join(root, 'old.txt'), 'one\ntwo\nthree\nfour\n')
    await writeFile(path.join(root, 'deleted.txt'), 'gone\n')
    await runGit(root, ['add', 'old.txt'])
    await runGit(root, ['add', 'deleted.txt'])
    await runGit(root, ['commit', '-m', 'initial'])
    await runGit(root, ['mv', 'old.txt', 'new.txt'])
    await writeFile(path.join(root, 'new.txt'), 'one\nTWO\nthree\nfour\n')
    await runGit(root, ['add', 'new.txt'])
    await rm(path.join(root, 'deleted.txt'))
    const app = testApp(root)

    const rename = await app.handle(
      new Request('http://local/git/diff?path=new.txt&staged=true', {
        headers: trustedOriginHeaders(),
      }),
    )
    const deletion = await app.handle(
      new Request('http://local/git/diff?path=deleted.txt', {
        headers: trustedOriginHeaders(),
      }),
    )
    const [renameSnapshot] = (await rename.json()) as GitDiffTestPayload
    const [deletionSnapshot] = (await deletion.json()) as GitDiffTestPayload

    const staleRename = await app.handle(
      new Request(`http://local/git/diff/blob?${blobDiffParams(renameSnapshot)}`, {
        headers: trustedOriginHeaders(),
      }),
    )
    const staleDeletion = await app.handle(
      new Request(`http://local/git/diff/blob?${blobDiffParams(deletionSnapshot)}`, {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(staleRename.status).toBe(200)
    expect(await staleRename.json()).toMatchObject([{ oldPath: 'old.txt', path: 'new.txt' }])
    expect(staleDeletion.status).toBe(200)
    expect(await staleDeletion.json()).toMatchObject([
      { newFileMissing: true, path: 'deleted.txt' },
    ])
  })

  it('keeps the workspace-relative path when the repository is nested', async () => {
    const root = await fixtureRoot()
    const repoDir = path.join(root, 'repo')
    await mkdir(repoDir)
    await initGitRepository(repoDir)
    await writeFile(path.join(repoDir, 'a.ts'), 'before\n')
    await runGit(repoDir, ['add', 'a.ts'])
    await runGit(repoDir, ['commit', '-m', 'initial'])
    await writeFile(path.join(repoDir, 'a.ts'), 'after\n')
    const app = testApp(root)

    const live = await app.handle(
      new Request('http://local/git/diff?path=repo/a.ts', {
        headers: trustedOriginHeaders(),
      }),
    )
    expect(live.status).toBe(200)
    const [snapshot] = (await live.json()) as GitDiffTestPayload
    await writeFile(path.join(repoDir, 'a.ts'), 'later\n')

    const stale = await app.handle(
      new Request(`http://local/git/diff/blob?${blobDiffParams(snapshot)}`, {
        headers: trustedOriginHeaders(),
      }),
    )

    expect(stale.status).toBe(200)
    const [diff] = (await stale.json()) as GitDiffTestPayload
    expect(diff.path).toBe('repo/a.ts')
    expect(diff.oldPath).toBeUndefined()
  })
})

describe('server assembly and lifecycle', () => {
  it('disposes started services once in reverse order on repeated and concurrent dispose calls', async () => {
    const root = await fixtureRoot()
    const disposed: string[] = []
    const server = createTestServer({
      auth: { allowedOrigins: [TRUSTED_ORIGIN] },
      lifecycle: { onDispose: (name) => disposed.push(name) },
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
    })

    expect(server.services.orchestration).toBeDefined()
    expect(server.services.machines).toBeDefined()
    expect(server.services.system).toBeDefined()
    expect(server.services.update).toBeDefined()
    expect(server.services.usageCollector).toBeDefined()
    expect(server.services.usageHistory).toBeDefined()
    expect(server.services.terminal).toBeDefined()

    const [first, second] = [server.dispose(), server.dispose()]
    expect(second).toBe(first)
    await Promise.all([first, second])
    await server.dispose()

    expect(disposed).toEqual([
      'deviceSweep',
      'sessionPush',
      'providerSubscriptions',
      'settingsListeners',
      'lspPool',
      'orchestrationSockets',
      'mcpSignIns',
      'autoPull',
      'orchestration',
      'terminal',
      'providerMaintenance',
      'providerTranscriptHistory',
      'providerResetCredits',
      'providerUsage',
      'providerService',
      'providerAdapterRegistry',
      'fs',
      'machines',
      'providerPrices',
      'settings',
    ])
  })

  it('disposes already-started owners in reverse order when startup fails before reactors start', async () => {
    const root = await fixtureRoot()
    const disposed: string[] = []
    let rollback: Promise<void> | null = null
    const failure = createInternalError('Injected startup failure')

    expect(() =>
      createTestServer({
        auth: { allowedOrigins: [TRUSTED_ORIGIN] },
        lifecycle: {
          beforeStart: () => {
            throw failure
          },
          onDispose: (name) => disposed.push(name),
          onRollback: (done) => {
            rollback = done
          },
        },
        settings: testSettingsOptions(root),
        watch: false,
        workspaceRoot: root,
      }),
    ).toThrow(failure)

    // Synchronous pre-await disposers run immediately before createApp throws.
    expect(disposed.slice(0, 3)).toEqual(['lspPool', 'orchestrationSockets', 'mcpSignIns'])
    expect(rollback).not.toBeNull()
    await rollback

    expect(disposed).toEqual([
      'lspPool',
      'orchestrationSockets',
      'mcpSignIns',
      'orchestration',
      'terminal',
      'providerMaintenance',
      'providerTranscriptHistory',
      'providerResetCredits',
      'providerUsage',
      'providerService',
      'providerAdapterRegistry',
      'fs',
      'machines',
      'providerPrices',
      'settings',
    ])
    expect(disposed).not.toContain('settingsListeners')
    expect(disposed).not.toContain('autoPull')
  })

  it('rolls back settings and stateless owners when FileSystemService fails early during startup', async () => {
    const root = await fixtureRoot()
    const disposed: string[] = []
    let rollback: Promise<void> | null = null

    expect(() =>
      createTestServer({
        auth: { allowedOrigins: [TRUSTED_ORIGIN] },
        lifecycle: {
          onDispose: (name) => disposed.push(name),
          onRollback: (done) => {
            rollback = done
          },
        },
        settings: testSettingsOptions(root),
        watch: false,
        workspaceRoot: path.join(root, 'missing-workspace'),
      }),
    ).toThrow()

    expect(rollback).not.toBeNull()
    await rollback
    expect(disposed).toEqual([
      'orchestrationSockets',
      'mcpSignIns',
      'machines',
      'providerPrices',
      'settings',
    ])
  })

  it('runs two simultaneous server handles with independent state homes and lifecycles', async () => {
    const [rootA, rootB, stateA, stateB] = await Promise.all([
      fixtureRoot(),
      fixtureRoot(),
      fixtureRoot(),
      fixtureRoot(),
    ])
    await writeFile(path.join(rootA, 'marker.txt'), 'from-a')
    await writeFile(path.join(rootB, 'marker.txt'), 'from-b')

    const serverA = createTestServer({
      auth: { allowedOrigins: [TRUSTED_ORIGIN] },
      settings: testSettingsOptions(stateA),
      system: { stateHome: stateA },
      watch: false,
      workspaceRoot: rootA,
    })
    const serverB = createTestServer({
      auth: { allowedOrigins: [TRUSTED_ORIGIN] },
      settings: testSettingsOptions(stateB),
      system: { stateHome: stateB },
      watch: false,
      workspaceRoot: rootB,
    })

    const [healthA, healthB] = await Promise.all([
      serverA.app.handle(new Request('http://local/health', { headers: trustedOriginHeaders() })),
      serverB.app.handle(new Request('http://local/health', { headers: trustedOriginHeaders() })),
    ])
    const descriptorA = v.parse(healthDescriptorSchema, await healthA.json())
    const descriptorB = v.parse(healthDescriptorSchema, await healthB.json())
    expect(descriptorA.environmentId).not.toBe(descriptorB.environmentId)
    expect(serverA.services.system.identity().stateHome).toBe(stateA)
    expect(serverB.services.system.identity().stateHome).toBe(stateB)

    const writeSettingA = await serverA.app.handle(
      new Request('http://local/settings/write', {
        method: 'POST',
        headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          mutationId: 'isolate-server-a',
          target: 'user',
          operations: [{ kind: 'set', key: 'editor.fontSize', value: 19 }],
        }),
      }),
    )
    expect(writeSettingA.status).toBe(200)
    expect(serverA.services.settings.snapshot().values['editor.fontSize']).toBe(19)
    expect(serverB.services.settings.snapshot().values['editor.fontSize']).not.toBe(19)

    await serverA.dispose()

    const readB = await serverB.app.handle(
      new Request('http://local/fs/read?path=marker.txt', { headers: trustedOriginHeaders() }),
    )
    expect(readB.status).toBe(200)
    expect(await readTextResponse(readB)).toMatchObject({ content: 'from-b' })
    await serverB.dispose()
  })

  it('detaches terminals on dispose without killing retained terminal processes', async () => {
    const root = await fixtureRoot()
    const pty = createFakePtyFactory()
    const server = createTestServer({
      auth: { allowedOrigins: [TRUSTED_ORIGIN] },
      settings: testSettingsOptions(root),
      terminal: { ptyFactory: pty.factory },
      watch: false,
      workspaceRoot: root,
    })
    const registered = await server.services.orchestration.dispatchClientCommand({
      type: 'project.create',
      commandId: 'retained-terminal-project',
      title: 'Retained terminal',
      workspaceRoot: root,
    })
    const worktreeId = registered.result?.worktreeId
    if (!worktreeId) throw createInternalError('Missing worktreeId from project registration')

    const socket = createInProcessTerminalSocket(
      server.app,
      { worktreeId, terminalId: 'main', cols: 80, rows: 24 },
      TRUSTED_ORIGIN,
    )
    await socket.open()
    expect(pty.ptys).toHaveLength(1)
    expect(pty.ptys[0]?.killed).toBe(false)

    await server.dispose()

    expect(socket.closes).toHaveLength(1)
    expect(pty.ptys[0]?.killed).toBe(false)
  })

  it('rolls back and refuses HTTP requests when async orchestration bootstrap rejects', async () => {
    const root = await fixtureRoot()
    const database = createTestDatabase()
    const disposed: string[] = []
    let rollback: Promise<void> | null = null

    const server = createTestServer({
      auth: { allowedOrigins: [TRUSTED_ORIGIN] },
      lifecycle: {
        onDispose: (name) => disposed.push(name),
        onRollback: (done) => {
          rollback = done
        },
      },
      metadataDatabase: database,
      orchestration: { database: database.db },
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
    })

    // Drop projection_state before bootstrapOrchestration's microtask executes.
    database.db.$client.run('DROP TABLE projection_state')

    await expect(server.ready).rejects.toThrow()
    expect(rollback).not.toBeNull()
    await rollback

    expect(disposed).toContain('orchestration')
    expect(disposed).toContain('settings')
    expect(disposed.indexOf('orchestration')).toBeLessThan(disposed.indexOf('settings'))

    const health = await server.app.handle(
      new Request('http://local/health', { headers: trustedOriginHeaders() }),
    )
    expect(health.status).toBe(503)
    expect(await errorCode(health)).toBe('server.STARTUP_FAILED')

    // Calling dispose() again after async rollback is idempotent and resolves cleanly.
    await expect(server.dispose()).resolves.toBeUndefined()
  })

  it('rolls back server and listener when startServer fails during listener startup', async () => {
    const root = await fixtureRoot()
    const disposed: string[] = []
    const listenerFailure = createInternalError('Injected listener failure')
    let listenerStopped = false

    const server = createTestServer({
      auth: { allowedOrigins: [TRUSTED_ORIGIN] },
      lifecycle: { onDispose: (name) => disposed.push(name) },
      settings: testSettingsOptions(root),
      watch: false,
      workspaceRoot: root,
    })

    await expect(
      startServer(
        server,
        () => {
          throw listenerFailure
        },
        () => {
          listenerStopped = true
        },
      ),
    ).rejects.toBe(listenerFailure)

    expect(listenerStopped).toBe(true)
    expect(disposed).toContain('orchestration')
    expect(disposed).toContain('settings')

    const health = await server.app.handle(
      new Request('http://local/health', { headers: trustedOriginHeaders() }),
    )
    expect(health.status).toBe(503)
    expect(await errorCode(health)).toBe('server.DISPOSED')
  })

  it('closes owned SQLite descriptors on synchronous rollback for missing settings', async () => {
    const root = await fixtureRoot()
    const dbPath = path.join(root, 'owned-platform.sqlite')
    const disposed: string[] = []
    let rollback: Promise<void> | null = null

    expect(() =>
      createApp({
        auth: { allowedOrigins: [TRUSTED_ORIGIN] },
        lifecycle: {
          onDispose: (name) => disposed.push(name),
          onRollback: (done) => {
            rollback = done
          },
        },
        metadataDatabasePath: dbPath,
        watch: false,
        workspaceRoot: root,
      }),
    ).toThrow()

    expect(rollback).not.toBeNull()
    await rollback
    expect(disposed).toEqual(['database'])
    expect(await openSqliteDescriptorsFor(dbPath)).toEqual([])
  })

  it('closes filesystem-owned SQLite descriptors on unsupported schema while keeping caller DB open', async () => {
    const root = await fixtureRoot()
    const callerDb = createTestDatabase()
    const fsDbPath = path.join(root, 'unsupported-fs.sqlite')
    const seed = new Database(fsDbPath, { create: true })
    seed.exec('PRAGMA journal_mode = WAL; PRAGMA user_version = 999;')
    seed.close()

    const disposed: string[] = []
    let rollback: Promise<void> | null = null

    expect(() =>
      createApp({
        auth: { allowedOrigins: [TRUSTED_ORIGIN] },
        lifecycle: {
          onDispose: (name) => disposed.push(name),
          onRollback: (done) => {
            rollback = done
          },
        },
        metadataDatabasePath: fsDbPath,
        orchestration: { database: callerDb.db, pullRequestLookup: null },
        settings: testSettingsOptions(root),
        system: { stateHome: path.join(root, 'state') },
        watch: false,
        workspaceRoot: root,
      }),
    ).toThrow()

    expect(rollback).not.toBeNull()
    await rollback
    expect(disposed).not.toContain('database')
    expect(disposed).toContain('settings')
    expect(await openSqliteDescriptorsFor(fsDbPath)).toEqual([])
    expect(callerDb.db.$client.query('SELECT 1 AS ok').get()).toEqual({ ok: 1 })
  })

  it('does not subscribe to provider adapters before ports connect and cleans up partial adapter start failures', async () => {
    const root = await fixtureRoot()
    let firstSubscribeCalls = 0
    let firstUnsubscribeCalls = 0
    const adapterFailure = createInternalError('Injected adapter subscription failure')

    const codexId = v.parse(providerInstanceIdSchema, 'codex')
    const claudeId = v.parse(providerInstanceIdSchema, 'claude')
    const beforeStartAdapter = new MockProviderAdapter({ providerInstanceId: codexId })
    const origSubscribe = beforeStartAdapter.subscribeEvents.bind(beforeStartAdapter)
    beforeStartAdapter.subscribeEvents = (listener) => {
      firstSubscribeCalls += 1
      return origSubscribe(listener)
    }

    let beforeStartRollback: Promise<void> | null = null
    expect(() =>
      createTestServer({
        auth: { allowedOrigins: [TRUSTED_ORIGIN] },
        lifecycle: {
          beforeStart: () => {
            throw createInternalError('Stop before start phase')
          },
          onRollback: (done) => {
            beforeStartRollback = done
          },
        },
        orchestration: {
          providerAdapterRegistry: new ProviderAdapterRegistry({
            adapters: [beforeStartAdapter],
            services: { cwd: root },
          }),
        },
        settings: testSettingsOptions(root, { watch: true }),
        watch: false,
        workspaceRoot: root,
      }),
    ).toThrow('Stop before start phase')

    expect(firstSubscribeCalls).toBe(0)
    await beforeStartRollback

    const goodAdapter = new MockProviderAdapter({ providerInstanceId: codexId })
    goodAdapter.subscribeEvents = () => {
      firstSubscribeCalls += 1
      return () => {
        firstUnsubscribeCalls += 1
      }
    }
    const failingAdapter = new MockProviderAdapter({ providerInstanceId: claudeId })
    failingAdapter.subscribeEvents = () => {
      throw adapterFailure
    }

    const activeTimers = new Set<ReturnType<typeof setInterval>>()
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      ...args: Parameters<typeof setInterval>
    ) => {
      const handle = realSetInterval(...args)
      activeTimers.add(handle)
      return handle
    }) as typeof setInterval)
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(((
      handle: Parameters<typeof clearInterval>[0],
    ) => {
      activeTimers.delete(handle as ReturnType<typeof setInterval>)
      return realClearInterval(handle)
    }) as typeof clearInterval)

    const disposed: string[] = []
    let startRollback: Promise<void> | null = null
    try {
      expect(() =>
        createTestServer({
          auth: { allowedOrigins: [TRUSTED_ORIGIN] },
          lifecycle: {
            onDispose: (name) => disposed.push(name),
            onRollback: (done) => {
              startRollback = done
            },
          },
          orchestration: {
            providerAdapterRegistry: new ProviderAdapterRegistry({
              adapters: [goodAdapter, failingAdapter],
              services: { cwd: root },
            }),
          },
          settings: testSettingsOptions(root, { watch: true }),
          watch: false,
          workspaceRoot: root,
        }),
      ).toThrow(adapterFailure)

      expect(startRollback).not.toBeNull()
      await startRollback
    } finally {
      setIntervalSpy.mockRestore()
      clearIntervalSpy.mockRestore()
    }

    expect(firstSubscribeCalls).toBe(1)
    expect(firstUnsubscribeCalls).toBe(1)
    expect(activeTimers.size).toBe(0)
    expect(disposed).toContain('providerService')
    expect(disposed).toContain('settings')
  })
})

async function openSqliteDescriptorsFor(dbPath: string): Promise<string[]> {
  if (process.platform !== 'linux') return []
  const names = await readdir('/proc/self/fd').catch(() => [])
  const targets = await Promise.all(
    names.map((name) => readlink(`/proc/self/fd/${name}`).catch(() => '')),
  )
  return targets.filter(
    (target) => target === dbPath || target === `${dbPath}-wal` || target === `${dbPath}-shm`,
  )
}

type GitStatusTestPayload = {
  repository: { branch: string | null; path: string } | null
  files: Array<Record<string, unknown>>
}

type GitDiffTestPayload = Array<{
  omitted?: 'size'
  hunks: Array<Record<string, unknown>>
  newObjectId?: string
  newText?: string
  oldObjectId?: string
  oldText?: string
  oldPath?: string
  path: string
}>

function blobDiffParams(diff: GitDiffTestPayload[number]) {
  const params = new URLSearchParams({ path: diff.path })
  if (diff.oldPath) params.set('oldPath', diff.oldPath)
  if (diff.oldObjectId) params.set('oldObjectId', diff.oldObjectId)
  if (diff.newObjectId) params.set('newObjectId', diff.newObjectId)

  return params
}

function testApp(
  root: string,
  options: {
    homeDirectory?: string
    maxTextFileBytes?: number
    allowedOrigins?: readonly string[]
    treeConcurrency?: number
    watch?: boolean
    batchEditDriver?: BatchEditDriver
  } = {},
) {
  const app = createTestApp({
    auth: {
      allowedOrigins: options.allowedOrigins ?? [TRUSTED_ORIGIN],
    },
    homeDirectory: options.homeDirectory,
    maxTextFileBytes: options.maxTextFileBytes,
    settings: testSettingsOptions(root),
    treeConcurrency: options.treeConcurrency,
    watch: options.watch,
    batchEditDriver: options.batchEditDriver,
    workspaceRoot: root,
  })
  return app
}

function postBatchEdit(app: ReturnType<typeof createTestApp>, body: object) {
  return app.handle(
    new Request('http://local/fs/batch-edit', {
      body: JSON.stringify(body),
      headers: trustedOriginHeaders({ 'content-type': 'application/json' }),
      method: 'POST',
    }),
  )
}

function batchWriteOperation(
  index: number,
  relativePath: string,
  before: string,
  after: string,
  mtimeMs: number,
) {
  return {
    expected: { kind: 'snapshot', mtimeMs, version: textFileVersion(before) },
    index,
    kind: 'write',
    path: relativePath,
    text: after,
  }
}

function failingCommitDriver(failingTargetPath: string): BatchEditDriver {
  return {
    ...defaultBatchEditDriver,
    async rename(from, to) {
      if (path.basename(String(to)) === path.basename(failingTargetPath)) {
        throw new FsError('OPERATION_FAILED')
      }
      return defaultBatchEditDriver.rename(from, to)
    },
  }
}

async function fixtureRoot() {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-'))
  roots.push(root)
  return root
}

async function initGitRepository(root: string) {
  await runGit(root, ['init'])
}

function trustedOriginHeaders(headers: HeadersInit = {}) {
  return {
    ...headers,
    origin: TRUSTED_ORIGIN,
  }
}

async function errorCode(response: Response) {
  const payload = (await response.json()) as { error: { code: string } }
  return payload.error.code
}

function createSseReader(response: Response) {
  if (!response.body) throw new Error('missing event stream body')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffered = ''

  return {
    close: () => reader.cancel(),
    next: async () => {
      while (true) {
        const event = shiftSseEvent()
        if (event) return event

        const chunk = await reader.read()
        if (chunk.done) throw new Error('event stream ended')
        buffered += decodeSseChunk(decoder, chunk.value)
      }
    },
  }

  function shiftSseEvent() {
    const separator = buffered.indexOf('\n\n')
    if (separator < 0) return null

    const raw = buffered.slice(0, separator)
    buffered = buffered.slice(separator + 2)
    return parseSsePayload(raw)
  }
}

function decodeSseChunk(decoder: TextDecoder, value: unknown) {
  if (typeof value === 'string') return value

  return decoder.decode(value as BufferSource, { stream: true })
}

function parseSsePayload(raw: string) {
  const data = raw
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')

  return JSON.parse(data) as Record<string, unknown>
}

// Guards against a watcher that never delivers, not against a slow one — a cold
// CI runner takes well past 2.5s to hand over the first event.
const FS_EVENT_TIMEOUT_MS = 15_000

async function nextMatchingEvent(
  events: ReturnType<typeof createSseReader>,
  matches: (event: Record<string, unknown>) => boolean,
) {
  const deadline = Date.now() + FS_EVENT_TIMEOUT_MS

  while (Date.now() < deadline) {
    const event = await Promise.race([
      events.next(),
      delay(Math.max(1, deadline - Date.now())).then(() => null),
    ])
    if (!event) break
    if (matches(event)) return event
  }

  throw new Error('timed out waiting for matching filesystem event')
}

// Lets the watcher flush the writes made so far, so the next write starts a new
// coalescing batch instead of being merged into the previous one.
function settleWatcher() {
  return delay(250)
}

async function waitForNativeWatcher(events: ReturnType<typeof createSseReader>) {
  expect(await events.next()).toMatchObject({ type: 'ready' })
  // FSEvents can merge a mutation into the batch that attached the watcher.
  await delay(50)
}

async function nextEvent(events: ReturnType<typeof createSseReader>) {
  const event = await Promise.race([events.next(), delay(FS_EVENT_TIMEOUT_MS).then(() => null)])
  if (!event) throw new Error('timed out waiting for filesystem event')

  return event
}

function eventEntrySize(event: Record<string, unknown>) {
  const entry = event.entry
  if (typeof entry !== 'object' || entry === null) return undefined
  return (entry as { size?: unknown }).size
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
