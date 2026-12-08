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
  # `xterm-fit.tsx` -> `rules/ts-xterm-fit-needs-box-model.yml`. Requiring
  # exactly one also catches a fixture whose rule was renamed or deleted.
  base="$(basename "$fixture" | sed -E 's/\.[^.]+$//')"
  mapfile -t matches < <(grep -l "^id: .*${base}" rules/*.yml)
  if [ "${#matches[@]}" -ne 1 ]; then
    echo "FAIL $name: expected one rule whose id contains '$base', found ${#matches[@]}" >&2
    status=1
    continue
  fi
  rule="${matches[0]}"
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
