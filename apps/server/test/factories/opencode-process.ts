import { watch } from 'node:fs'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createInternalError } from '../../src/observability/structured-errors'

function shQuote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function parseMarkerCalls(text: string): Record<string, unknown>[] {
  const calls: Record<string, unknown>[] = []
  for (const line of text.trim().split('\n')) {
    if (!line) continue
    try {
      calls.push(JSON.parse(line) as Record<string, unknown>)
    } catch {
      // Ignore a partially flushed trailing line until the writer finishes its newline.
    }
  }
  return calls
}

function wrapperScript(mode: 'alive' | 'exit', binaryPath: string, marker: string) {
  if (process.platform === 'win32') {
    const tail =
      mode === 'exit'
        ? 'child.unref(); process.exit(0)'
        : "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"
    return `#!${process.execPath}\nimport { spawn } from 'node:child_process'\nimport { appendFileSync } from 'node:fs'\nconst child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(binaryPath)}].concat(process.argv.slice(2)), { env: process.env, stdio: ['ignore', 'inherit', 'inherit'] })\nappendFileSync(${JSON.stringify(marker)}, JSON.stringify({ wrapperPid: process.pid, childPid: child.pid }) + '\\n')\n${tail}\n`
  }
  const execLine = `${shQuote(process.execPath)} ${shQuote(binaryPath)} "$@" </dev/null &`
  const recordLine = `printf '{"wrapperPid":%s,"childPid":%s}\\n' "$$" "$child" >> ${shQuote(marker)}`
  const tail =
    mode === 'exit'
      ? 'exit 0'
      : "trap 'kill $sleeper 2>/dev/null; exit 0' TERM\nwhile :; do sleep 60 & sleeper=$!; wait $sleeper; done"
  return `#!/bin/sh\n${execLine}\nchild=$!\n${recordLine}\n${tail}\n`
}

function createMarkerWaiter(root: string, marker: string) {
  const active = new Set<() => void>()
  const readCalls = async () => parseMarkerCalls(await readFile(marker, 'utf8').catch(() => ''))
  const waitForCalls = async (
    predicate: (calls: readonly Record<string, unknown>[]) => boolean,
  ) => {
    const initial = await readCalls()
    if (predicate(initial)) return initial
    const settled = Promise.withResolvers<Record<string, unknown>[]>()
    let watcher: ReturnType<typeof watch> | null = null
    let timer: ReturnType<typeof setInterval> | null = null
    const stop = () => {
      active.delete(abort)
      watcher?.close()
      watcher = null
      if (timer) clearInterval(timer)
      timer = null
    }
    const abort = () => {
      stop()
      settled.reject(createInternalError('OpenCode process fixture closed before marker matched'))
    }
    const check = async () => {
      const calls = await readCalls()
      if (!predicate(calls)) return
      stop()
      settled.resolve(calls)
    }
    active.add(abort)
    watcher = watch(root, () => {
      void check()
    })
    timer = setInterval(() => {
      void check()
    }, 25)
    timer.unref()
    void check()
    return settled.promise
  }
  return {
    waitForCalls,
    abortAll: () => {
      for (const abort of Array.from(active)) abort()
    },
  }
}

export async function openCodeProcessFixture(
  options: {
    announcedUrl?: string
    modelName?: string
    occupyRequestedPort?: boolean
    wrapper?: 'alive' | 'exit'
    persistentSessions?: boolean
    holdAbortResponse?: boolean
    holdReadiness?: boolean
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-opencode-process-'))
  const binaryPath = path.join(root, 'opencode')
  const marker = path.join(root, 'calls.jsonl')
  const factory = pathToFileURL(path.join(import.meta.dirname, 'opencode-http.ts')).href
  await writeFile(
    binaryPath,
    `#!${process.execPath}\nimport { startOpenCodeHttpFixture } from ${JSON.stringify(factory)}\nimport { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(marker)}, JSON.stringify({ args: process.argv.slice(2), dataHome: process.env.XDG_DATA_HOME, cwd: process.cwd() }) + '\\n')\nif (process.argv[2] !== 'serve') process.exit(2)\nif (${JSON.stringify(options.wrapper === 'exit')}) await Bun.sleep(100)\nconst serverOptions = ${JSON.stringify({ ...(options.persistentSessions ? { sessionFile: path.join(root, 'native-sessions.json') } : {}), modelName: options.modelName })}\nif (${JSON.stringify(options.holdAbortResponse ?? false)}) serverOptions.beforeAbortResponse = () => new Promise(() => {})\nconst port = Number(process.argv.find(arg => arg.startsWith('--port='))?.split('=')[1])\nif (${JSON.stringify(options.occupyRequestedPort ?? false)}) startOpenCodeHttpFixture({ ...serverOptions, port })\nlet fixture\nif (port === 0) {\n  try { fixture = startOpenCodeHttpFixture({ ...serverOptions, port: 4096 }) } catch { fixture = startOpenCodeHttpFixture(serverOptions) }\n} else { fixture = startOpenCodeHttpFixture({ ...serverOptions, port }) }\nappendFileSync(${JSON.stringify(marker)}, JSON.stringify({ url: fixture.url, pid: process.pid }) + '\\n')\nif (!${JSON.stringify(options.holdReadiness ?? false)}) console.log('OpenCode v2 server listening on ' + (${JSON.stringify(options.announcedUrl ?? null)} ?? fixture.url))\n`,
    { mode: 0o755 },
  )
  const wrapperPath = path.join(root, 'opencode-wrapper')
  if (options.wrapper)
    await writeFile(wrapperPath, wrapperScript(options.wrapper, binaryPath, marker), {
      mode: 0o755,
    })
  const waiter = createMarkerWaiter(root, marker)
  return {
    root,
    binaryPath: options.wrapper ? wrapperPath : binaryPath,
    marker,
    waitForCalls: waiter.waitForCalls,
    close: async () => {
      waiter.abortAll()
      const text = await readFile(marker, 'utf8').catch(() => '')
      for (const line of text.trim().split('\n').filter(Boolean)) {
        const entry = JSON.parse(line)
        for (const pid of [entry.pid, entry.wrapperPid, entry.childPid]) {
          if (typeof pid !== 'number') continue
          const command = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')
          if (!command.includes(root)) continue
          try {
            process.kill(pid, 'SIGKILL')
          } catch {}
        }
      }
      await rm(root, { recursive: true, force: true })
    },
  }
}
