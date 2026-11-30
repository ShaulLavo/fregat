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
  if [[ "$PWD" != "$__fregat_reported_directory" ]]; then
    __fregat_reported_directory=$PWD
    __fregat_report_directory
  fi
  return 0
}
if [[ -z $(builtin trap -p DEBUG) ]] && ! shopt -q extdebug; then
  builtin trap '__fregat_observe_directory' DEBUG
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
if [ "\${_FREGAT_ORIGINAL_ENV+x}" ]; then
  export ENV=$_FREGAT_ORIGINAL_ENV
  unset _FREGAT_ORIGINAL_ENV
  case "$ENV" in
    '$HOME/'*) __fregat_user_env=$HOME/\${ENV#'$HOME/'} ;;
    '\${HOME}/'*) __fregat_user_env=$HOME/\${ENV#'\${HOME}/'} ;;
    *) __fregat_user_env=$ENV ;;
  esac
  if [ -r "$__fregat_user_env" ]; then . "$__fregat_user_env"; fi
  unset __fregat_user_env
else
  unset ENV
fi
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
      const startup = path.join(directory, 'shrc')
      installStartup(startup, SH_STARTUP)
      return { ...launch, env: startupEnvironment(launch.env, 'ENV', startup) }
    }
    case 'zsh':
      installStartup(path.join(directory, '.zshenv'), ZSH_STARTUP)
      return { ...launch, env: startupEnvironment(launch.env, 'ZDOTDIR', directory) }
    case 'fish':
      return { ...launch, command: [program, '--init-command', FISH_STARTUP] }
    default:
      return launch
  }
}

function startupEnvironment(env: ShellLaunch['env'], name: 'ENV' | 'ZDOTDIR', value: string) {
  const original = `_FREGAT_ORIGINAL_${name}`
  const configured = { ...env, [name]: value }
  delete configured[original]
  if (env[name] !== undefined) configured[original] = env[name]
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
