import { randomUUID } from 'node:crypto'
import { writeFileSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'

const POSIX_REPORTER = String.raw`
__fregat_report_directory() (
  command_status=$?
  LC_ALL=C
  remaining=$PWD
  escaped=''
  while [ -n "$remaining" ]; do
    rest=\${remaining#?}
    byte=\${remaining%"$rest"}
    remaining=$rest
    case "$byte" in
      [a-zA-Z0-9._~/-]) escaped=$escaped$byte ;;
      *) escaped=$escaped$(command printf '%%%02X' "'$byte") ;;
    esac
  done
  command printf '\033]7;file://%s\007' "$escaped" > /dev/tty
  exit "$command_status"
)
`.replaceAll('\\${', '${')

const POSIX_DIRECTORY_CHANGE = String.raw`
cd() {
  command cd "$@" || return
  __fregat_report_directory
}
`

const BASH_STARTUP =
  POSIX_REPORTER +
  POSIX_DIRECTORY_CHANGE +
  String.raw`
if [[ -r ~/.bashrc ]]; then
  . ~/.bashrc
fi
__fregat_reported_directory=$PWD
__fregat_observe_directory() {
  local command_status=$?
  if [[ "$PWD" != "$__fregat_reported_directory" ]]; then
    __fregat_reported_directory=$PWD
    __fregat_report_directory
  fi
  return "$command_status"
}
__fregat_chain_debug() {
  if [[ -n "$1" ]]; then
    builtin trap '__fregat_observe_directory'$'\n'"$1" DEBUG
  fi
}
if ! shopt -q extdebug; then
  __fregat_debug=$(builtin trap -p DEBUG)
  if [[ -z "$__fregat_debug" ]]; then
    builtin trap '__fregat_observe_directory' DEBUG
  elif [[ "$__fregat_debug" == 'trap -- '* ]]; then
    # Bash quotes the existing action as a shell argument in trap -p output.
    builtin eval "__fregat_chain_debug \${__fregat_debug#trap -- }"
  fi
  unset __fregat_debug
fi

if [[ $(builtin declare -p PROMPT_COMMAND 2>/dev/null) == 'declare -a '* ]]; then
  PROMPT_COMMAND=(__fregat_report_directory "\${PROMPT_COMMAND[@]}")
else
  PROMPT_COMMAND=$'__fregat_report_directory\n'"\${PROMPT_COMMAND-}"
fi
`.replaceAll('\\${', '${')

const SH_STARTUP =
  POSIX_REPORTER +
  POSIX_DIRECTORY_CHANGE +
  String.raw`
unset ENV
PS1='$(__fregat_report_directory)'"\${PS1-}"
`.replaceAll('\\${', '${')

const ZSH_STARTUP =
  POSIX_REPORTER +
  String.raw`
if [ "\${_FREGAT_ORIGINAL_ZDOTDIR+x}" ]; then
  export ZDOTDIR=$_FREGAT_ORIGINAL_ZDOTDIR
  unset _FREGAT_ORIGINAL_ZDOTDIR
else
  unset ZDOTDIR
fi
if [ -r "\${ZDOTDIR-$HOME}/.zshenv" ]; then . "\${ZDOTDIR-$HOME}/.zshenv"; fi
if [[ -o interactive ]]; then
  __fregat_zsh_report_directory() {
    __fregat_report_directory
    return 0
  }
  chpwd_functions+=(__fregat_zsh_report_directory)
  precmd_functions+=(__fregat_zsh_report_directory)
fi
`.replaceAll('\\${', '${')

const FISH_STARTUP = String.raw`
function __fregat_report_directory --on-variable PWD --on-event fish_prompt
  set -l escaped (string escape --style=url -- "$PWD" | string replace -ai '%2F' '/')
  printf '\033]7;file://%s\007' "$escaped" > /dev/tty
end
__fregat_report_directory
`

type ShellLaunch = {
  readonly command: readonly [string, ...string[]]
  readonly env: Readonly<Record<string, string>>
}

export function shellLaunchWithDirectoryReports(
  launch: ShellLaunch,
  directory: string,
): ShellLaunch {
  const [program, ...args] = launch.command
  if (args.length > 0) return launch
  switch (path.basename(program)) {
    case 'bash': {
      const startup = path.join(directory, 'bashrc')
      installStartup(startup, BASH_STARTUP)
      return { ...launch, command: [program, '--rcfile', startup] }
    }
    case 'sh':
    case 'dash': {
      if (launch.env.ENV) return launch
      const startup = path.join(directory, 'shrc')
      installStartup(startup, SH_STARTUP)
      return { ...launch, env: { ...launch.env, ENV: startup } }
    }
    case 'zsh':
      installStartup(path.join(directory, '.zshenv'), ZSH_STARTUP)
      return { ...launch, env: zshStartupEnvironment(launch.env, directory) }
    case 'fish':
      return { ...launch, command: [program, '--init-command', FISH_STARTUP] }
    default:
      return launch
  }
}

function zshStartupEnvironment(env: ShellLaunch['env'], directory: string) {
  const configured: Record<string, string> = { ...env, ZDOTDIR: directory }
  delete configured._FREGAT_ORIGINAL_ZDOTDIR
  if (env.ZDOTDIR !== undefined) configured._FREGAT_ORIGINAL_ZDOTDIR = env.ZDOTDIR
  return configured
}

function installStartup(startup: string, contents: string) {
  const pending = `${startup}.${randomUUID()}`
  try {
    writeFileSync(pending, contents, { flag: 'wx', mode: 0o600 })
    renameSync(pending, startup)
  } finally {
    rmSync(pending, { force: true })
  }
}
