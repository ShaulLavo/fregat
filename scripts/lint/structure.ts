import { fileURLToPath } from 'node:url'
import * as v from 'valibot'

const unknot = fileURLToPath(import.meta.resolve('unknot/bin/unknot.mjs'))

const reportSchema = v.object({
  files: v.number(),
  findings: v.array(
    v.object({
      rule: v.string(),
      key: v.string(),
      title: v.string(),
      at: v.string(),
      notes: v.array(v.string()),
    }),
  ),
})

function checkApp(app: string) {
  const result = Bun.spawnSync(['node', unknot, app, '--all', '--json'], { stderr: 'inherit' })
  if (result.signalCode || result.exitCode > 1) return result.exitCode || 2
  const report = v.parse(reportSchema, JSON.parse(result.stdout.toString()))
  for (const finding of report.findings) {
    console.error(`${app}/${finding.at} [${finding.rule}] ${finding.title}`)
    for (const note of finding.notes) console.error(`  ${note}`)
  }
  console.log(`${app}: ${report.files} files, ${report.findings.length} findings`)
  return report.findings.length ? 1 : 0
}

let exitCode = 0
for (const app of ['apps/web', 'apps/server', 'apps/tui']) {
  exitCode = Math.max(exitCode, checkApp(app))
}
process.exitCode = exitCode
