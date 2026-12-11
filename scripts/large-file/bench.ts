import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { checkoutRoot } from '../agent/paths'
import { releaseFixture } from '../agent/fixture-workspace'
import { createScriptError } from '../structured-errors'
import { runCase, type Highlighting } from './run'
import { comparisonReport } from './report'
import { runCaseScope } from './case-scope'
import { defaultOutput } from './output'
import { captureRevision, recordedBuildSource } from './provenance'
import { buildBenchmarkWeb } from './build'
import { installedDependencyFingerprint } from '../../apps/web/scripts/installed-packages.mjs'
import { nonEmpty } from '@workspace/utils/strings'

const { values } = parseArgs({
  options: {
    sizes: { type: 'string', default: '1,10,50,100,150,200' },
    ext: { type: 'string', default: 'txt' },
    highlighting: { type: 'string', default: 'default' },
    analysis: { type: 'string', default: 'default' },
    out: { type: 'string' },
    'web-root': { type: 'string' },
    'two-byte': { type: 'boolean', default: false },
    profile: { type: 'boolean', default: false },
    keys: { type: 'string', default: '30' },
    'settle-ms': { type: 'string', default: '10000' },
    'memory-mib': { type: 'string', default: '8192' },
    case: { type: 'string' },
    help: { type: 'boolean' },
  },
})

if (values.help) {
  console.log(
    'bun run bench:large-file [--sizes 0.0625,1,10,50,100,150,200] [--analysis default|on|off] [--ext txt|ts] [--highlighting vscode,tree-sitter] [--two-byte] [--profile] [--out DIR] [--web-root BUILT_WEB] [--keys 30] [--settle-ms 10000] [--memory-mib 8192]',
  )
  process.exit(0)
}
if (values.ext !== 'txt' && values.ext !== 'ts') throw createScriptError('--ext must be txt or ts')
const highlightingModes = values.highlighting.split(',').map(highlightingMode)
if (!['default', 'on', 'off'].includes(values.analysis))
  throw createScriptError('--analysis accepts default, on or off')
const analysis = values.analysis as 'default' | 'on' | 'off'
const keys = positiveInteger(values.keys, '--keys')
const settleMs = positiveInteger(values['settle-ms'], '--settle-ms')
const memoryMiB = positiveInteger(values['memory-mib'], '--memory-mib')
const sizes = values.sizes.split(',').map((size) => fileSize(size))
const output = path.resolve(values.out ?? defaultOutput())
await mkdir(output, { recursive: true })
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync('/work/cache/ms-playwright'))
  process.env.PLAYWRIGHT_BROWSERS_PATH = '/work/cache/ms-playwright'
const webRoot = path.resolve(values['web-root'] ?? path.join(output, 'web'))

if (values.case) {
  const result = await runCase({
    sizeMiB: fileSize(values.case),
    analysis,
    extension: values.ext,
    highlighting: highlightingModes[0]!,
    twoByte: values['two-byte'],
    keys,
    settleMs,
    profile: values.profile,
    output,
    webRoot,
  })
  await writeFile(path.join(output, 'result.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result))
  process.exit(result.status === 'passed' ? 0 : 1)
}

const beforeBuild = await sourceRevisions('before')
if (!values['web-root']) await buildBenchmarkWeb(webRoot, path.join(output, 'build.log'))
if (!existsSync(path.join(webRoot, 'index.html')))
  throw createScriptError(`No production web build at ${webRoot}`)
const revisions = await sourceRevisions('after')
const buildSourceFile = path.join(webRoot, 'benchmark-source.json')
if (!values['web-root'])
  await writeFile(
    buildSourceFile,
    JSON.stringify(
      {
        schemaVersion: 2,
        buildSourceState:
          beforeBuild.platform.fingerprint === revisions.platform.fingerprint &&
          beforeBuild.editor.sha256 === revisions.editor.sha256
            ? 'stable'
            : 'changed-during-build',
        beforeBuild,
        afterBuild: revisions,
      },
      null,
      2,
    ),
  )
const builtWebSource = existsSync(buildSourceFile)
  ? recordedBuildSource(JSON.parse(await readFile(buildSourceFile, 'utf8')))
  : { cleanliness: 'unknown', reason: 'Reused build predates benchmark provenance metadata.' }
await writeFile(
  path.join(output, 'source.json'),
  JSON.stringify({ ...revisions, builtWebSource }, null, 2),
)
let failures = 0
const results: unknown[] = []
const cases = sizes.flatMap((size) =>
  highlightingModes.map((highlighting) => ({ size, highlighting })),
)
for (const { size, highlighting } of cases) {
  const caseOutput = path.join(
    output,
    `${values.ext}-${size}${values['two-byte'] ? '-unicode' : ''}${highlighting === 'default' ? '' : `-${highlighting}`}`,
  )
  await mkdir(caseOutput)
  const args = [
    process.execPath,
    import.meta.path,
    '--case',
    String(size),
    '--out',
    caseOutput,
    '--ext',
    values.ext,
    '--highlighting',
    highlighting,
    '--analysis',
    analysis,
    '--keys',
    String(keys),
    '--settle-ms',
    String(settleMs),
    '--web-root',
    webRoot,
  ]
  if (values['two-byte']) args.push('--two-byte')
  if (values.profile) args.push('--profile')
  const unit = `platform-large-file-${process.pid}-${size}-${highlighting}.scope`
  const scope = await runCaseScope({
    unit,
    memoryMiB,
    command: args,
    accountingFile: path.join(caseOutput, 'scope.accounting'),
    slice: nonEmpty(process.env.HEAVY_JOB_SLICE) ?? undefined,
    cwd: checkoutRoot,
    env: { ...process.env, TMPDIR: caseOutput },
    stdout: path.join(caseOutput, 'stdout.log'),
    stderr: path.join(caseOutput, 'stderr.log'),
    timeoutMs: 360_000,
  })
  const { exitCode } = scope
  if (exitCode !== 0) failures += 1
  if (existsSync(path.join(caseOutput, 'fixture')))
    await releaseFixture(path.join(caseOutput, 'fixture'))
  const resultFile = path.join(caseOutput, 'result.json')
  const result: unknown = {
    ...(existsSync(resultFile)
      ? JSON.parse(await readFile(resultFile, 'utf8'))
      : { status: 'failed', sizeMiB: size, highlighting, exitCode, output: caseOutput }),
    scope,
  }
  await appendFile(path.join(output, 'results.jsonl'), `${JSON.stringify(result)}\n`)
  results.push(result)
  await writeFile(path.join(output, 'comparison.md'), comparisonReport(results))
  console.log(JSON.stringify({ sizeMiB: size, highlighting, exitCode, result: resultFile }))
}
console.log(`Evidence: ${output}`)
process.exitCode = failures > 0 ? 1 : 0

function highlightingMode(value: string): Highlighting {
  if (value === 'default' || value === 'vscode' || value === 'tree-sitter') return value
  throw createScriptError('--highlighting accepts default, vscode or tree-sitter')
}

function positiveInteger(raw: string, name: string) {
  const value = Number(raw)
  if (Number.isSafeInteger(value) && value > 0) return value
  throw createScriptError(`${name} must contain positive integers; received ${raw}`)
}

async function sourceRevisions(phase: string) {
  return {
    platform: await captureRevision(checkoutRoot, path.join(output, `platform-${phase}.patch`)),
    editor: installedDependencyFingerprint('@singapore-editor/'),
  }
}

function fileSize(raw: string) {
  const size = Number(raw)
  if (Number.isFinite(size) && size > 0 && Number.isSafeInteger(size * 1024 * 1024)) return size
  throw createScriptError(
    '--sizes and --case require positive MiB sizes with an integral byte count',
  )
}
