import * as v from 'valibot'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import {
  missingReleaseFiles,
  PAIR_COMMAND,
  PTY_HOST,
  reachablePackages,
  REMOTE_SUPPORT,
  WATCH_WORKER,
  IMAGE_WORKER,
  THIRD_PARTY_NOTICES,
  RUNTIME_PACKAGES,
  runtimeManifest,
  writeRuntimeManifest,
} from '../release-files'

const serverPackage = path.resolve(import.meta.dirname, '../../..')
const repositoryRoot = path.resolve(serverPackage, '../..')

async function buildScript() {
  const manifest = JSON.parse(await readFile(path.join(serverPackage, 'package.json'), 'utf8'))
  return manifest.scripts.build as string
}

function fixtureLock(packages: Record<string, string>) {
  const entries = Object.entries(packages).map(
    ([key, spec]) => `    ${JSON.stringify(key)}: [${JSON.stringify(spec)}, "", {}, "sha512-x"],`,
  )
  return `{\n  "lockfileVersion": 1,\n  "packages": {\n${entries.join('\n')}\n  },\n}\n`
}

test('the runtime packages cover every --external of the server build', async () => {
  const externals = [...(await buildScript()).matchAll(/--external (\S+)/g)].map(
    (match) => match[1],
  )
  expect(externals.length).toBeGreaterThan(0)
  for (const external of externals) expect(RUNTIME_PACKAGES).toContain(external)
})

test('the runtime packages cover every package the server resolves beside its bundle', async () => {
  const glob = new Bun.Glob('src/**/*.ts')
  const resolved = new Set<string>()
  for await (const file of glob.scan({ cwd: serverPackage })) {
    if (file.includes('/tests/')) continue
    const source = await readFile(path.join(serverPackage, file), 'utf8')
    for (const match of source.matchAll(/import\.meta\.resolve\('((?:@[^/']+\/)?[^/']+)/g))
      resolved.add(match[1]!)
    // `createRequire` calls are left for run time too: the bundler cannot follow them.
    if (!source.includes('createRequire(')) continue
    for (const match of source.matchAll(/\brequire\('((?:@[^/']+\/)?[^/.'][^/']*)/g))
      resolved.add(match[1]!)
  }
  expect(resolved.size).toBeGreaterThan(0)
  for (const name of resolved) expect(RUNTIME_PACKAGES).toContain(name)
})

test('the server build writes the remote support bundle from its entry', async () => {
  expect(await buildScript()).toContain(
    `bun build src/installation/remote-support.ts --target bun --outfile dist/${REMOTE_SUPPORT}`,
  )
})

test('the server build writes the terminal host bundle from its entry', async () => {
  expect(await buildScript()).toContain(
    `bun build src/terminal-host/main.ts --target bun --outfile dist/${PTY_HOST}`,
  )
})

test('the server build writes the watch worker beside the bundle', async () => {
  expect(await buildScript()).toContain(
    `bun build src/fs/watch-worker.ts --target bun --outfile dist/${WATCH_WORKER}`,
  )
})

test('the server build packages its isolated image decoder', async () => {
  expect(await buildScript()).toContain(
    `bun build src/themes/wallpapers/image-worker.ts --target bun --outfile dist/${IMAGE_WORKER}`,
  )
})

test('manifest versions come from bun.lock, with the server workspace resolution first', () => {
  const lock = fixtureLock({
    'web-push': 'web-push@3.6.7',
    '@anthropic-ai/claude-agent-sdk': '@anthropic-ai/claude-agent-sdk@1.2.3',
    typescript: 'typescript@7.0.0',
    'server/typescript': 'typescript@7.0.1',
    'site/typescript': 'typescript@5.0.0',
    'typescript-language-server': 'typescript-language-server@6.0.0',
    'subset-font': 'subset-font@2.4.0',
  })
  expect(JSON.parse(runtimeManifest(lock))).toEqual({
    name: 'platform-server-runtime',
    private: true,
    dependencies: {
      'web-push': '3.6.7',
      '@anthropic-ai/claude-agent-sdk': '1.2.3',
      typescript: '7.0.1',
      'typescript-language-server': '6.0.0',
      'subset-font': '2.4.0',
    },
  })
})

test('the real bun.lock pins every runtime package to an exact version', async () => {
  const manifest = JSON.parse(
    runtimeManifest(await readFile(path.join(repositoryRoot, 'bun.lock'), 'utf8')),
  )
  expect(Object.keys(manifest.dependencies)).toEqual([...RUNTIME_PACKAGES])
  for (const version of Object.values(manifest.dependencies))
    expect(version).toMatch(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/)
})

test('a runtime package missing from bun.lock fails the manifest', () => {
  const lock = fixtureLock({ sharp: 'sharp@0.2.0', typescript: 'typescript@7.0.0' })
  expect(() => runtimeManifest(lock)).toThrow(
    expect.objectContaining({
      code: 'installation.RUNTIME_PACKAGE_MISSING',
      message:
        'bun.lock resolves no version for the server runtime packages web-push, @anthropic-ai/claude-agent-sdk, typescript-language-server, subset-font.',
    }),
  )
})

test('a built server directory reports the release files it lacks', async () => {
  const server = await mkdtemp(path.join(tmpdir(), 'platform-release-files-'))
  try {
    expect(await missingReleaseFiles(server)).toEqual([
      'runtime/package.json',
      'runtime/bun.lock',
      REMOTE_SUPPORT,
      PAIR_COMMAND,
      PTY_HOST,
      WATCH_WORKER,
      IMAGE_WORKER,
      THIRD_PARTY_NOTICES,
    ])
    const lockfile = path.join(server, 'bun.lock')
    await writeFile(
      lockfile,
      fixtureLock(Object.fromEntries(RUNTIME_PACKAGES.map((name) => [name, `${name}@1.0.0`]))),
    )
    await writeRuntimeManifest(server, lockfile)
    await writeFile(path.join(server, REMOTE_SUPPORT), '')
    await writeFile(path.join(server, PAIR_COMMAND), '')
    expect(await missingReleaseFiles(server)).toEqual([
      PTY_HOST,
      WATCH_WORKER,
      IMAGE_WORKER,
      THIRD_PARTY_NOTICES,
    ])
    await writeFile(path.join(server, PTY_HOST), '')
    await writeFile(path.join(server, WATCH_WORKER), '')
    await writeFile(path.join(server, IMAGE_WORKER), '')
    await writeFile(path.join(server, THIRD_PARTY_NOTICES), 'fixture notices')
    expect(await missingReleaseFiles(server)).toEqual([])
  } finally {
    await rm(server, { force: true, recursive: true })
  }
})

test('the standalone runtime lock preserves transitive resolutions and integrity', async () => {
  const server = await mkdtemp(path.join(tmpdir(), 'platform-runtime-lock-'))
  try {
    const schema = v.object({
      packages: v.record(v.string(), v.unknown()),
      workspaces: v.record(v.string(), v.unknown()),
    })
    const original = v.parse(
      schema,
      Bun.JSONC.parse(await readFile(path.join(repositoryRoot, 'bun.lock'), 'utf8')),
    )
    await writeRuntimeManifest(server, path.join(repositoryRoot, 'bun.lock'))
    const runtime = v.parse(
      schema,
      Bun.JSONC.parse(await readFile(path.join(server, 'runtime/bun.lock'), 'utf8')),
    )
    expect(runtime.packages['subset-font']).toEqual(original.packages['subset-font'])
    expect(runtime.packages['subset-font']).toEqual([
      expect.any(String),
      expect.any(String),
      expect.any(Object),
      expect.stringMatching(/^sha512-/),
    ])
    expect(Object.keys(runtime.workspaces)).toEqual([''])
    expect(runtime.packages).not.toHaveProperty('react')
  } finally {
    await rm(server, { recursive: true, force: true })
  }
})

test('the runtime lock keeps only what the runtime packages reach, nested resolutions first', () => {
  const entry = (spec: string, dependencies: Record<string, string> = {}) => [
    spec,
    '',
    { dependencies },
    'sha512-x',
  ]
  const packages = {
    sharp: entry('sharp@1.0.0', { 'detect-libc': '^2', '@img/core': '^1' }),
    'detect-libc': entry('detect-libc@2.0.0'),
    '@img/core': entry('@img/core@1.0.0', { 'iconv-lite': '^0.7' }),
    'iconv-lite': entry('iconv-lite@0.6.3'),
    '@img/core/iconv-lite': entry('iconv-lite@0.7.3', { 'safer-buffer': '*' }),
    'safer-buffer': entry('safer-buffer@2.1.2'),
    react: entry('react@19.0.0'),
  }
  expect(Object.keys(reachablePackages(packages, ['sharp'])).toSorted()).toEqual([
    '@img/core',
    '@img/core/iconv-lite',
    'detect-libc',
    'safer-buffer',
    'sharp',
  ])
})
