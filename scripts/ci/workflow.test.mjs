import { expect, test } from 'vitest'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { YAML } from 'bun'
import { selectAffected } from './affected.mjs'
import { consumerGraph } from './fixtures/consumer-workspace.mjs'

const root = new URL('../../', import.meta.url)
const workflow = YAML.parse(await readFile(new URL('.github/workflows/ci.yml', root), 'utf8'))
const format = workflow.jobs.docs.steps.find((step) => step.name === 'Format')
const manifest = await readFile(new URL('package.json', root), 'utf8')
const oxfmt = fileURLToPath(new URL('node_modules/.bin/oxfmt', root))

const images = {
  'docs/images/workbench.webp': Buffer.from([0, 255, 0, 128]),
  'docs/images/logo.svg': '<svg></svg>',
}

test.each([
  ['image-only changes', images, 0],
  ['empty changes', {}, 0],
  ['unsupported Astro', { 'docs/example.astro': '<div>unsupported' }, 0],
  ['unformatted agent instructions', { '.agents/skills/example/SKILL.md': '# Skill' }, 123],
  ['unformatted JSON5', { 'docs/example.json5': '{answer:42}' }, 123],
  ['unformatted Markdown alias', { 'docs/example.markdown': '# Heading' }, 123],
  ['mixed changes with unformatted text', { ...images, 'docs/example.json5': '{answer:42}' }, 123],
  [
    'mixed formatted changes and unusual filenames',
    {
      ...images,
      'docs/example.astro': '<div>unsupported',
      'docs/guide.md': '# Guide\n',
      'plans/a guide.mdx': '# Guide\n',
      'docs/line\nbreak.markdown': '# Guide\n',
    },
    0,
  ],
])('docs format handles %s', async (_, fixtures, expectedStatus) => {
  const directory = await mkdtemp(join(tmpdir(), 'docs-format-'))
  const output = join(directory, 'arguments')
  try {
    await writeFile(join(directory, 'package.json'), manifest)
    await writeFile(
      join(directory, 'bunx'),
      '#!/bin/sh\nprintf "%s\\0" "$@" > "$OUTPUT"\nshift\nexec "$OXFMT" "$@"\n',
      { mode: 0o755 },
    )
    for (const [file, content] of Object.entries(fixtures)) {
      await mkdir(dirname(join(directory, file)), { recursive: true })
      await writeFile(join(directory, file), content)
    }
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', format.run], {
      cwd: directory,
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        FILES: JSON.stringify(Object.keys(fixtures)),
        OUTPUT: output,
        OXFMT: oxfmt,
      },
      encoding: 'utf8',
    })
    expect(result.status, result.stdout + result.stderr).toBe(expectedStatus)
    if (Object.keys(fixtures).length === 0) {
      await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
      return
    }
    const args = (await readFile(output, 'utf8')).split('\0').filter(Boolean)
    expect(args).toEqual(
      [
        `oxfmt@${JSON.parse(manifest).workspaces.catalog.oxfmt}`,
        '--check',
        '--no-error-on-unmatched-pattern',
      ].concat(Object.keys(fixtures).map((file) => `./${file}`)),
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('bundle size does not block CI or repository verification', async () => {
  const runs = Object.values(workflow.jobs).flatMap((job) =>
    (job.steps ?? []).map((step) => step.run ?? ''),
  )
  expect(runs.join('\n')).not.toContain('bundle:gate')
  expect(JSON.parse(manifest).scripts.verify).not.toContain('bundle:gate')
  const web = JSON.parse(await readFile(new URL('apps/web/package.json', root), 'utf8'))
  expect(web.scripts).not.toHaveProperty('bundle:gate')
  expect(web.scripts).not.toHaveProperty('bundle:report')
  expect(await readFile(new URL('lefthook.yml', root), 'utf8')).not.toContain('bundle:gate')
  for (const file of ['bundle-gate.ts', 'bundle-gate.test.ts', 'first-load-pins.json']) {
    await expect(readFile(new URL(`apps/web/scripts/${file}`, root))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  }
})

test('Markdown CI runs single-engine conformance and runtime boundary checks', async () => {
  const markdown = YAML.parse(
    await readFile(new URL('.github/workflows/markdown-chat.yml', root), 'utf8'),
  )
  const web = JSON.parse(await readFile(new URL('apps/web/package.json', root), 'utf8'))
  expect(markdown.on.pull_request.paths).toEqual(markdown.on.push.paths)
  expect(markdown.on.pull_request.paths).toContain('packages/markdown/**')
  expect(markdown.on.pull_request.paths).toContain('apps/web/src/lib/markdown/**')
  expect(markdown.on.pull_request.paths).toContain('apps/web/src/features/chat/**')
  expect(markdown.on.pull_request.paths).toContain(
    'apps/web/src/features/workbench/components/markdown/**',
  )
  expect(markdown.on.pull_request.paths).not.toContain('apps/web/**')
  expect(markdown.on.schedule).toEqual([{ cron: '23 2 * * *' }])
  const step = markdown.jobs['conformance-check'].steps.find((entry) => entry.run)
  expect(step.run).toBe('bun run markdown:check')
  expect(step.env).toMatchObject({
    VITEST_BROWSER_PORT: '5397',
    VITEST_BROWSER_FILE_SERVER_PORT: '33497',
  })
  expect(JSON.parse(manifest).scripts['markdown:check']).toBe(
    'bun run --cwd packages/markdown test qualification-candidate parser-contract session-edits definition-session markdown-lifecycle session-fuzz emit-and-reconcile && bun run --cwd apps/web test:markdown && bun --cwd apps/web --bun vitest run --project dom src/features/chat/utils/tests/markdown-clipboard.test.tsx src/features/chat/utils/tests/inline-code-selection.test.tsx src/features/workbench/components/tests/markdown-preview.test.tsx && bun --cwd apps/web --bun vitest run --project node src/features/chat/utils/tests/plan-comment.test.ts',
  )
  expect(JSON.parse(manifest).scripts['markdown:bench']).toBe(
    'bun run --cwd apps/web test:markdown:bench',
  )
  expect(web.scripts['test:markdown']).toBe(
    'vitest run --config vitest.markdown-qualification.config.ts qualification-semantics.browser.tsx qualification-production.browser.tsx qualification-state.browser.tsx qualification-stream.browser.tsx qualification-direct-dom.browser.tsx',
  )
  // Allowlist check: retired promotion scripts and paired-engine commands stay removed.
  expect(await readdir(new URL('scripts/markdown/', root))).toEqual(['workloads.ts'])
  for (const retired of [
    'markdown:parity',
    'markdown:stream',
    'markdown:visual',
    'markdown:qualify',
    'markdown:nightly',
    'markdown:production:smoke',
    'markdown:production:retention',
  ]) {
    expect(JSON.parse(manifest).scripts).not.toHaveProperty(retired)
  }
})

test('nightly Markdown checks run surviving single-engine suites across chromium and webkit', async () => {
  const markdown = YAML.parse(
    await readFile(new URL('.github/workflows/markdown-chat.yml', root), 'utf8'),
  )
  expect(markdown.on).toHaveProperty('workflow_dispatch')
  const checks = markdown.jobs['nightly-conformance']
  expect(checks.strategy.matrix.include.map(({ suite, browser }) => `${suite}/${browser}`)).toEqual(
    ['corpus/chromium', 'corpus/webkit', 'bench/chromium'],
  )
  expect(checks.strategy['max-parallel']).toBe(2)
  expect(checks.if).toBe(
    "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
  )
  expect(checks['timeout-minutes']).toBeLessThanOrEqual(40)
  expect(checks.strategy['fail-fast']).toBe(false)
  expect(checks).not.toHaveProperty('continue-on-error')
  const run = checks.steps.find((step) => step.run)
  expect(run.env).toMatchObject({
    VITEST_BROWSER_PORT: '5397',
    VITEST_BROWSER_FILE_SERVER_PORT: '33497',
  })
  expect(run.run).toContain('set -euo pipefail')
  expect(run.run).toContain('trap cleanup EXIT')
  expect(run.run).toContain('rm -rf "$scratch"')
  expect(run.run).toContain('test ! -e "$scratch"')
  expect(run.run).toContain('timeout --signal=TERM --kill-after=30s')
  expect(run.run).not.toMatch(/--baseline|--promotion-receipts|--evaluation|\|\| true/)
  const artifact = checks.steps.find((step) => step.uses === 'actions/upload-artifact@v4')
  expect(artifact.if).toBe('always()')
  expect(artifact.with['if-no-files-found']).toBe('error')
})

test.each([
  ['corpus', 'chromium', 0],
  ['corpus', 'webkit', 1],
  ['bench', 'chromium', 1],
])(
  'nightly shell %s/%s preserves exit status and removes only its owned scratch',
  async (suite, browser, status) => {
    const markdown = YAML.parse(
      await readFile(new URL('.github/workflows/markdown-chat.yml', root), 'utf8'),
    )
    const run = markdown.jobs['nightly-conformance'].steps.find((step) => step.run).run
    const directory = await mkdtemp(join(tmpdir(), 'markdown-workflow-'))
    try {
      await writeFile(
        join(directory, 'bun'),
        '#!/bin/sh\nprintf "%s" "$TMPDIR" > "$RUNNER_TEMP/owned-scratch"\nprintf "%s\\n" "$*" > "$RUNNER_TEMP/command"\necho diagnostic-output\nexit "$TEST_EXIT"\n',
        { mode: 0o755 },
      )
      const result = spawnSync('bash', ['-euo', 'pipefail', '-c', run], {
        cwd: directory,
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          RUNNER_TEMP: directory,
          SUITE: suite,
          BROWSER: browser,
          RUN_COMMAND: 'bun run markdown:bench',
          TEST_EXIT: String(status),
        },
        encoding: 'utf8',
      })
      expect(result.status, result.stdout + result.stderr).toBe(status)
      const scratch = await readFile(join(directory, 'owned-scratch'), 'utf8')
      await expect(stat(scratch)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(
        await readFile(
          join(directory, 'markdown-nightly', `${suite}-${browser}`, 'execution.log'),
          'utf8',
        ),
      ).toContain('diagnostic-output')
      expect(await readFile(join(directory, 'command'), 'utf8')).toContain('markdown:bench')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test('script test partition discovers every file once and reuses built outputs', async () => {
  const original = workflow.jobs['test-scripts']
  expect(workflow.jobs).not.toHaveProperty('test-promotion-evidence')
  expect(original.needs).toEqual(['changes', 'workspace-builds'])
  expect(original.if).toBe("${{ needs.changes.outputs.tooling == 'true' }}")
  expect(original['timeout-minutes']).toBe(20)
  const imported = original.steps.find((step) => step.uses === './.github/actions/workspace-builds')
  expect(imported.id).toBe('builds')
  expect(imported.with).toEqual({ operation: 'consume', targets: 'all' })
  expect(workflow.jobs.verdict.needs).toContain('test-scripts')
  expect(workflow.jobs.verdict.needs).not.toContain('test-promotion-evidence')
  expect(workflow.jobs.verdict.if).toBe('${{ always() }}')
  const generalCommand = original.steps.find((step) => step.name === 'Script tests').run
  const discover = (command) => {
    const run = command
      .replace('bun run test:scripts', 'bun --bun vitest run --config vitest.scripts.config.mjs')
      .replace('vitest run', 'vitest list')
    expect(run).toContain('vitest list')
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', `${run} --filesOnly --json`], {
      cwd: fileURLToPath(root),
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    return JSON.parse(result.stdout)
      .map((entry) => entry.file)
      .toSorted()
  }
  const all = discover('bun run test:scripts')
  const general = discover(generalCommand)
  const browserJob = workflow.jobs.browser
  expect(browserJob.if).toBe(
    "${{ needs.changes.outputs.web == 'true' || needs.changes.outputs.tooling == 'true' }}",
  )
  expect(browserJob['runs-on']).toBe('ubuntu-latest')
  expect(workflow.jobs.verdict.needs).toContain('browser')
  expect(browserJob).not.toHaveProperty('continue-on-error')
  const install = browserJob.steps.find((step) => step.name === 'Install Chromium')
  expect(install.uses).toBe('./.github/actions/install-browsers')
  expect(install.with.browsers).toBe(
    "${{ needs.changes.outputs.tooling == 'true' && 'chromium webkit' || 'chromium' }}",
  )
  const browser = [
    ['Agent browser shared memory', 'scripts/agent/browser-launch.test.ts'],
    ['Browser resource teardown', 'scripts/browser-gc.test.ts'],
  ].flatMap(([name, file]) => {
    const step = browserJob.steps.find((entry) => entry.name === name)
    expect(step.if).toBe(
      "${{ !cancelled() && steps.builds.outputs.ready == 'true' && needs.changes.outputs.tooling == 'true' }}",
    )
    expect(step).not.toHaveProperty('continue-on-error')
    expect(browserJob.steps.indexOf(install)).toBeLessThan(browserJob.steps.indexOf(step))
    const files = discover(step.run)
    expect(files).toEqual([fileURLToPath(new URL(file, root))])
    return files
  })
  const partition = general.concat(browser).toSorted()
  expect(partition).toEqual(all)
  expect(new Set(partition).size).toBe(all.length)
  const packages = workflow.jobs['test-packages']
  expect(packages.steps.find((step) => step.name === 'Package tests').run).toBe(
    'bun scripts/ci/packages.mjs tests "$CI_PACKAGES"',
  )
  expect(workflow.jobs.verdict.needs).toContain('test-packages')
  for (const job of Object.values(workflow.jobs)) {
    expect(
      job.steps?.some(
        (step) =>
          step.uses === 'actions/download-artifact@v4' && step.with?.name === 'script-test-builds',
      ),
    ).not.toBe(true)
  }
})

test('setup builds have a single early producer and required fail-closed imports', async () => {
  const producer = workflow.jobs['workspace-builds']
  expect(producer).toBeDefined()
  expect(producer.needs).toBe('changes')
  expect(producer.if).toBe("${{ needs.changes.outputs.code == 'true' }}")
  expect(
    producer.steps.find((step) => step.uses === './.github/actions/setup').with['build-packages'],
  ).toBe('[]')
  expect(
    producer.steps.filter((step) => step.uses === './.github/actions/workspace-builds'),
  ).toHaveLength(1)
  expect(workflow.jobs.verdict.needs).toContain('workspace-builds')
  expect(workflow.jobs.changes.outputs.desktop_native).toBe(
    '${{ steps.plan.outputs.desktop_native }}',
  )
  for (const name of [
    'typecheck',
    'test-scripts',
    'test-packages',
    'test-web',
    'test-server',
    'test-tui',
    'browser',
    'site',
  ]) {
    const job = workflow.jobs[name]
    expect(job.needs).toEqual(['changes', 'workspace-builds'])
    expect(job.needs).not.toContain('typecheck')
    expect(job.if).not.toContain('always()')
    expect(
      job.steps.find((step) => step.uses === './.github/actions/setup').with['build-packages'],
    ).toBe('[]')
    const imported = job.steps.find((step) => step.uses === './.github/actions/workspace-builds')
    expect(imported.id).toBe('builds')
    expect(imported.with.operation).toBe('consume')
    for (const step of job.steps.filter((step) => step.run && step.if?.includes('!cancelled()'))) {
      expect(step.if).toContain("steps.builds.outputs.ready == 'true'")
    }
  }
  expect(workflow.jobs.lint.needs).toBe('changes')
  expect(workflow.jobs.docs.needs).toBe('changes')
  expect(workflow.jobs['mobile-layout'].needs).toEqual(['changes', 'site'])
})

test('transport is same-run and immutable, with only local build tasks persisted', async () => {
  const action = YAML.parse(
    await readFile(new URL('.github/actions/workspace-builds/action.yml', root), 'utf8'),
  )
  const steps = action.runs.steps
  const download = steps.find((step) => step.uses === 'actions/download-artifact@v4')
  expect(download.with).toEqual({
    pattern: '${{ steps.plan.outputs.pattern }}',
    path: '${{ steps.plan.outputs.directory }}/downloads',
    'merge-multiple': false,
  })
  const upload = steps.find((step) => step.uses === 'actions/upload-artifact@v4')
  expect(upload.with).toMatchObject({
    'if-no-files-found': 'error',
    overwrite: false,
    'include-hidden-files': true,
  })
  for (const step of steps.filter((step) => step.uses?.startsWith('actions/cache/'))) {
    expect(step.with.path).toBe('.turbo/ci-builds')
    expect(step.if).toContain("inputs.operation == 'produce'")
  }
  expect(steps.every((step) => step['continue-on-error'] !== true)).toBe(true)
  expect(JSON.stringify(action)).not.toMatch(
    /github-token|repository:|run-id:|GH_TOKEN|GITHUB_TOKEN|secrets\.|TURBO_TOKEN/,
  )
  expect(steps.find((step) => step.name === 'Remove workspace transfer files').if).toContain(
    'always()',
  )
  const helper = await readFile(new URL('scripts/ci/build-reuse.mjs', root), 'utf8')
  expect(helper).toContain("'--cache=local:rw'")
  expect(helper).toContain("['run', 'build'")
  const site = await readFile(new URL('scripts/product-sites/build.sh', root), 'utf8')
  expect(site).toContain(
    '--reuse-workspace-builds) bun scripts/ci/build-reuse.mjs verify-site "$json"',
  )
})

const graph = consumerGraph(fileURLToPath(root))
const browserScriptInputs = [
  'scripts/agent/browser-launch.test.ts',
  'scripts/agent/browser-launch.ts',
  'scripts/agent/browser-prerequisites.ts',
  'scripts/agent/paths.ts',
  'scripts/structured-errors.ts',
  'scripts/browser-gc.test.ts',
].concat(
  graph.globalInputs.map((pattern) =>
    pattern
      .replaceAll('**', 'fixture')
      .replaceAll('*', 'fixture')
      .replace(/\{([^,}]+)[^}]*\}/g, '$1'),
  ),
)

test.each(browserScriptInputs)(
  '%s selects the exclusive browser script owner in changed mode',
  (file) => {
    const selected = selectAffected(graph, [file])
    expect(selected.tooling).toBe(true)
    expect(selected.exhaustive).toBe(false)
    const ordered = Array.from(graph.packages.keys())
    ordered.sort()
    expect(selected.packages).toEqual(ordered)
    expect(workflow.jobs.browser.if).toContain("needs.changes.outputs.tooling == 'true'")
    expect(workflow.jobs.verdict.needs).toContain('browser')
  },
)

test('retired standalone producer jobs leave every Fregat consumer gate blocking', async () => {
  const files = await readdir(new URL('.github/workflows/', root))
  expect(
    files.filter((file) =>
      /^(editor-|ghostty-|mirror\.|workspace-libraries\.|release\.)/.test(file),
    ),
  ).toEqual([])
  await expect(stat(new URL('.github/actions/standalone/action.yml', root))).rejects.toMatchObject({
    code: 'ENOENT',
  })
  expect(workflow.jobs).not.toHaveProperty('libraries')
  expect(workflow.jobs.changes.outputs).not.toHaveProperty('editor')
  expect(workflow.jobs.changes.outputs).not.toHaveProperty('ghostty')
  expect(workflow.jobs.changes.outputs).not.toHaveProperty('hotkeys')
  expect(workflow.jobs.verdict.needs).toEqual([
    'baseline',
    'changes',
    'workspace-builds',
    'docs',
    'lint',
    'typecheck',
    'test-scripts',
    'test-packages',
    'test-web',
    'test-server',
    'test-tui',
    'browser',
    'site',
    'mobile-layout',
  ])
  const site = workflow.jobs.site.steps.map((step) => step.run ?? '').join('\n')
  for (const command of [
    'scripts/product-sites/build.sh',
    "python3 -m unittest discover -s scripts/product-sites -p 'test_*.py'",
    'bun run test:scripts scripts/site-player.test.ts',
    'bun scripts/product-sites/test-mobile.mjs',
    'bun run --cwd apps/site verify:a11y',
    'bun run --cwd apps/site verify:scroll --engine webkit',
    'bun run --cwd apps/site verify:scroll --engine chromium',
    'bun run --cwd apps/site verify:scroll --engine firefox',
    'bun run --cwd apps/site verify:scroll --engine firefox --generic-font monospace',
  ])
    expect(site).toContain(command)
  const mobile = workflow.jobs['mobile-layout'].steps.find(
    (step) => step.name === 'Check production pages on mobile',
  )
  expect(mobile.run).toContain('--directory "$RUNNER_TEMP/product-sites/fregat"')
  expect(mobile.run).toContain('--shards 2 --shard')
  expect(mobile.run).not.toContain('continue')
  await expect(stat(new URL('.changeset/', root))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('standards reporting publishes once after verdict and keeps code quality non-blocking', () => {
  for (const [id, artifact] of [
    ['lint', 'standards-report-lint'],
    ['typecheck', 'standards-report-typecheck'],
  ]) {
    const job = workflow.jobs[id]
    expect(job.permissions).toEqual({ contents: 'read' })
    const checkouts = job.steps.filter((step) => step.uses?.startsWith('actions/checkout@'))
    expect(checkouts.length).toBeGreaterThan(0)
    for (const checkout of checkouts) {
      expect(checkout.with?.['persist-credentials']).toBe(false)
      expect(checkout.with?.['fetch-depth']).toBe(0)
    }
    expect(job.steps.find((step) => step.name === 'Publish CI report')).toBeUndefined()
    const codequality = job.steps.find((step) => step.id === 'codequality')
    expect(codequality['continue-on-error']).toBe(true)
    expect(codequality['timeout-minutes']).toBe(5)
    const uploadQuality = job.steps.find((step) => step.name === 'Upload code quality report')
    expect(uploadQuality['continue-on-error']).toBe(true)
    expect(uploadQuality['timeout-minutes']).toBe(5)
    expect(uploadQuality.if).toContain("steps.codequality.outcome == 'success'")
    const uploadRecords = job.steps.find(
      (step) => step.uses === 'actions/upload-artifact@v4' && step.with?.name === artifact,
    )
    expect(uploadRecords).toBeDefined()
    expect(uploadRecords.if).toBe('always()')
    expect(uploadRecords['continue-on-error']).toBe(true)
    expect(uploadRecords['timeout-minutes']).toBe(2)
    expect(uploadRecords.with['retention-days']).toBe(1)
    expect(job.outputs?.attempt).toBe('${{ steps.attempt.outputs.attempt }}')
    const attemptStep = job.steps.find((step) => step.id === 'attempt')
    expect(attemptStep).toBeDefined()
    expect(attemptStep.if).toBe('always()')
  }

  expect(workflow.jobs.verdict.outputs?.attempt).toBe('${{ steps.attempt.outputs.attempt }}')
  expect(workflow.jobs.verdict.permissions?.['id-token']).toBeUndefined()
  const verdictAttempt = workflow.jobs.verdict.steps.find((step) => step.id === 'attempt')
  expect(verdictAttempt).toBeDefined()
  expect(verdictAttempt.if).toBe('always()')

  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (id === 'publish-report') continue
    expect(job.permissions?.['id-token'], id).toBeUndefined()
  }

  const publisher = workflow.jobs['publish-report']
  expect(publisher).toBeDefined()
  expect(workflow.jobs.verdict.needs).not.toContain('publish-report')
  expect(publisher.needs).toEqual(['changes', 'lint', 'typecheck', 'verdict'])
  expect(publisher['continue-on-error']).toBe(true)
  expect(publisher.permissions).toEqual({
    contents: 'read',
    'pull-requests': 'write',
    'id-token': 'write',
  })
  expect(publisher['timeout-minutes']).toBe(5)
  const fetchMetadata = workflow.jobs.verdict.steps.find(
    (step) => step.name === 'Fetch CI metadata',
  )
  expect(fetchMetadata.run).toContain('select(.name != "Publish CI report")')
  const checkout = publisher.steps.find((step) => step.uses?.startsWith('actions/checkout@'))
  expect(checkout.with?.['persist-credentials']).toBe(false)
  for (const artifact of ['standards-report-lint', 'standards-report-typecheck']) {
    const download = publisher.steps.find(
      (step) => step.uses === 'actions/download-artifact@v4' && step.with?.name === artifact,
    )
    expect(download).toBeDefined()
    expect(download['continue-on-error']).toBe(true)
  }
  const publish = publisher.steps.find((step) => step.name === 'Publish CI report')
  expect(publish).toBeDefined()
  expect(publish['continue-on-error']).toBe(true)
  expect(publish['timeout-minutes']).toBe(5)
  expect(publish.env).toMatchObject({
    LINT_ATTEMPT: '${{ needs.lint.outputs.attempt }}',
    TYPECHECK_ATTEMPT: '${{ needs.typecheck.outputs.attempt }}',
    VERDICT_ATTEMPT: '${{ needs.verdict.outputs.attempt }}',
    STANDARDS_INGEST_URL: '${{ vars.STANDARDS_INGEST_URL }}',
    STANDARDS_REPORT_SOURCE: 'workflow-rollup',
  })
  expect(publish.run).toContain('env -u GITHUB_JOB -u GITHUB_RUN_ATTEMPT')
  expect(publish.run).toContain('--producer-job "$job"')
  expect(publish.run).toContain('--producer-attempt "$attempt"')
  expect(publish.run).toContain('timeout 240 node_modules/.bin/standards')
  expect(publish.run).toContain(
    'if [ "$REPORT_STATUS" != "cancelled" ] && [ "$IS_FORK_PR" != "true" ]; then',
  )
  expect(publish.run).toContain('args+=(--comment)')

  const lintSuppressions = workflow.jobs.lint.steps.find(
    (step) => step.name === 'Lint suppressions',
  )
  expect(lintSuppressions).toBeDefined()
  expect(lintSuppressions.run).toBe('node_modules/.bin/standards suppressions')
  expect(lintSuppressions.if).toBeUndefined()
  expect(lintSuppressions['continue-on-error']).toBeUndefined()

  const typecheckSuppressions = workflow.jobs.typecheck.steps.find(
    (step) => step.name === 'Lint suppressions',
  )
  expect(typecheckSuppressions).toBeDefined()
  expect(typecheckSuppressions.run).toBe('node_modules/.bin/standards suppressions')
  expect(typecheckSuppressions.if).toBe("${{ needs.changes.outputs.tooling != 'true' }}")
  expect(typecheckSuppressions['continue-on-error']).toBeUndefined()
})

test('publish-report never reports CI Passed when verdict or typecheck fails', async () => {
  const reportDir = await mkdtemp(join(tmpdir(), 'fregat-publish-report-'))
  try {
    const script = fileURLToPath(new URL('.github/scripts/record-gate.sh', root))
    const lintPass = spawnSync(
      'bash',
      [script, 'format-root', '--', 'bash', '-c', 'echo "clean"'],
      {
        cwd: fileURLToPath(root),
        env: { ...process.env, STANDARDS_REPORT_DIR: reportDir },
        encoding: 'utf8',
      },
    )
    expect(lintPass.status, lintPass.stderr).toBe(0)

    const typecheckFail = spawnSync(
      'bash',
      [script, 'package-checks', '--', 'bash', '-c', 'echo "type error" >&2; exit 1'],
      {
        cwd: fileURLToPath(root),
        env: { ...process.env, STANDARDS_REPORT_DIR: reportDir },
        encoding: 'utf8',
      },
    )
    expect(typecheckFail.status).toBe(1)

    const summaryFile = join(reportDir, 'summary.md')
    const publishStep = workflow.jobs['publish-report'].steps.find(
      (step) => step.name === 'Publish CI report',
    )
    const published = spawnSync('bash', ['-euo', 'pipefail', '-c', publishStep.run], {
      cwd: fileURLToPath(root),
      env: {
        ...process.env,
        STANDARDS_REPORT_DIR: reportDir,
        GITHUB_STEP_SUMMARY: summaryFile,
        GITHUB_JOB: 'publish-report',
        GITHUB_RUN_ATTEMPT: '3',
        VERDICT_RESULT: 'failure',
        VERDICT_ATTEMPT: '',
        LINT_RESULT: 'success',
        LINT_ATTEMPT: '1',
        TYPECHECK_RESULT: 'failure',
        TYPECHECK_ATTEMPT: '2',
        IS_FORK_PR: 'true',
      },
      encoding: 'utf8',
    })
    expect(published.status, published.stdout + published.stderr).toBe(0)
    const markdown = await readFile(summaryFile, 'utf8')
    expect(markdown).toContain('❌ CI Failed')
    expect(markdown).not.toContain('✅ CI Passed')
    expect(markdown).toContain('| ✅ | **format-root** | clean |')
    expect(markdown).toContain('| ❌ | **package-checks** | exit 1: type error |')
    expect(markdown).toContain('| ❌ | **ci-typecheck** | job failure |')
    expect(markdown).toContain('| ❌ | **ci-verdict** | job failure |')
    const recordFiles = (await readdir(reportDir)).filter((name) => name.endsWith('.json'))
    const records = new Map(
      await Promise.all(
        recordFiles.map(async (name) => {
          const parsed = JSON.parse(await readFile(join(reportDir, name), 'utf8'))
          return [parsed.gate, parsed]
        }),
      ),
    )
    expect(records.get('ci-lint')).toMatchObject({ producerJob: 'lint', producerAttempt: 1 })
    expect(records.get('ci-typecheck')).toMatchObject({
      producerJob: 'typecheck',
      producerAttempt: 2,
    })
    expect(records.get('ci-verdict')?.producerJob).toBe('verdict')
    expect(records.get('ci-verdict')?.producerAttempt).toBeUndefined()
  } finally {
    await rm(reportDir, { recursive: true, force: true })
  }
})

test('record-gate.sh preserves command exit codes and records structured gate rows', async () => {
  const reportDir = await mkdtemp(join(tmpdir(), 'fregat-record-gate-'))
  try {
    const script = fileURLToPath(new URL('.github/scripts/record-gate.sh', root))
    const pass = spawnSync('bash', [script, 'sample-pass', '--', 'bash', '-c', 'echo "all good"'], {
      cwd: fileURLToPath(root),
      env: { ...process.env, STANDARDS_REPORT_DIR: reportDir },
      encoding: 'utf8',
    })
    expect(pass.status, pass.stderr).toBe(0)

    const fail = spawnSync(
      'bash',
      [script, 'sample-fail', '--', 'bash', '-c', 'echo "boom" >&2; exit 1'],
      {
        cwd: fileURLToPath(root),
        env: { ...process.env, STANDARDS_REPORT_DIR: reportDir },
        encoding: 'utf8',
      },
    )
    expect(fail.status).toBe(1)

    const summaryFile = join(reportDir, 'summary.md')
    const rendered = spawnSync(
      fileURLToPath(new URL('node_modules/.bin/standards', root)),
      ['report', '--status', 'failure', '--dir', reportDir, '--summary-file', summaryFile],
      { cwd: fileURLToPath(root), encoding: 'utf8' },
    )
    expect(rendered.status, rendered.stderr).toBe(0)
    const markdown = await readFile(summaryFile, 'utf8')
    expect(markdown).toContain('| ✅ | **sample-pass** | all good |')
    expect(markdown).toContain('| ❌ | **sample-fail** | exit 1: boom |')
    expect(markdown).toContain('Failure output: sample-fail (Findings)')
  } finally {
    await rm(reportDir, { recursive: true, force: true })
  }
})
