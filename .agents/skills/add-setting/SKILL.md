---
name: add-setting
description: Add, change, move or remove a user setting in corral's Settings page — the Rust field, the TypeScript type, the form row, search, tests and the visual check. Use for any change to settings.json fields or the Settings UI.
---

# Adding or changing a setting

A setting travels through six places. Missing one is the usual bug: the field
shows but never saves, saves but resets on restart, or is dropped by the
backend without an error. Do every step, in order.

Read `DESIGN.md` (tokens, spacing, radii) and `THEME.md` (copy rules) before
writing UI or copy. Settings follows both strictly.

## 0. Decide what kind of setting it is

- **A user preference shown on the Settings page** — follow every step below.
- **Persisted UI state** (a width, a collapsed flag, an order) — steps 1–3
  only. It is saved by the component that owns it, never shown as a row.
- **A secret** (API key, token, password) — **stop**. Secrets never go on
  `Settings`. They go through `corral_core::secret`
  (`secret::set/get/clear`), and the form only learns whether one exists. See
  "Credential storage" in `AGENTS.md` and `rules/rs-settings-credential-field.yml`
  (which will flag a credential-shaped field). Follow the Linear key
  (`linear_api_key` / `linear_api_key_set`, `#[serde(skip)]`) as the pattern.

## 1. Rust: `crates/corral-core/src/settings.rs`

- Add the field to `pub struct Settings` with a `///` doc comment saying what
  it does and what an empty or zero value means.
- Add its default to `impl Default for Settings`. The struct is
  `#[serde(default)]`, so an older `settings.json` without the field loads
  with this value. Pick the **conservative** default: anything that ends a
  process, spends money, or bypasses a safety prompt is off by default.
- Platform-specific defaults go behind `#[cfg(target_os = "macos")]` (see
  `harness.rs`/`diagnostics.rs`'s `inhibitor_binary` for the pattern).
- The field must exist here **even if only the frontend reads it**
  (`sound_choice` is like this). `save_settings` deserializes the webview's
  payload into this struct, and serde drops unknown keys without an error, so
  a frontend-only field would silently never save.
- Add tests in `settings::tests`: missing-field deserializes to the default
  (see `deserializes_missing_new_fields_to_defaults`), and a non-default value
  round-trips (`save_then_load_round_trips_a_non_default_settings`).
- If the backend or CLI acts on it, read it where it is used (e.g.
  `onboarding.rs` for session prompts, `crates/corral-cli/src/main.rs` for the
  CLI) — not cached at startup, since `save_settings` can change it at any
  time.

## 2. TypeScript type: `src/types.ts`

Add the field to `interface Settings` with the same name (snake_case, matching
serde) and a `/** */` comment. Keep the types aligned with Rust: `u16`/`u32`
→ `number`, `String` → `string`.

## 3. Store default: `src/store.ts`

Add it to `DEFAULT_SETTINGS` with the same default as Rust. If they disagree,
the first open of Settings shows an unsaved change.

## 4. The form: `src/components/SettingsForm.tsx`

### Draft state and save

- Add `const [x, setX] = useState(initial.x)` beside the other fields.
  Number fields keep the **string** the user typed
  (`useState(String(initial.x))`) and parse in `draftFields()`.
- Add it to `draftFields()`. That function is the single definition of what
  Save writes **and** of "unsaved changes", so a field missing from it never
  saves and never shows as dirty.
- Validate numbers in `draftFields()`: if the parsed value is not finite or is
  out of range, keep `current.x` (see `scrollback_kb`, `diff_font_size`,
  `idle_timeout_minutes`). Round to whole numbers if the Rust type is an
  integer — a fractional value fails the whole `save_settings` call.
- Don't trim or normalize text values unless that's the point of the setting.
  A stored value that gets rewritten on open reads as an unsaved edit.

### The section

Pick the section by **subject**, not by how often it's used. The sections are
`SETTINGS_SECTIONS` in `src/lib/settings-search.ts`:
General, Agent, Notifications, Workflow, Power, Integrations,
Diagnostics. Add a new section only if none fits; it then needs an entry in
`SETTINGS_SECTIONS`, a `<section id="settings-section-<id>">` with an `<h3>`
above its card, and a test that the nav link points at it.

### The row: always `<SettingsField>`

```tsx
<SettingsField
  group="agent"                       // the section id it sits in
  label="Scrollback"                  // short name: 1–3 words, a noun
  hint="Terminal output kept per session for re-attach."  // one line
  keywords="buffer history lines memory"  // words users search that aren't in the label
  note={warning && <p className="warn">…</p>}  // optional, see below
>
  {/* the control */}
</SettingsField>
```

- **`label`** is a short name ("Delete branch with worktree"), never a full
  sentence ("Tick 'Also delete branch' by default when…"). It is also the
  control's accessible name.
- **`hint`** is one line under the label. Say what it does or what blank
  means. Not a paragraph.
- **`note`** is for warnings and errors only. It renders in its own grid row
  under the label so the control never moves when it appears. Show it only
  when it applies (the skip-permissions warning appears only while the box is
  checked). Never put a warning inside `hint`.
- **`keywords`**: search matches `label` + `keywords` only, not the hint. Add
  the words someone would type to find it ("sleep" for the caffeinate toggle).

### The control, by type

The control column is a fixed `var(--settings-control-col)` (280px). Never
hard-code that width.

| Control | Markup | Placement |
|---|---|---|
| Text input | bare `<input>` as the first child | fills the column |
| Command or path | `<input className="settings-mono">` | fills the column, monospace |
| Select | bare `<select>` | fills the column |
| Checkbox | bare `<input type="checkbox">` | right edge of the column |
| Number with a unit | `<div className={clsx(styles.inlineFields, styles.inlineFieldsStart)}>` → `<label className={styles.inlineField}>` → `<input type="number" aria-label="…">` + `<span className={styles.unit}>KB</span>` | starts at the column's left edge |
| Long text | `<textarea>` | row switches to one column, full width |

- The first `<input>`/`<select>`/`<textarea>` child is automatically named by
  `label`. Anything nested deeper (number fields inside `inlineFields`) needs
  its own `aria-label` — otherwise a screen reader announces "Terminal px".
- Use the shared `<Button>` component and lucide icons only. No new CSS
  colors, radii or shadows — tokens from `DESIGN.md`.
- A setting that only applies in some configurations is **hidden** when it
  doesn't apply (`{harness === "opencode2" && (<SettingsField …>)}`), not
  shown disabled. Its draft value is still written so switching back keeps it.

### Copy rules (from `THEME.md`)

- No em-dashes in any setting copy.
- Short and plain. No "please", no "we", no exclamation marks.
- Settings chrome stays neutral: Buck's voice is for toasts and empty states,
  not labels and hints.
- Code-like values in hints go in `<code>` (they're styled to sit on the text
  baseline).

## 5. Tests: `src/components/SettingsPanel.test.tsx`

Add at least:

- The row renders under its section: `getByLabelText("<label>")` is present.
- Search finds it by a keyword that isn't in the label.
- Saving writes it: change the control, click Save, and assert the store (or
  the `save_settings` mock's payload) has the new value. Use
  `mockInvoke({ save_settings: async () => undefined })`.
- For number fields: an out-of-range value keeps the stored value.
- If it has a `note`: the note appears only in the state it describes.
- If it's conditional: hidden in the other configuration.

jsdom has no layout, so `scrollTo` is stubbed in `beforeEach`; don't assert
positions.

## 6. Check it

Run all of these. All must pass:

```sh
pnpm test                         # vitest
pnpm exec tsc --noEmit -p .
just frontend-lint                # biome check + lint
just test                         # Rust + vitest
just lint                         # clippy and convention rules
```

Then **look at it**. Open Settings in the running app (`pnpm tauri dev`) and
check, against the rows around it:

- Label and hint are each one line at the default window width.
- The control lines up with the controls above and below it (same left edge
  for inputs and number fields, same right edge for checkboxes).
- A `note`, if any, appears and disappears without moving the control.
- Search for one of the keywords: the row shows, with its section heading.
- Save, quit, relaunch: the value is still there.

If you can't run the app, say so in your summary rather than claiming it looks
right.

## Removing or renaming a setting

- **Remove**: delete it from all six places. Leave the Rust field out
  entirely — serde ignores the stale key in existing `settings.json` files.
- **Rename the key**: avoid it. If you must, add `#[serde(alias = "old_name")]`
  on the Rust field so existing settings files still load, and keep the alias.
- **Rename only the label**: change `label`, add the old wording to
  `keywords` so people searching the old name still find it, and update tests
  that query by label.
