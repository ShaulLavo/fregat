import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync } from 'oxc-parser'

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))

const CLIENT_WORKSPACES = [
  { name: '@workspace/contracts', directory: 'packages/contracts', allowServerDevDep: false },
  { name: '@workspace/client-core', directory: 'packages/client-core', allowServerDevDep: true },
  { name: 'web', directory: 'apps/web', allowServerDevDep: true },
  { name: 'tui', directory: 'apps/tui', allowServerDevDep: true },
] as const

const TURBO_PRODUCTION_TASKS = [
  '@workspace/client-core#build',
  '@workspace/client-core#typecheck',
  'web#build',
  'web#typecheck',
  'tui#build',
  'tui#typecheck',
] as const

const FORBIDDEN_TURBO_EDGES = new Set(['^build', '^typecheck', 'server#build', 'server#typecheck'])
const PRODUCTION_DEPENDENCY_SECTIONS = [
  'dependencies',
  'peerDependencies',
  'optionalDependencies',
] as const
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const TEST_FILE_PATTERN = /\.(?:test|test-d|browser|probe)\.[^.]+$/u

type PackageManifest = {
  readonly exports?: Record<string, unknown>
  readonly dependencies?: Record<string, string>
  readonly devDependencies?: Record<string, string>
  readonly peerDependencies?: Record<string, string>
  readonly optionalDependencies?: Record<string, string>
}

type TurboConfig = {
  readonly tasks?: Record<string, { readonly dependsOn?: readonly string[] }>
}

export function findTransportBoundaryViolations(root: string): string[] {
  return checkManifests(root)
    .concat(checkServerContractSurface(root))
    .concat(checkTurboGraph(root))
    .concat(checkProductionImports(root))
}

function checkManifests(root: string): string[] {
  const findings: string[] = []
  for (const workspace of CLIENT_WORKSPACES) {
    const manifestPath = path.join(root, workspace.directory, 'package.json')
    const manifest = readJson<PackageManifest>(manifestPath)
    for (const section of PRODUCTION_DEPENDENCY_SECTIONS) {
      if (manifest[section]?.server === undefined) continue
      findings.push(
        `${workspace.directory}/package.json: production "${section}" must not depend on "server"`,
      )
    }
    if (!workspace.allowServerDevDep && manifest.devDependencies?.server !== undefined) {
      findings.push(
        `${workspace.directory}/package.json: "devDependencies" must not depend on "server"`,
      )
    }
  }
  return findings
}

function checkServerContractSurface(root: string): string[] {
  const findings: string[] = []
  const retiredContract = path.join(root, 'apps/server/src/client-contract.ts')
  if (existsSync(retiredContract)) {
    findings.push(
      'apps/server/src/client-contract.ts must stay deleted; use @workspace/contracts/transport',
    )
  }
  const serverManifest = readJson<PackageManifest>(path.join(root, 'apps/server/package.json'))
  const exportsMap = serverManifest.exports ?? {}
  if ('.' in exportsMap) {
    findings.push('apps/server/package.json: root "." export must not expose server internals')
  }
  if ('./client-contract' in exportsMap) {
    findings.push('apps/server/package.json: "./client-contract" export must stay removed')
  }
  return findings
}

function checkTurboGraph(root: string): string[] {
  const findings: string[] = []
  const turbo = readJson<TurboConfig>(path.join(root, 'turbo.json'))
  const tasks = turbo.tasks ?? {}
  for (const taskName of TURBO_PRODUCTION_TASKS) {
    const dependsOn = tasks[taskName]?.dependsOn
    if (!Array.isArray(dependsOn)) {
      findings.push(`turbo.json: "${taskName}" must declare explicit dependsOn without server`)
      continue
    }
    for (const edge of dependsOn) {
      if (!FORBIDDEN_TURBO_EDGES.has(edge)) continue
      findings.push(`turbo.json: "${taskName}" must not depend on "${edge}"`)
    }
  }
  return findings
}

function checkProductionImports(root: string): string[] {
  const findings: string[] = []
  for (const workspace of CLIENT_WORKSPACES) {
    const srcRoot = path.join(root, workspace.directory, 'src')
    if (!existsSync(srcRoot)) continue
    for (const file of collectProductionSourceFiles(srcRoot)) {
      findings.push(...scanFileForServerImports(root, file))
    }
  }
  return findings
}

function collectProductionSourceFiles(directory: string): string[] {
  const files: string[] = []
  const stack = [directory]
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) continue
    collectDirectoryEntries(current, stack, files)
  }
  return files
}

function collectDirectoryEntries(directory: string, stack: string[], files: string[]) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'tests' || entry.name === '__tests__') continue
      stack.push(fullPath)
      continue
    }
    if (!entry.isFile()) continue
    if (!SOURCE_EXTENSIONS.has(path.extname(entry.name))) continue
    if (TEST_FILE_PATTERN.test(entry.name)) continue
    files.push(fullPath)
  }
}

export function scanSourceForServerImports(source: string, relativeFilePath: string): string[] {
  const parsed = parseSync(relativeFilePath, source)
  if (parsed.errors.length > 0) {
    return [`${relativeFilePath}: failed to parse (${parsed.errors[0]?.message ?? 'syntax error'})`]
  }
  const specifiers = extractModuleSpecifiers(source, parsed.module)
  const findings: string[] = []
  for (const { specifier, offset } of specifiers) {
    if (!referencesServerWorkspace(relativeFilePath, specifier)) continue
    const line = lineNumberAt(source, offset)
    findings.push(`${relativeFilePath}:${line}: production code must not import "${specifier}"`)
  }
  return findings
}

function scanFileForServerImports(root: string, absolutePath: string): string[] {
  const relative = path.relative(root, absolutePath).replaceAll(path.sep, '/')
  const source = readFileSync(absolutePath, 'utf8')
  return scanSourceForServerImports(source, relative)
}

function extractModuleSpecifiers(
  source: string,
  moduleInfo: ReturnType<typeof parseSync>['module'],
): { readonly specifier: string; readonly offset: number }[] {
  const specifiers: { readonly specifier: string; readonly offset: number }[] = []
  for (const entry of moduleInfo.staticImports) {
    specifiers.push({ specifier: entry.moduleRequest.value, offset: entry.moduleRequest.start })
  }
  for (const entry of moduleInfo.staticExports) {
    appendExportSpecifiers(entry.entries, specifiers)
  }
  for (const entry of moduleInfo.dynamicImports) {
    const literal = decodeStringLiteral(
      source.slice(entry.moduleRequest.start, entry.moduleRequest.end),
    )
    if (literal !== null) {
      specifiers.push({ specifier: literal, offset: entry.moduleRequest.start })
    }
  }
  return specifiers
}

function appendExportSpecifiers(
  entries: ReturnType<typeof parseSync>['module']['staticExports'][number]['entries'],
  out: { readonly specifier: string; readonly offset: number }[],
) {
  for (const item of entries) {
    if (!item.moduleRequest) continue
    out.push({ specifier: item.moduleRequest.value, offset: item.moduleRequest.start })
  }
}

function decodeStringLiteral(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.length < 2) return null
  const quote = trimmed[0]
  if (quote !== '"' && quote !== "'" && quote !== '`') return null
  if (trimmed.at(-1) !== quote) return null
  if (quote === '`' && trimmed.includes('${')) return null
  return trimmed.slice(1, -1)
}

function referencesServerWorkspace(relativeFilePath: string, specifier: string): boolean {
  if (specifier === 'server' || specifier.startsWith('server/')) return true
  if (!specifier.startsWith('.')) return false
  const resolved = path.posix.normalize(
    path.posix.join(path.posix.dirname(relativeFilePath), specifier),
  )
  return resolved === 'apps/server' || resolved.startsWith('apps/server/')
}

function lineNumberAt(source: string, offset: number): number {
  let line = 1
  for (let index = 0; index < offset && index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1
  }
  return line
}

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T
}

if (import.meta.main) {
  const findings = findTransportBoundaryViolations(REPO_ROOT)
  if (findings.length > 0) {
    for (const finding of findings) console.error(finding)
    process.exitCode = 1
  } else {
    console.log(
      `Transport boundary clean across ${CLIENT_WORKSPACES.length} client/contract workspaces.`,
    )
  }
}
