import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { availableParallelism, cpus, freemem, platform, release, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const sourceSha = '2e26940a8ce889af113ea025d963dc24c5334e25'
const testPath = 'src/features/editor/tests/file-sync-service.test.ts'
const selectedName =
  'recreates a deleted file after failed refetch and retained-data remount (dirty: false)'
const originalFiles = {
  'apps/web/src/features/editor/tests/file-sync-service.test.ts':
    '49834f3a873c3c546211a406de79ee5385e944ee5c5fce65b134d2e294caa465',
  'apps/web/test/fixtures.ts': 'b00836dd100450a07b9928f1ddcce155c3f0a61568028e2beae85f1aa93329e2',
}
const expectedSteps = [
  'server fixture entered',
  'factory imported',
  'server import started',
  'server imported',
  'server creation started',
  'server created',
  'client fixture entered',
  'client modules imported',
  'client bound',
  'body entered',
  'file write started',
  'file written',
  'initial query started',
  'initial query resolved',
  'file remove started',
  'file removed',
  'refetch started',
  'refetch rejected',
  'retained data remount started',
  'retained data remounted',
  'save started',
  'save resolved',
  'disk and orphan state verified',
  'query watcher stop started',
  'query watcher stopped',
  'query cache cleared',
  'client body returned',
  'client cleanup started',
  'client cleaned',
  'body returned',
  'server cleanup started',
  'server cleaned',
]
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const save = (directory, name, value) =>
  writeFileSync(join(directory, name), `${JSON.stringify(value, null, 2)}\n`)
const git = (directory, ...args) =>
  execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim()

function prepare(subject, harness, evidence, arm) {
  assert.equal(git(subject, 'rev-parse', 'HEAD'), sourceSha)
  const identities = {}
  for (const [file, expected] of Object.entries(originalFiles)) {
    assert.equal(sha256(join(subject, file)), expected, `Historical source identity for ${file}`)
    if (arm === 'checkpoint') copyFileSync(join(harness, file), join(subject, file))
    identities[file] = { original: expected, captured: sha256(join(subject, file)) }
  }
  const changedFiles = git(subject, 'diff', '--name-only').split('\n').filter(Boolean).sort()
  assert.deepEqual(changedFiles, arm === 'checkpoint' ? Object.keys(originalFiles).sort() : [])
  const frozenContracts = Object.fromEntries(
    [
      'package.json',
      'bun.lock',
      'apps/web/vitest.config.ts',
      '.github/actions/setup/action.yml',
    ].map((file) => [file, sha256(join(subject, file))]),
  )
  const runnerIdentity = Object.fromEntries(
    [
      'ImageOS',
      'ImageVersion',
      'RUNNER_OS',
      'RUNNER_ARCH',
      'GITHUB_EVENT_NAME',
      'GITHUB_REF',
      'GITHUB_SHA',
      'GITHUB_WORKFLOW_REF',
      'GITHUB_RUN_ID',
      'GITHUB_RUN_ATTEMPT',
    ].map((key) => [key, process.env[key] ?? null]),
  )
  save(evidence, 'source.json', {
    sourceSha,
    parents: git(subject, 'show', '-s', '--format=%P', 'HEAD'),
    diagnosticSha: git(harness, 'rev-parse', 'HEAD'),
    diagnosticParents: git(harness, 'show', '-s', '--format=%P', 'HEAD'),
    arm,
    identities,
    changedFiles,
    frozenContracts,
    runnerIdentity,
  })
}

function capture(subject, evidence) {
  const cwd = join(subject, 'apps/web')
  const args = [
    '--bun',
    'vitest',
    'run',
    '--project',
    'node',
    testPath,
    '-t',
    `${selectedName.replace(/[()]/g, '\\$&')}$`,
    '--reporter',
    'default',
    '--reporter',
    'json',
    `--outputFile=${join(evidence, 'vitest.json')}`,
  ]
  const runtime = {
    timestamp: new Date().toISOString(),
    node: process.version,
    bun: execFileSync('bun', ['--revision'], { encoding: 'utf8' }).trim(),
    vitest: JSON.parse(readFileSync(join(subject, 'node_modules/vitest/package.json'), 'utf8'))
      .version,
    platform: platform(),
    kernel: release(),
    availableParallelism: availableParallelism(),
    cpuModels: [...new Set(cpus().map((cpu) => cpu.model))],
    cpuCount: cpus().length,
    totalMemoryBytes: totalmem(),
    freeMemoryBytes: freemem(),
    osRelease: existsSync('/etc/os-release') ? readFileSync('/etc/os-release', 'utf8') : null,
    cpuAffinity: existsSync('/proc/self/status')
      ? readFileSync('/proc/self/status', 'utf8')
          .split('\n')
          .find((line) => line.startsWith('Cpus_allowed_list:'))
      : null,
    cwd,
    args,
  }
  save(evidence, 'runtime.json', runtime)
  if (process.env.GITHUB_ACTIONS === 'true') {
    assert.equal(runtime.node, 'v24.21.0')
    assert.equal(runtime.bun, '1.4.2+744846f84')
    assert.equal(runtime.vitest, '5.0.2')
  }
  const output = openSync(join(evidence, 'test.log'), 'w')
  const startedAt = performance.now()
  const startedTimestamp = new Date().toISOString()
  const child = spawnSync('bun', args, { cwd, stdio: ['ignore', output, output], timeout: 120_000 })
  closeSync(output)
  save(evidence, 'execution.json', {
    startedTimestamp,
    finishedTimestamp: new Date().toISOString(),
    elapsedMs: performance.now() - startedAt,
    exitCode: child.status,
    signal: child.signal,
    errorCode: child.error?.code ?? null,
  })
  return child.status ?? 1
}

export function summarize(log, report, execution, arm) {
  const checkpoints = log.split('\n').flatMap((line) => {
    const match = line.match(/^574 (fixture|client|checkpoint) (\{.*\})$/)
    return match ? [{ owner: match[1], ...JSON.parse(match[2]) }] : []
  })
  const selected = (report?.testResults ?? [])
    .flatMap((file) => file.assertionResults ?? [])
    .filter((test) => test.title === selectedName)
  const completed = selected.filter(
    (test) => test.status !== 'pending' && test.status !== 'skipped',
  )
  const selectedResult = completed[0] ?? null
  const seen = new Set(checkpoints.map((event) => event.step))
  return {
    arm,
    selectedName,
    selectedCount: completed.length,
    selectedStatus: selectedResult?.status ?? (execution ? 'result-unavailable' : 'not-executed'),
    processStarted: Boolean(execution),
    testBodyObserved: seen.has('body entered'),
    exitCode: execution?.exitCode ?? null,
    signal: execution?.signal ?? null,
    errorCode: execution?.errorCode ?? null,
    firstMissingCheckpoint:
      arm === 'checkpoint'
        ? (expectedSteps.find((step) => !seen.has(step)) ?? null)
        : 'unmodified arm has no checkpoints',
    checkpoints,
    failingTestMessages: selectedResult?.failureMessages ?? [],
  }
}

function finish(evidence, arm) {
  const read = (name) =>
    existsSync(join(evidence, name)) ? JSON.parse(readFileSync(join(evidence, name), 'utf8')) : null
  const log = existsSync(join(evidence, 'test.log'))
    ? readFileSync(join(evidence, 'test.log'), 'utf8')
    : ''
  const summary = summarize(log, read('vitest.json'), read('execution.json'), arm)
  save(evidence, 'summary.json', summary)
  process.stdout.write(`${JSON.stringify(summary)}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, subjectArg, harnessArg, evidenceArg, arm] = process.argv.slice(2)
  assert(['prepare', 'capture', 'finish'].includes(mode))
  assert(['baseline', 'checkpoint'].includes(arm))
  const subject = resolve(subjectArg)
  const harness = resolve(harnessArg)
  const evidence = resolve(evidenceArg)
  mkdirSync(evidence, { recursive: true })
  if (mode === 'prepare') prepare(subject, harness, evidence, arm)
  if (mode === 'capture') process.exitCode = capture(subject, evidence)
  if (mode === 'finish') finish(evidence, arm)
}
