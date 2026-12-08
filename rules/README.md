# Convention rules

ast-grep rules for corral's own invariants — the ones that aren't about types
or formatting, so neither `cargo clippy` nor Biome can catch them. Each rule
enforces a note from `AGENTS.md`, and each guards a failure that is **silent**:
the build passes, the app runs, and something only goes wrong for some users on
some platform.

```
rules/
├── rs-credential-inline.yml           no credential fields outside Settings
├── rs-settings-credential-field.yml   no credentials in Settings / settings.json
├── ts-xterm-fit-needs-box-model.yml   xterm FitAddon parents must be content-box
└── __fixtures__/                      deliberate violations, fed to conventions-test
```

`rules/__fixtures__/` has its own `.ignore`, so ast-grep never scans it as
source. `scripts/test-conventions.sh` runs the rules against it directly and
asserts that **exactly** the lines marked `// BAD` are reported — the `GOOD:`
decoys matter just as much, since they're what catch a rule that has grown too
greedy.

## Running

```fish
just conventions         # scan the tree (the actual diagnostics)
just conventions-test    # do the rules still match what their fixtures claim?
just conventions-check   # do the rules still match *this* codebase?
```

All three are in `just lint`, and skip with a notice when ast-grep isn't
installed — CI installs nothing new. `brew install ast-grep` (or
`cargo install ast-grep`).

`scripts/check-command-registrations.sh` (`just command-registrations`) is the
fourth check and is not a rule file: it is the cross-file rule that every
`#[tauri::command]` appears in `generate_handler!`, in `build.rs`'s
`commands(&[...])`, and as an `allow-<command>` permission in
`capabilities/default.json`.

## Why `conventions-check` exists

ast-grep exit codes (measured on 0.51):

| exit | meaning |
| ---- | ------- |
| 0 | nothing reported **or** nothing matched — indistinguishable |
| 1 | at least one report |
| 8 | the rule file itself is broken |

So a rule that has drifted off the code exits 0 and looks clean. Each rule
declares its evidence in a header line, and `scripts/check-conventions.sh`
verifies it:

```
# SG-COVERS: <path> | <literal> | <count>
```

- `<path>` — a file that must exist,
- `<literal>` — text it must still contain (the anchor the rule is written
  against),
- `<count>` — how many hits the rule must report on the real tree (`0` for a
  rule that is *supposed* to be silent there; any other number for a rule whose
  current hits are audited exceptions, each explained in the rule's header).

A rule with no `SG-COVERS:` line must report at least one hit somewhere in
`crates src-tauri/src src`.

## Adding a rule

1. Write the YAML in `rules/`, starting its comment with the `AGENTS.md`
   sentence it enforces and the bug that motivated it.
2. Add an `SG-COVERS:` line saying what proves it still matches real code.
3. Add a fixture to `rules/__fixtures__/`, named so the rule's id contains its
   bare name (`rs-credential-inline` → `credential-inline.rs`,
   `ts-xterm-fit-with-border-box` → `xterm-fit.tsx`), marking offending lines
   `// BAD` and near-misses `// GOOD`. `test-conventions.sh` resolves the rule
   by that substring and fails if it finds zero or several, so a renamed or
   deleted rule can't leave a fixture vouching for nothing. The fixture is
   scanned with **its own rule only**, so a `GOOD` line that a sibling rule
   reports is fine.
4. `just conventions-test && just conventions-check` before `just conventions`.

## Quirks worth knowing

Every rule here is shaped by these; each one cost a debugging round:

- **Every top-level `any` branch needs its own positive matcher** — a `pattern`
  or `kind`. A branch that is only `not:` or only `regex:` is rejected with
  "Rule must have one positive matcher".
- **Nested `stopBy` as a list fails to parse.** `stopBy: { any: [...] }` is
  invalid; `stopBy: end` (or a single pattern) works. That forces one guard per
  branch — use YAML anchors (`&blocking` / `*blocking`) rather than repeating.
- **A pattern can't span two AST nodes.** `#[tauri::command] fn $N(…)` parses
  as two nodes and is rejected; anchor with `all` + `follows` + `has: {field:
  name}` instead.
- **Rust's `regex` crate has no lookaround**, so `\b`-style class boundaries
  need `(^|\s)` … `(\s|$)` anchors.
- **Two `regex` rules on one node are ANDed**, which is how one rule can
  require two tokens in the same string.
- **`$M::get($A)` matches any module** — anchor on `secret::…`, or the rule
  fires on unrelated `module::get(…)` calls.
- **`kind: string` does not exist in the TS grammar**; it's `string_fragment`.
  TSX and TypeScript are also different parsers — JSX attribute strings only
  have a `string_fragment` under `Tsx`.
- **`ignores:` is matched against paths under the rule's directory**, so
  `**/secret.rs` is needed; a bare `secret.rs` matches nothing and silently
  disables the exemption.
- **`files:` in `sgconfig.yml` is a global filter** and did not keep the
  fixtures out of the scan — a `.ignore` in the directory does.
