import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const root = fileURLToPath(new URL('../../', import.meta.url))
const oxlint = join(root, 'node_modules/.bin/oxlint')
const config = join(root, 'scripts/lint/structure.oxlintrc.json')

function writeFixture(directory: string, relativePath: string, content: string): void {
  const filePath = join(directory, relativePath)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${content}\n`)
}

function runStructureOxlint(target: string) {
  return Bun.spawnSync([oxlint, '-c', config, target], {
    cwd: root,
    stderr: 'pipe',
    stdout: 'pipe',
  })
}

test('rejects same-directory runtime import cycles and allows type-only cycles', () => {
  const directory = mkdtempSync(join(tmpdir(), 'fregat-structure-cycles-'))
  try {
    const runtimeDir = join(directory, 'runtime')
    writeFixture(runtimeDir, 'a.ts', "import { b } from './b'\nexport const a = () => b()")
    writeFixture(runtimeDir, 'b.ts', "import { a } from './a'\nexport const b = () => a()")

    const runtimeResult = runStructureOxlint(runtimeDir)
    expect(runtimeResult.exitCode).toBe(1)
    const runtimeOutput = runtimeResult.stdout.toString() + runtimeResult.stderr.toString()
    expect(runtimeOutput).toContain('import(no-cycle)')

    const typesDir = join(directory, 'types')
    writeFixture(
      typesDir,
      'a.ts',
      "import type { B } from './b'\nexport type A = { readonly b?: B }\nexport const a = 1",
    )
    writeFixture(
      typesDir,
      'b.ts',
      "import type { A } from './a'\nexport type B = { readonly a?: A }\nexport const b = 2",
    )

    const typesResult = runStructureOxlint(typesDir)
    expect(
      typesResult.exitCode,
      typesResult.stdout.toString() + typesResult.stderr.toString(),
    ).toBe(0)
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})

test('rejects inline type-only side-effect imports', () => {
  const directory = mkdtempSync(join(tmpdir(), 'fregat-structure-type-side-effects-'))
  try {
    writeFixture(directory, 'types.ts', 'export type Example = { readonly value: number }')
    writeFixture(
      directory,
      'consumer.ts',
      "import { type Example } from './types'\nexport const read = (x: Example) => x.value",
    )

    const result = runStructureOxlint(directory)
    expect(result.exitCode).toBe(1)
    const output = result.stdout.toString() + result.stderr.toString()
    expect(output).toContain('typescript(no-import-type-side-effects)')
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})
