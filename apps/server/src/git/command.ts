import type { GitCommandResult } from './types'

/**
 * Starts writing `input` and closes stdin without waiting for the flush: a child
 * can stop reading input until its output is read, so the caller reads output
 * meanwhile. A failed write surfaces as the child's exit status and stderr.
 */
export function writeProcessInput(stdin: Bun.FileSink | undefined, input: string) {
  if (!stdin) return

  Promise.all([stdin.write(input), stdin.end()]).catch(() => {})
}

export function commandOutput(result: GitCommandResult) {
  const output = `${result.stdout}${result.stderr}`.trim()
  return output || 'ok'
}

export function gitErrorMessage(result: GitCommandResult) {
  const message = `${result.stderr}${result.stdout}`.trim()
  return message || 'git command failed'
}
