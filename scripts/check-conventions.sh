#!/usr/bin/env bash
#
# Anti-vacuity check for the ast-grep convention rules in rules/.
#
# `just conventions-test` proves each rule still matches what its *fixture*
# claims. It cannot prove a rule still matches *this codebase*, and a rule that
# has drifted off the tree matches nothing — which looks exactly like a clean
# tree. Each rule declares its evidence in a header line:
#
#   SG-COVERS: <path> | <literal> | <glob|0>
#
#     <path>     a file that must exist
#     <literal>  text that file must still contain — the anchor the rule is
#                written against (a fn name, an attribute, a class utility)
#     <glob>|N   scanning <glob> with this rule must report >= 1 hit, or
#                exactly N on the whole tree (`0` for a rule that is *supposed*
#                to be silent on its own source; any other number for a rule
#                whose current hits are audited exceptions, each explained in
#                the rule's header)
#
# A rule without an `SG-COVERS:` line must report at least one hit somewhere in
# the scanned paths.
#
# Usage: scripts/check-conventions.sh   (also run by `just lint`)

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

if ! command -v ast-grep >/dev/null 2>&1; then
  echo "error: ast-grep is not installed (see rules/README.md)" >&2
  exit 2
fi

SCAN_PATHS=(crates src-tauri/src src)
fail=0

# ast-grep exit codes (measured on 0.51): 0 = nothing reported, 1 = reported
# something, 8 = the rule file itself is broken. Note 0 and "clean" are the
# same code, which is exactly why this script exists.
hit_count() {  # hit_count <rule> <path...>; sets LAST_STATUS; prints the count
  local out status
  set +e
  out="$(ast-grep scan --rule "$1" --json=stream "${@:2}" 2>/dev/null)"
  status=$?
  set -e
  LAST_STATUS=$status
  if [ -n "$out" ]; then
    printf '%s\n' "$out" | wc -l | tr -d ' '
  else
    echo 0
  fi
}

fail_rule() {  # fail_rule <name> <message...>
  local name="$1"
  shift
  printf 'error: %s.yml: %s\n' "$name" "$*" >&2
  fail=1
}

trim() { printf '%s' "$1" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'; }

scan_rule_for_status() {  # sets LAST_STATUS from ast-grep's exit code
  set +e
  ast-grep scan --rule "$1" --json=stream "${SCAN_PATHS[@]}" >/dev/null 2>&1
  LAST_STATUS=$?
  set -e
}

for rule in rules/*.yml; do
  name="$(basename "$rule" .yml)"
  covers="$(sed -n 's/^# *SG-COVERS: *//p' "$rule" | head -1)"
  # The subshell of a `$( )` cannot set a variable for us, so this runs in two
  # steps: the "is the rule parseable" scan drives LAST_STATUS directly.
  scan_rule_for_status "$rule"
  hits="$(hit_count "$rule" "${SCAN_PATHS[@]}")"

  # A broken rule reports nothing, so every later check would pass vacuously.
  case "$LAST_STATUS" in
    0 | 1) ;;
    8)
      fail_rule "$name" "not a valid ast-grep rule"
      continue
      ;;
    *)
      fail_rule "$name" "failed to run (ast-grep exit $LAST_STATUS)"
      continue
      ;;
  esac

  if [ -z "$covers" ]; then
    if [ "$hits" -eq 0 ]; then
      fail_rule "$name" "reports nothing in ${SCAN_PATHS[*]} and has no" \
        "SG-COVERS line — it has drifted off the code (see rules/README.md)"
    fi
    continue
  fi

  IFS='|' read -r path literal expect <<< "$covers"
  path="$(trim "$path")"
  literal="$(trim "$literal")"
  expect="$(trim "$expect")"

  if [ ! -f "$path" ]; then
    fail_rule "$name" "SG-COVERS path $path does not exist"
    continue
  fi
  if [ -n "$literal" ] && ! grep -qF -- "$literal" "$path"; then
    fail_rule "$name" "'$literal' is no longer in $path — the rule's anchor moved"
    continue
  fi

  case "$expect" in
    "")
      # A literal alone is the evidence; nothing more to assert.
      ;;
    0)
      if [ "$hits" -ne 0 ]; then
        fail_rule "$name" "reports $hits hit(s) on the real tree; SG-COVERS pins 0"
      fi
      ;;
    *)
      # A count: how many hits the real tree is expected to have. This is the
      # evidence for a rule that deliberately matches some audited exceptions
      # (each documented in the rule's header), where "0 or 1" would accept a
      # new, unreviewed one silently.
      case "$expect" in
        *[!0-9]*)
          fail_rule "$name" "SG-COVERS expects \"$expect\" — not a count, a" \
            "path, or 0 (see rules/README.md)"
          ;;
        *)
          if [ "$hits" -ne "$expect" ]; then
            fail_rule "$name" "reports $hits hit(s) on the real tree; SG-COVERS" \
              "pins exactly $expect — an audited exception was added or removed"
          fi
          ;;
      esac
      ;;
  esac
done

exit "$fail"
