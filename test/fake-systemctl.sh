#!/usr/bin/env bash
# Fake systemctl for the gate test. State lives in $FAKE_STATE.
# FAKE_START_MODE=blocking|delayed ; FAKE_FAIL_START=1 makes start fail.
set -u
args=()
for a in "$@"; do
  case "$a" in
    --user|--no-ask-password|--no-pager) ;;
    *) args+=("$a") ;;
  esac
done
state_file="${FAKE_STATE:?}"
sub="${args[0]:-}"
case "$sub" in
  show)
    unit="${args[1]:-}"
    if [[ "$unit" == missing.* ]]; then
      echo "Id=$unit"
      echo "LoadState=not-found"
      exit 0
    fi
    state="$(cat "$state_file" 2>/dev/null || echo inactive)"
    echo "LoadState=loaded"
    case "$state" in
      active)
        echo "ActiveState=active"
        echo "SubState=running"
        echo "UnitFileState=enabled"
        echo "JobType="
        echo "Result=success"
        echo "ExecMainStatus=0"
        echo "MemoryCurrent=8482246912"
        ;;
      activating)
        echo "ActiveState=activating"
        echo "SubState=running"
        echo "UnitFileState=enabled"
        echo "JobType=start"
        echo "Result="
        echo "ExecMainStatus=0"
        echo "MemoryCurrent=1048576"
        ;;
      failed)
        echo "ActiveState=failed"
        echo "SubState=failed"
        echo "UnitFileState=enabled"
        echo "JobType="
        echo "Result=exit-code"
        echo "ExecMainStatus=1"
        echo "MemoryCurrent=[not set]"
        ;;
      *)
        echo "ActiveState=inactive"
        echo "SubState=dead"
        echo "UnitFileState=enabled"
        echo "JobType="
        echo "Result="
        echo "ExecMainStatus="
        echo "MemoryCurrent=[not set]"
        ;;
    esac
    ;;
  stop)
    if [[ "${args[1]:-}" == missing.* ]]; then
      echo "Failed to stop ${args[1]}: Unit ${args[1]} not loaded." >&2
      exit 5
    fi
    echo inactive > "$state_file"
    ;;
  start)
    if [[ "${args[1]:-}" == missing.* ]]; then
      echo "Failed to start ${args[1]}: Unit ${args[1]} not found." >&2
      exit 5
    fi
    if [ "${FAKE_FAIL_START:-0}" = "1" ]; then
      echo "Job for fake.service failed because the control process exited with error code." >&2
      echo failed > "$state_file"
      exit 1
    fi
    echo activating > "$state_file"
    if [ "${FAKE_START_MODE:-delayed}" = "blocking" ]; then
      sleep 3
      echo active > "$state_file"
    else
      ( sleep 4; echo active > "$state_file" ) >/dev/null 2>&1 &
    fi
    ;;
  *)
    echo "UnsupportedOperationException: $sub" >&2
    exit 1
    ;;
esac
