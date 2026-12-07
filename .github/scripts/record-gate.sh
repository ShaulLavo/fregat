#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 3 ] || [ -z "$1" ] || [ "$2" != "--" ]; then
  echo "Usage: record-gate.sh <gate-name> -- <command...>" >&2
  exit 2
fi

gate="$1"
shift 2

now_ms() {
  local ts
  ts=$(date +%s%3N 2>/dev/null || true)
  if [[ "$ts" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$ts"
  else
    printf '%s000\n' "$(date +%s)"
  fi
}

log=$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/record-gate.XXXXXX.log")
excerpt=$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/record-gate-excerpt.XXXXXX.log")
trap 'rm -f "$log" "$excerpt"' EXIT

start_ms=$(now_ms)
set +e
"$@" 2>&1 | tee "$log"
exit_code=${PIPESTATUS[0]}
set -e
end_ms=$(now_ms)

duration_ms=$((end_ms - start_ms))
if [ "$duration_ms" -lt 0 ]; then
  duration_ms=0
fi

standards_bin="${STANDARDS_BIN:-node_modules/.bin/standards}"
if [ -n "${STANDARDS_REPORT_DIR:-}" ] && [ -x "$standards_bin" ]; then
  if [ "$exit_code" -eq 0 ]; then
    status="pass"
  elif [ "$exit_code" -eq 1 ]; then
    status="findings"
  else
    status="failed"
  fi

  last_line=$(awk '
    {
      gsub(/\033\[[0-9;]*[A-Za-z]/, "")
      sub(/^[[:space:]]+/, "")
      sub(/[[:space:]]+$/, "")
    }
    length($0) > 0 && substr($0, 1, 2) != "$ " { line = $0 }
    END { print line }
  ' "$log")

  if [ "$exit_code" -eq 0 ]; then
    summary="${last_line:-passed}"
  elif [ -n "$last_line" ]; then
    summary="exit ${exit_code}: ${last_line}"
  else
    summary="exit ${exit_code}"
  fi

  record_args=(
    report record
    --gate "$gate"
    --status "$status"
    --summary "$summary"
    --duration-ms "$duration_ms"
    --exit-code "$exit_code"
  )

  if [ "$exit_code" -ne 0 ] && [ -s "$log" ]; then
    tail -n 30 "$log" > "$excerpt"
    if [ -s "$excerpt" ]; then
      record_args+=(--excerpt-file "$excerpt")
    fi
  fi

  if ! "$standards_bin" "${record_args[@]}"; then
    echo "::warning::standards report record failed for gate ${gate}" >&2
  fi
fi

exit "$exit_code"
