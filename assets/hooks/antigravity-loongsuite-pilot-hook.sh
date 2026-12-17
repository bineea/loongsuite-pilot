#!/usr/bin/env bash
set -euo pipefail

# Antigravity hook entrypoint (Unix) — delegates to antigravity-hook-processor.mjs.
#
# Usage (registered in ~/.gemini/config/hooks.json by pilot HookStrategy):
#   $PILOT_DATA/hooks/antigravity-loongsuite-pilot-hook.sh <product> <subcommand>
#
# Fail-open: prints nothing to stdout for PreToolUse (never overrides
# Antigravity permission decisions) and always exits 0.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROCESSOR="$SCRIPT_DIR/antigravity-hook-processor.mjs"
PRODUCT="${1:-auto}"
SUBCOMMAND="${2:-pre-tool-use}"

if [[ "$SUBCOMMAND" != "pre-tool-use" ]]; then
  exit 0
fi

if [[ -t 0 ]] || [[ ! -f "$PROCESSOR" ]]; then
  exit 0
fi

MIN_NODE_MAJOR=18

node_is_app_bundle() {
  local resolved
  resolved="$(realpath "$1" 2>/dev/null || readlink -f "$1" 2>/dev/null || echo "$1")"
  case "$resolved" in
    /Applications/*.app/Contents/*|/System/Applications/*.app/Contents/*|"$HOME"/Applications/*.app/Contents/*)
      return 0
      ;;
  esac
  return 1
}

node_major_from_runtime_path() {
  local bin="$1" dir name
  dir="${bin%/bin/node}"
  [[ "$dir" != "$bin" ]] || return 1
  name="${dir##*/}"
  [[ "${dir%/*}" == */runtime ]] || return 1
  case "$name" in node-v[0-9]*) ;; *) return 1 ;; esac
  name="${name#node-v}"
  name="${name%%.*}"
  [[ "$name" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$name"
}

node_is_suitable() {
  local bin="$1"
  [[ -x "$bin" ]] || return 1
  local ver major
  if major="$(node_major_from_runtime_path "$bin")"; then
    (( major >= MIN_NODE_MAJOR )) || return 1
    return 0
  fi
  node_is_app_bundle "$bin" && return 1
  ver="$("$bin" --version 2>/dev/null)" || return 1
  major="${ver#v}"
  major="${major%%.*}"
  [[ "$major" =~ ^[0-9]+$ ]] && (( major >= MIN_NODE_MAJOR )) || return 1
  return 0
}

sort_version_dirs_desc() {
  if printf '' | sort -V >/dev/null 2>&1; then
    sort -rV
    return
  fi
  local d v ma mi pa
  while IFS= read -r d; do
    v="${d##*/}"; v="${v#node-v}"; v="${v#v}"
    IFS=. read -r ma mi pa <<<"$v"
    [[ "$ma" =~ ^([0-9]+) ]] && ma="${BASH_REMATCH[1]}" || ma=0
    [[ "$mi" =~ ^([0-9]+) ]] && mi="${BASH_REMATCH[1]}" || mi=0
    [[ "$pa" =~ ^([0-9]+) ]] && pa="${BASH_REMATCH[1]}" || pa=0
    printf '%04d.%04d.%04d|%s\n' "$ma" "$mi" "$pa" "$d"
  done | sort -r | cut -d'|' -f2-
}

NODE_PIN_FILE="$HOME/.loongsuite-pilot/node-bin"
NODE_BIN=""

if [[ -f "$NODE_PIN_FILE" ]]; then
  pinned="$(cat "$NODE_PIN_FILE" 2>/dev/null | tr -d '[:space:]')"
  if [[ -n "$pinned" ]] && node_is_suitable "$pinned"; then
    NODE_BIN="$pinned"
  fi
fi

if [[ -z "$NODE_BIN" ]]; then
  candidates=()
  runtime_dir="$(dirname "$NODE_PIN_FILE")/runtime"
  add_node_bin_candidates() {
    local list="$1" d
    [[ -n "$list" ]] || return 0
    while IFS= read -r d; do
      if [[ -n "$d" ]]; then candidates+=("$d/bin/node"); fi
    done <<<"$list"
  }
  add_node_bin_candidates "$(for d in "$runtime_dir"/node-v*; do [[ -d "$d" ]] && printf '%s\n' "$d"; done | sort_version_dirs_desc)"
  add_node_bin_candidates "$(for d in "$HOME/.nvm/versions/node"/*; do [[ -d "$d" ]] && printf '%s\n' "$d"; done | sort_version_dirs_desc)"
  candidates+=(
    "$HOME/.volta/bin/node"
    "$HOME/.fnm/aliases/default/bin/node"
    /opt/homebrew/bin/node
    /usr/local/bin/node
    "$HOME/.local/bin/node"
  )
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi
  for candidate in "${candidates[@]}"; do
    if node_is_suitable "$candidate"; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi

if [[ -z "$NODE_BIN" ]]; then
  exit 0
fi

"$NODE_BIN" "$PROCESSOR" "$PRODUCT" "$SUBCOMMAND" >/dev/null 2>&1 || true
exit 0
