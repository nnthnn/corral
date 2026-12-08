#!/usr/bin/env bash
#
# Run the ast-grep convention rules over rules/__fixtures__/ and assert that
# exactly the `BAD:` lines are reported (and every `GOOD:` line is not).
#
# This matters more than it looks: every one of these rules is written against
# a few quirks of ast-grep's rule language (positive-matcher requirements,
# `stopBy` not accepting a list, `$M::get(…)` matching unrelated modules,
# `string` vs `string_fragment`, the TSX parser). A regex or pattern tweak that
# quietly stops matching would otherwise leave a rule that always passes and
# looks fine.
#
# Usage: scripts/test-conventions.sh   (or `just conventions-test`)

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fixtures="$root/rules/__fixtures__"

if ! command -v ast-grep >/dev/null 2>&1; then
  echo "error: ast-grep is not installed (see rules/README.md)" >&2
  exit 2
fi

status=0

for fixture in "$fixtures"/*.rs "$fixtures"/*.tsx; do
  [ -e "$fixture" ] || continue
  name="$(basename "$fixture")"

  # Lines the fixture marks as violations.
  expected="$(grep -n -E '//\s*BAD\b' "$fixture" | cut -d: -f1 | sort -n)"
  # The rule this fixture is for: the one whose id contains the fixture's bare
  # name, e.g. `credential-inline.rs` -> `rules/rs-credential-inline.yml` and
  # `xterm-fit.tsx` -> `rules/ts-xterm-fit-with-border-box.yml`. Requiring
  # exactly one also catches a fixture whose rule was renamed or deleted.
  #
  # A plain string, not `mapfile`: that's a bash-4 builtin, and this script
  # runs under `/bin/bash` 3.2 on a Mac (Apple's last GPLv2 build) — the same
  # trap `scripts/stage-cli-sidecar.sh` documents. The count is grepped
  # separately so an empty result reads as 0 rather than a one-word string.
  base="$(basename "$fixture" | sed -E 's/\.[^.]+$//')"
  # Escaped so a `.` in a fixture name matches a literal dot, not any char.
  base_re="$(printf '%s' "$base" | sed 's/[][\\.*^$]/\\&/g')"
  matches="$(grep -l "^id: .*${base_re}" rules/*.yml || true)"
  # `|| true` only absorbs grep's exit 1 ("no match"); a real failure (exit 2,
  # unreadable rule) must still surface, so it isn't swallowed with the rest.
  found="$(printf '%s\n' "$matches" | grep -c '[^[:space:]]')" || [ $? -eq 1 ]
  if [ "$found" -ne 1 ]; then
    echo "FAIL $name: expected one rule whose id contains '$base', found $found" >&2
    status=1
    continue
  fi
  rule="$matches"
  # Lines ast-grep actually reported (JSON stream, one object per line), from
  # this fixture's own rule. Not every rule in the config: a fixture is the
  # fixture for one rule, and a line it calls GOOD for that rule may be a real
  # finding for a sibling (a `Settings` credential field is GOOD for the
  # "outside Settings" rule and BAD for its opposite).
  # `|| true`: with `--json`, a non-zero exit only means "found matches" (or
  # "found nothing and warned"), and `pipefail` would otherwise abort the loop.
  actual="$(
    { ast-grep scan --rule "$rule" --json=stream "$fixture" 2>/dev/null || true; } |
      node -e '
        const chunks = [];
        process.stdin.on("data", (c) => chunks.push(c));
        process.stdin.on("end", () => {
          const lines = new Set();
          for (const line of Buffer.concat(chunks).toString("utf8").split("\n")) {
            if (!line.trim()) continue;
            lines.add(JSON.parse(line).range.start.line + 1); // ast-grep is 0-based
          }
          console.log([...lines].sort((a, b) => a - b).join("\n"));
        });
      '
  )"

  if [ "$expected" = "$actual" ]; then
    count="$(printf '%s' "$expected" | grep -c '[0-9]' || true)"
    echo "ok   $name ($count reported, as marked)"
  else
    status=1
    echo "FAIL $name" >&2
    diff <(printf '%s\n' "$expected") <(printf '%s\n' "$actual") >&2 || true
    echo "     (expected BAD lines on the left, reported lines on the right)" >&2
  fi
done

exit "$status"
