import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript-api'

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))

const CLIENT_WORKSPACES = [
  {
    name: '@workspace/contracts',
    directory: 'packages/contracts',
    prodTsconfig: 'packages/contracts/tsconfig.json',
    allowServerDevDep: false,
  },
  {
    name: '@workspace/client-core',
    directory: 'packages/client-core',
    prodTsconfig: 'packages/client-core/tsconfig.json',
    allowServerDevDep: true,
  },
  {
    name: 'web',
    directory: 'apps/web',
    prodTsconfig: 'apps/web/tsconfig.app.json',
    allowServerDevDep: true,
  },
  {
    name: 'tui',
    directory: 'apps/tui',
    prodTsconfig: 'apps/tui/tsconfig.json',
    allowServerDevDep: true,
  },
] as const

const TURBO_PRODUCTION_TASKS = [
  '@workspace/client-core#build',
  '@workspace/client-core#typecheck',
  'web#build',
  'web#typecheck',
  'tui#build',
  'tui#typecheck',
] as const

const PRODUCTION_DEPENDENCY_SECTIONS = [
  'dependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

const ALL_DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const TEST_FILE_PATTERN = /\.(?:test|test-d|browser|probe)\.[^.]+$/u

type PackageManifest = {
  readonly name?: string
  readonly exports?: Record<string, unknown>
  readonly dependencies?: Record<string, string>
  readonly devDependencies?: Record<string, string>
  readonly peerDependencies?: Record<string, string>
  readonly optionalDependencies?: Record<string, string>
}

type WorkspaceRecord = {
  readonly name: string
  readonly directory: string
  readonly manifest: PackageManifest
}

type TurboConfig = {
  readonly tasks?: Record<string, { readonly dependsOn?: readonly string[] }>
}

export type TransportBoundaryOptions = {
  readonly tscBin?: string
}

export function findTransportBoundaryViolations(
  root: string,
  options: TransportBoundaryOptions = {},
): string[] {
  const workspaces = loadWorkspaceGraph(root)
  return checkManifests(root, workspaces)
    .concat(checkServerContractSurface(root))
    .concat(checkTurboGraph(root, workspaces))
    .concat(checkProductionImports(root))
    .concat(checkProductionTsconfigs(root, options.tscBin))
}

function loadWorkspaceGraph(root: string): ReadonlyMap<string, WorkspaceRecord> {
  const records = new Map<string, WorkspaceRecord>()
  for (const parent of ['packages', 'apps']) {
    collectWorkspacesInParent(root, parent, records)
  }
  return records
}

function collectWorkspacesInParent(
  root: string,
  parent: string,
  records: Map<string, WorkspaceRecord>,
) {
  const parentPath = path.join(root, parent)
  if (!existsSync(parentPath)) return
  for (const entry of readdirSync(parentPath, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const directory = `${parent}/${entry.name}`
    const manifestPath = path.join(root, directory, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest = readJson<PackageManifest>(manifestPath)
    if (!manifest.name) continue
    records.set(manifest.name, { name: manifest.name, directory, manifest })
  }
}

function checkManifests(root: string, workspaces: ReadonlyMap<string, WorkspaceRecord>): string[] {
  const findings: string[] = []
  for (const workspace of CLIENT_WORKSPACES) {
    const manifestPath = path.join(root, workspace.directory, 'package.json')
    const manifest = readJson<PackageManifest>(manifestPath)
    checkDirectManifestServerDeps(workspace, manifest, findings)
    checkTransitiveManifestServerDeps(workspace.name, workspace.directory, workspaces, findings)
  }
  return findings
}

function checkDirectManifestServerDeps(
  workspace: (typeof CLIENT_WORKSPACES)[number],
  manifest: PackageManifest,
  findings: string[],
) {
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

function checkTransitiveManifestServerDeps(
  startName: string,
  startDirectory: string,
  workspaces: ReadonlyMap<string, WorkspaceRecord>,
  findings: string[],
) {
  const visited = new Set<string>([startName])
  const queue: { readonly pkg: string; readonly chain: readonly string[] }[] = [
    { pkg: startName, chain: [startName] },
  ]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current) continue
    const record = workspaces.get(current.pkg)
    if (!record) continue
    visitProductionDependencies(
      record.manifest,
      current.chain,
      startDirectory,
      workspaces,
      visited,
      queue,
      findings,
    )
  }
}

function visitProductionDependencies(
  manifest: PackageManifest,
  chain: readonly string[],
  startDirectory: string,
  workspaces: ReadonlyMap<string, WorkspaceRecord>,
  visited: Set<string>,
  queue: { readonly pkg: string; readonly chain: readonly string[] }[],
  findings: string[],
) {
  for (const depName of collectDependencyNames(manifest, PRODUCTION_DEPENDENCY_SECTIONS)) {
    const nextChain = chain.concat([depName])
    if (depName === 'server') {
      // Direct edges are already reported by checkDirectManifestServerDeps.
      if (chain.length > 1) {
        findings.push(
          `${startDirectory}/package.json: transitive production dependency reaches "server" via ${nextChain.join(' -> ')}`,
        )
      }
      continue
    }
    if (visited.has(depName) || !workspaces.has(depName)) continue
    visited.add(depName)
    queue.push({ pkg: depName, chain: nextChain })
  }
}

function collectDependencyNames(
  manifest: PackageManifest,
  sections: readonly (
    | 'dependencies'
    | 'devDependencies'
    | 'peerDependencies'
    | 'optionalDependencies'
  )[],
): string[] {
  const names = new Set<string>()
  for (const section of sections) {
    const deps = manifest[section]
    if (!deps) continue
    for (const name of Object.keys(deps)) names.add(name)
  }
  return Array.from(names)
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

function checkTurboGraph(root: string, workspaces: ReadonlyMap<string, WorkspaceRecord>): string[] {
  const findings: string[] = []
  const tasks = loadMergedTurboTasks(root, workspaces)
  for (const taskName of TURBO_PRODUCTION_TASKS) {
    const dependsOn = tasks[taskName]?.dependsOn
    if (!Array.isArray(dependsOn)) {
      findings.push(`turbo.json: "${taskName}" must declare explicit dependsOn without server`)
      continue
    }
    walkTurboTaskDependencies(taskName, tasks, workspaces, findings)
  }
  return findings
}

function loadMergedTurboTasks(
  root: string,
  workspaces: ReadonlyMap<string, WorkspaceRecord>,
): Record<string, { readonly dependsOn?: readonly string[] }> {
  const rootTurbo = readJson<TurboConfig>(path.join(root, 'turbo.json'))
  const rootTasks = rootTurbo.tasks ?? {}
  const merged: Record<string, { readonly dependsOn?: readonly string[] }> = {
    ...rootTasks,
  }
  for (const workspace of workspaces.values()) {
    mergeWorkspaceTurboConfig(root, workspace, rootTasks, merged)
  }
  return merged
}

function mergeWorkspaceTurboConfig(
  root: string,
  workspace: WorkspaceRecord,
  rootTasks: Readonly<Record<string, { readonly dependsOn?: readonly string[] }>>,
  merged: Record<string, { readonly dependsOn?: readonly string[] }>,
) {
  const configPath = path.join(root, workspace.directory, 'turbo.json')
  if (!existsSync(configPath)) return
  const localTurbo = readJson<TurboConfig>(configPath)
  for (const [taskKey, taskConfig] of Object.entries(localTurbo.tasks ?? {})) {
    if (!Array.isArray(taskConfig.dependsOn)) continue
    const qualifiedKey = taskKey.includes('#') ? taskKey : `${workspace.name}#${taskKey}`
    const inherited = rootTasks[qualifiedKey]?.dependsOn ?? rootTasks[taskKey]?.dependsOn ?? []
    const expanded = taskConfig.dependsOn.flatMap((entry) =>
      entry === '$TURBO_EXTENDS$' ? inherited : [entry],
    )
    merged[qualifiedKey] = { dependsOn: expanded }
  }
}

type TurboWalkState = {
  readonly rootTask: string
  readonly workspaces: ReadonlyMap<string, WorkspaceRecord>
  readonly visited: Set<string>
  readonly queue: { readonly task: string; readonly chain: readonly string[] }[]
  readonly findings: string[]
}

function walkTurboTaskDependencies(
  rootTask: string,
  tasks: Record<string, { readonly dependsOn?: readonly string[] }>,
  workspaces: ReadonlyMap<string, WorkspaceRecord>,
  findings: string[],
) {
  const state: TurboWalkState = {
    rootTask,
    workspaces,
    visited: new Set<string>([rootTask]),
    queue: [{ task: rootTask, chain: [rootTask] }],
    findings,
  }
  while (state.queue.length > 0) {
    const current = state.queue.shift()
    if (!current) continue
    const parsed = parseTurboTask(current.task)
    if (!parsed) continue
    for (const edge of turboTaskEdges(current.task, parsed.script, tasks)) {
      expandTurboEdge(state, parsed.pkg, edge, current.chain)
    }
  }
}

function turboTaskEdges(
  taskName: string,
  script: string,
  tasks: Record<string, { readonly dependsOn?: readonly string[] }>,
): readonly string[] {
  const explicit = tasks[taskName]?.dependsOn
  if (Array.isArray(explicit)) return explicit
  const generic = tasks[script]?.dependsOn
  return Array.isArray(generic) ? generic : []
}

function expandTurboEdge(
  state: TurboWalkState,
  currentPkg: string,
  edge: string,
  chain: readonly string[],
) {
  if (edge.startsWith('^')) {
    expandCaretTurboEdge(state, currentPkg, edge, chain)
    return
  }
  const targetTask = edge.includes('#') ? edge : `${currentPkg}#${edge}`
  const nextChain = chain.concat([targetTask])
  if (targetTask.startsWith('server#')) {
    state.findings.push(
      `turbo.json: "${state.rootTask}" must not depend on "${targetTask}" (via ${nextChain.join(' -> ')})`,
    )
    return
  }
  if (state.visited.has(targetTask)) return
  state.visited.add(targetTask)
  state.queue.push({ task: targetTask, chain: nextChain })
}

function expandCaretTurboEdge(
  state: TurboWalkState,
  currentPkg: string,
  edge: string,
  chain: readonly string[],
) {
  const depScript = edge.slice(1)
  if (chain.length === 1 && (edge === '^build' || edge === '^typecheck')) {
    state.findings.push(`turbo.json: "${state.rootTask}" must not depend on "${edge}"`)
    return
  }
  const record = state.workspaces.get(currentPkg)
  if (!record) return
  for (const depName of collectDependencyNames(record.manifest, ALL_DEPENDENCY_SECTIONS)) {
    const targetTask = `${depName}#${depScript}`
    const nextChain = chain.concat([`${edge} -> ${targetTask}`])
    if (depName === 'server') {
      state.findings.push(
        `turbo.json: "${state.rootTask}" transitively depends on "${targetTask}" (via ${nextChain.join(' -> ')})`,
      )
      continue
    }
    if (!state.workspaces.has(depName) || state.visited.has(targetTask)) continue
    state.visited.add(targetTask)
    state.queue.push({ task: targetTask, chain: nextChain })
  }
}

function parseTurboTask(
  taskName: string,
): { readonly pkg: string; readonly script: string } | null {
  const separator = taskName.indexOf('#')
  if (separator <= 0) return null
  return { pkg: taskName.slice(0, separator), script: taskName.slice(separator + 1) }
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

function checkProductionTsconfigs(root: string, explicitTscBin?: string): string[] {
  const tscBin = resolveTscBinary(root, explicitTscBin)
  const serverRoot = path.resolve(root, 'apps/server')
  const findings: string[] = []
  for (const workspace of CLIENT_WORKSPACES) {
    const tsconfigPath = path.join(root, workspace.prodTsconfig)
    if (!existsSync(tsconfigPath)) continue
    if (!tscBin) {
      findings.push(`${workspace.prodTsconfig}: cannot verify tsconfig isolation (tsc not found)`)
      continue
    }
    checkSingleTsconfigIsolation(
      root,
      workspace.prodTsconfig,
      tsconfigPath,
      serverRoot,
      tscBin,
      findings,
    )
  }
  return findings
}

function checkSingleTsconfigIsolation(
  root: string,
  relativeConfig: string,
  tsconfigPath: string,
  serverRoot: string,
  tscBin: string,
  findings: string[],
) {
  const result = spawnSync(tscBin, ['-p', tsconfigPath, '--listFilesOnly'], {
    cwd: root,
    encoding: 'utf8',
  })
  const listedFiles = (result.stdout ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (listedFiles.length === 0 && result.status !== 0) {
    const detail = (result.stderr || result.stdout || 'unknown tsc error').trim().split('\n')[0]
    findings.push(`${relativeConfig}: failed to list TypeScript program files (${detail})`)
    return
  }
  const leakedServerFiles = listedFiles.filter((file) => isPathInside(serverRoot, file))
  if (leakedServerFiles.length === 0) return
  const sample = path.relative(root, leakedServerFiles[0]!).replaceAll(path.sep, '/')
  findings.push(
    `${relativeConfig}: production TypeScript program includes ${leakedServerFiles.length} apps/server file(s) (e.g. ${sample})`,
  )
}

function resolveTscBinary(root: string, explicitTscBin?: string): string | null {
  if (explicitTscBin && existsSync(explicitTscBin)) return explicitTscBin
  const localTsc = path.join(root, 'node_modules/.bin/tsc')
  if (existsSync(localTsc)) return localTsc
  const repoTsc = path.join(REPO_ROOT, 'node_modules/.bin/tsc')
  return existsSync(repoTsc) ? repoTsc : null
}

function isPathInside(parentDir: string, candidatePath: string): boolean {
  const relative = path.relative(parentDir, path.resolve(candidatePath))
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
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
  const sourceFile = ts.createSourceFile(
    relativeFilePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(relativeFilePath),
  )
  const specifiers: { readonly specifier: string; readonly position: number }[] = []
  collectAstModuleSpecifiers(sourceFile, specifiers)
  const findings: string[] = []
  for (const { specifier, position } of specifiers) {
    if (!referencesServerWorkspace(relativeFilePath, specifier)) continue
    const line = sourceFile.getLineAndCharacterOfPosition(position).line + 1
    findings.push(`${relativeFilePath}:${line}: production code must not import "${specifier}"`)
  }
  return findings
}

function scanFileForServerImports(root: string, absolutePath: string): string[] {
  const relative = path.relative(root, absolutePath).replaceAll(path.sep, '/')
  const source = readFileSync(absolutePath, 'utf8')
  return scanSourceForServerImports(source, relative)
}

function collectAstModuleSpecifiers(
  root: ts.Node,
  out: { readonly specifier: string; readonly position: number }[],
) {
  const visit = (node: ts.Node) => {
    const extracted = specifierFromNode(node)
    if (extracted) out.push(extracted)
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(root, visit)
}

function specifierFromNode(
  node: ts.Node,
): { readonly specifier: string; readonly position: number } | null {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    return literalSpecifier(node.moduleSpecifier)
  }
  if (
    ts.isExportDeclaration(node) &&
    node.moduleSpecifier &&
    ts.isStringLiteral(node.moduleSpecifier)
  ) {
    return literalSpecifier(node.moduleSpecifier)
  }
  if (ts.isImportTypeNode(node)) {
    return importTypeSpecifier(node)
  }
  if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression)) {
    return literalSpecifier(node.expression)
  }
  if (ts.isCallExpression(node)) {
    return callExpressionSpecifier(node)
  }
  return null
}

function importTypeSpecifier(
  node: ts.ImportTypeNode,
): { readonly specifier: string; readonly position: number } | null {
  if (!ts.isLiteralTypeNode(node.argument)) return null
  if (!ts.isStringLiteral(node.argument.literal)) return null
  return literalSpecifier(node.argument.literal)
}

function callExpressionSpecifier(
  node: ts.CallExpression,
): { readonly specifier: string; readonly position: number } | null {
  const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require'
  if (!isDynamicImport && !isRequire) return null
  const firstArg = node.arguments[0]
  if (!firstArg) return null
  if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
    return literalSpecifier(firstArg)
  }
  return null
}

function literalSpecifier(literal: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral): {
  readonly specifier: string
  readonly position: number
} {
  return { specifier: literal.text, position: literal.getStart() }
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.tsx') return ts.ScriptKind.TSX
  if (ext === '.jsx') return ts.ScriptKind.JSX
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function referencesServerWorkspace(relativeFilePath: string, specifier: string): boolean {
  if (specifier === 'server' || specifier.startsWith('server/')) return true
  if (!specifier.startsWith('.')) return false
  const resolved = path.posix.normalize(
    path.posix.join(path.posix.dirname(relativeFilePath), specifier),
  )
  return resolved === 'apps/server' || resolved.startsWith('apps/server/')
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
