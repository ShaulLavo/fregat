import { openSync, closeSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'

const BASH_STARTUP = String.raw`
if [[ -r ~/.bashrc ]]; then
  . ~/.bashrc
fi

__fregat_report_directory() {
  local status=$? LC_ALL=C directory=$PWD escaped='' byte index
  for ((index=0; index<\${#directory}; index++)); do
    byte=\${directory:index:1}
    case $byte in
      [a-zA-Z0-9._~/-]) escaped+=$byte ;;
      *) builtin printf -v byte '%%%02X' "'$byte"; escaped+=$byte ;;
    esac
  done
  builtin printf '\e]7;file://%s%s\a' "\${HOSTNAME}" "$escaped"
  return "$status"
}

if [[ $(builtin declare -p PROMPT_COMMAND 2>/dev/null) == 'declare -a '* ]]; then
  PROMPT_COMMAND=(__fregat_report_directory "\${PROMPT_COMMAND[@]}")
else
  PROMPT_COMMAND=$'__fregat_report_directory\n'"\${PROMPT_COMMAND-}"
fi
`.replaceAll('\\${', '${')

export function shellCommandWithDirectoryReports(
  program: string,
  args: readonly string[],
  directory: string,
): readonly [string, ...string[]] {
  if (path.basename(program) !== 'bash' || args.length > 0) return [program, ...args]
  const startup = path.join(directory, 'bashrc')
  installBashStartup(startup)
  return [program, '--rcfile', startup]
}

function installBashStartup(startup: string) {
  const pending = `${startup}.${process.pid}`
  const descriptor = openSync(pending, 'wx', 0o600)
  try {
    writeFileSync(descriptor, BASH_STARTUP)
    renameSync(pending, startup)
  } finally {
    closeSync(descriptor)
    rmSync(pending, { force: true })
  }
}
