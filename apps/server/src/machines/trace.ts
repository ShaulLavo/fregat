import { appendFileSync } from 'node:fs'
import path from 'node:path'

export function recordSshCheckpoint(event: Readonly<Record<string, unknown>>) {
  const line = JSON.stringify(event)
  console.error(line)
  const directory = process.env.RUNNER_TEMP
  if (process.argv[3] !== 'verbose' || !directory) return
  // Passing test helpers consume stderr; an owned JSONL receipt preserves their checkpoints.
  appendFileSync(
    path.join(directory, 'issue582-results', 'forwarding-checkpoints.jsonl'),
    `${line}\n`,
  )
}

export function classifySshTrace(line: string): { kind: string; pid?: number } | null {
  if (/ControlPersist timeout expired/.test(line)) return { kind: 'master-expired' }
  if (/Control socket .* does not exist/.test(line)) return { kind: 'control-socket-missing' }
  if (/ControlSocket .* already exists/.test(line)) return { kind: 'control-socket-conflict' }
  if (/forwarding request failed/.test(line)) return { kind: 'forward-failed' }
  if (/Authenticated to /.test(line)) return { kind: 'authenticated' }
  if (/setting up multiplex master socket/.test(line)) return { kind: 'master-created' }
  if (/forking to background/.test(line)) return { kind: 'master-detached' }
  if (/multiplexing control connection/.test(line)) return { kind: 'mux-connected' }
  if (/auto-mux: Trying existing master/.test(line)) return { kind: 'mux-attempt' }
  const operation =
    /^debug[123]: (mux_[a-z_]+|control_persist_[a-z_]+|muxserver_listen|get_agent_identities|ssh_get_authentication_socket)(?::|\b)/.exec(
      line,
    )
  if (!operation) return null
  const pid = /\bpid[= ]([0-9]+)\b/.exec(line)
  if (!pid) return { kind: operation[1]! }
  return { kind: operation[1]!, pid: Number(pid[1]) }
}
