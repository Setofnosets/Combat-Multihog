# Dynamic Class System: Ambition Hook Tracking, Checklist Guardrails & Opt-In Companion/NPC Tracking

This document records all architecture, schema, prompt, parser, engine, memo, runtime, and UI changes made to the Dynamic Class System. It is written both as project documentation and as a self-contained porting guide for sibling projects that share a similar class/ambition system.

---

## 1. Problems Addressed

1. **GM losing track of subtle ambition hooks across turns**
   - Previously, `[CLASS_AMBITION_HOOK]` only injected unmet narrative milestone labels. Leads, rumors, or breadcrumbs planted in earlier messages were never stored or re-injected, causing the model to forget subtle setups or repeatedly invent duplicate hooks for the same step.
2. **Repeated / misapplied checklist completions**
   - `advanceAmbitionStep` only searched `unmet` steps and fell back to `unmet.find(s => s.type === 'narrative') || unmet[0]` whenever token overlap missed. Re-emitting an already-completed milestone could silently mark an unrelated unmet step complete.
   - `buildClassSystemGmSection` omitted `[CLASS_AMBITION_HOOK]` completely once all narrative steps were checked off while a mechanical step (such as `Mastery 100/100`) was still pending, leaving the model seeing an `Active` ambition in the State Memo with no reminder that all narrative milestones were already done.
   - `[CLASS_AMBITION_HOOK]` did not attach explicit `[step-id]` tags or list completed (`✓`) and auto-tracked mechanical steps as off-limits.
3. **Optional Companion & NPC interaction with the Class System**
   - Companions previously had shared Class Cards compiled into `registry.classes`, but had no tracked mastery, capstones, forced class arcs, sealed classes, ambitions, or targeted GM annotations.

---

## 2. Constants & Data Model

### New Constants (`src/features/class-system/class-system-constants.js`)
```js
export const CLASS_AMBITION_MAX_HOOKS_PER_STEP = 3;
export const CLASS_AMBITION_MAX_GENERAL_HOOKS = 4;
export const CLASS_SYSTEM_MAX_COMPANIONS = 24;
export const CLASS_SYSTEM_MAX_NPC_CONTEXT = 6;
```

### Opt-In Setting (`src/state/defaults.js`, `src/state/settings.js`, `settings.html`)
- `classSystemTrackCompanions: false` (boolean, default `false`, included in `CHAT_STATE_GLOBAL_UI_KEYS` and normalized in `getSettings`).
- Settings checkbox: `#rpg_class_system_track_companions` ("Track Party Companion & NPC Classes (Opt-In)").

### Ambition Hook Schema (`src/features/class-system/class-system-store.js`)
Stored on each checklist step (`step.hooks[]`) and as a fallback on the ambition itself (`ambition.hooks[]` for unlinked leads):

```js
{
  id: 'hook-...',          // <= 60 chars
  summary: '...',          // <= 240 chars (concise lead/breadcrumb)
  status: 'active' | 'resolved' | 'closed',
  plantedAt: 1700000000000,
  updatedAt: 1700000000000,
  closedReason: '...',     // <= 200 chars (e.g. 'Milestone completed', 'Superseded by newer lead')
}
```
- Normalized via `normalizeAmbitionHook(raw, index)` and `normalizeAmbitionHookList(rawHooks, maxTotal)`.
- Preserves active hooks plus recent resolved/closed entries up to `CLASS_AMBITION_MAX_HOOKS_PER_STEP * 3` per step (`9`) and `CLASS_AMBITION_MAX_GENERAL_HOOKS * 3` (`12`) at ambition level.

### Companion / NPC State Schema (`state.companions[charId]`)
Stored inside the per-chat class system state (`settings.classSystemByChat[chatId].companions`), so existing per-swipe snapshot rollback (`captureClassSystemSnapshot`, `stampClassSystemSwipeSnapshot`, `restoreClassSystemSwipeSnapshot`) automatically covers both hidden hooks and companion/NPC state with no separate rollback store.

```js
{
  id: 'lyra',                       // slugifySkill(name)
  name: 'Lyra',                     // <= 80 chars
  role: 'party' | 'benched' | 'npc',
  paused: false,
  activeClassId: 'cleric',
  activeClassName: 'Cleric',
  mastery: 0,                       // 0..100 (auto-masters at 100)
  tier: 'novice',                   // novice | apprentice | adept | expert | mastered
  capstonePending: false,           // always false (Capstone Gate is {{user}}-only)
  history: { /* same HistoryEntry map as {{user}}, including reclaimLocked/reclaimUnlocked */ },
  roster: { promotions: [], hybrids: [], discoverables: [] },
  ambition: null,                   // exact same Ambition schema (steps + hidden hooks)
  forcedArc: null,                  // exact same ForcedArc schema
  recentEvents: [],
  lastSeenAt: 1700000000000,
  updatedAt: 1700000000000,
}
```
- Because companion state mirrors the core fields of `{{user}}`'s state, all shared engine functions (`applyMasteryDelta`, `transitionClass`, `setClassAmbition`, `clearClassAmbition`, `advanceAmbitionStep`, `recordAmbitionHook`, `closeAmbitionHook`, `evaluateAmbitionStatus`, `unlockReclaimClass`, `computeActiveClassLoadout`, `syncClassLoadoutToRegistry`) operate identically on either `state` or `state.companions[id]`.
- Capped at `CLASS_SYSTEM_MAX_COMPANIONS` (`24`), prioritizing `'party'` entries over `'benched'`/`'npc'` entries.

---

## 3. Annotation & Hidden Tag Grammar (`class-system-annotations.js`)

`parseClassSystemAnnotations(narrativeText)` scans both parenthesized spans `*(...)*` and HTML comments `<!-- ... -->`, returning all recognized events sorted by source `index`.

### Hidden HTML Comment Hook Tags (Invisible in Rendered Chat)
- **Plant / update lead:**
  - `<!-- Ambition hook: <ClassName> [<step-id>] — <concise lead summary> -->`
  - `<!-- Ambition hook [<CharName>]: <ClassName> [<step-id>] — <concise lead summary> -->`
  - Also tolerates omitted `<ClassName>` (`<!-- Ambition hook: [<step-id>] — <summary> -->`) and defensive italicized parenthesized syntax `*(Ambition hook: ...)*`.
- **Close / retire stale lead:**
  - `<!-- Ambition hook closed: <ClassName> [<step-id>] — <summary or reason> -->`
  - `<!-- Ambition hook closed [<CharName>]: <ClassName> [<step-id>] — <summary or reason> -->`
  - Also accepts `resolved`, `retired`, `expired`, `dismissed`, `dropped` in place of `closed`.
- Unrelated HTML comments (e.g. `<!-- RT_CUSTOM_LIBRARY_START -->`) are ignored.

### Step-ID Support on `Ambition progress`
- Canonical taught format:
  - `*(Ambition progress: <ClassName> [<step-id>]. Milestone: <summary>)*`
  - `*(Ambition progress [<CharName>]: <ClassName> [<step-id>]. Milestone: <summary>)*`
- Backward-compatible with `*(Ambition progress: <ClassName> [<step-id>] — <summary>)*` and legacy `*(Ambition progress: <ClassName>. Milestone: <summary>)*` (`stepId: ''`).

### Companion / NPC Target Prefix (`targetCharacter`)
- Every parsed annotation includes `targetCharacter: string` (default `''` for `{{user}}`).
- Optional `[CharName]` before `:` (or after `ambition cleared`) is supported across all class & ambition event types:
  - `*(Class mastery progress [Lyra]: Cleric +moderate — ...)*`
  - `*(Class mastery [Lyra]: Cleric. Mastery achieved)*`
  - `*(Class change [Lyra]: Cleric → Paladin. Reason: ...)*`
  - `*(Forced class change [Lady Vespera]: Mage → Thrall. Cause: ...)*`
  - `*(Class reclaimed [Lyra]: Cleric. Reason: ...)*`
  - `*(Hybrid class formed [Lyra]: Battle Cleric — combines Cleric and Warrior. Reason: ...)*`
  - `*(Ambition set [Lyra]: Paladin)*` / `*(Ambition cleared [Lyra])*` / `*(Ambition progress [Lyra]: ...)*`
  - `<!-- Ambition hook [Lyra]: ... -->` / `<!-- Ambition hook closed [Lyra]: ... -->`

---

## 4. Engine Logic (`class-system-engine.js`)

### Ambition Hook APIs
- `recordAmbitionHook(state, summary, { className?, stepId?, now? })`
  - Validates `className` against `state.ambition.targetName` / `targetClassId` (`mismatchedClass: true`).
  - Resolves target step by exact `stepId` (rejects `alreadyDone: true` and `mechanicalStep: true`), else best content-word match to an unmet narrative step, else single remaining unmet narrative step, else unlinked `state.ambition.hooks`.
  - Deduplicates against existing hooks on the target array (exact match, substring >= 12 chars, or stop-word-filtered overlap ratio >= `0.65` with >= `2` hits) by updating the existing hook in place (`deduplicated: true`).
  - Enforces max active cap (`3` per step / `4` general) by closing the oldest active hook with `closedReason: 'Superseded by newer lead'`.
- `closeAmbitionHook(state, queryOrHookId, { className?, stepId?, reason?, now? })`
  - Matches active hook by exact `id`, substring, content-word overlap, or sole active hook on a targeted step; marks `status = 'closed'`.
- `removeAmbitionHook(state, hookId, stepId = '')`
  - Hard-removes a hook (used by the Codex spoiler drawer's `Remove` button).

### Hardened Checklist Matching (`advanceAmbitionStep`)
1. Validates optional `options.className` against `state.ambition` (`mismatchedClass: true`).
2. Filters common stop words (`the`, `and`, `for`, `with`, `class`, `step`, `milestone`, `ambition`, `progress`, etc.) when computing overlap.
3. **Explicit `stepId`:**
   - If step is already `done === true` → returns `{ ok: false, alreadyDone: true }` (no fall-through).
   - If step is `type === 'mechanical'` → returns `{ ok: false, mechanicalStep: true }`.
4. **Text matching (no `stepId`):**
   - Scores ALL steps (both `done` and unmet narrative) against `label`, `completedNote`, and active `hooks` summaries (`1000` exact, `500` substring >= 6 chars, `hits * 10 + round(ratio * 10)` content overlap).
   - If `bestDoneScore > 0 && bestDoneScore >= bestUnmetScore` → returns `{ ok: false, alreadyDone: true }` (never checks off another step).
   - If `bestUnmetScore > 0` → marks `bestUnmet` done.
   - If `bestUnmetScore === 0` → falls back ONLY when `unmetNarrative.length === 1` and `bestDoneScore === 0`; if `2+` unmet narrative steps remain, returns `{ ok: false, unmatched: true }`.
5. **Auto-resolution on completion:** Whenever a step becomes `done = true` (via `advanceAmbitionStep`, `unlockReclaimClass`, or `option_ready`), all `active` hooks on that step automatically become `status = 'resolved'` (`closedReason: 'Milestone completed'`).

### Companion & NPC Helpers
- `findCompanionEntry(state, nameOrId)` — matches by slug, normalized full name, or unambiguous first name.
- `ensureCompanionEntry(state, name, { className?, role?, now? })` — creates/retrieves entry under `state.companions`, respecting `CLASS_SYSTEM_MAX_COMPANIONS` without evicting `'party'` entries.
- `syncPartyCompanionsIntoState(state, partyUnits, options)` — enrolls active `[PARTY]` members (`role: 'party'`, setting initial class only if empty so promoted/forced classes are never clobbered) and marks departed members `'benched'` while preserving all mastery, history, forced arcs, and ambitions.
- `applyPartyCombatMasteryTicks(state, outcomeSummary, options)` — awards combat mastery ticks to active non-paused `'party'` companions with `requireCapstone: false`. Respects `outcomeSummary.partyNames`: omitted = all active party companions (e.g., Narrated Combat); non-empty array = matching participants; empty array `[]` = zero companions (solo board fight).
- `applyPartyLevelUpMasteryTicks(state, newLevel, options)` — awards `+15` level-up mastery to active non-paused `'party'` companions with `requireCapstone: false`.
- `applyClassSystemAnnotations(state, text, registry, options)`:
  - Accepts `trackCompanions: boolean` and `pcName: string`.
  - Targeted annotations matching `pcName` route to `state` (`{{user}}`).
  - Targeted annotations for other names route to `state.companions` (auto-creating `role: 'npc'` if new, skipping `paused` entries, forcing `requireCapstone: false`) when `trackCompanions === true`, or return `{ ok: false, skippedCompanion: true }` when disabled so `{{user}}` is never mutated.

---

## 5. GM Prompt Architecture (`class-system-prompts.js`)

1. **`DEFAULT_CLASS_SYSTEM_GM_PROMPT`**
   - Documents `[step-id]` on `Ambition progress`, hidden `<!-- Ambition hook: ... -->` / `<!-- Ambition hook closed: ... -->` tags, and the **Ambition Hook Continuity & No Repeat Milestones** rule.
2. **`DEFAULT_CLASS_SYSTEM_COMPANIONS_ADDENDUM`**
   - Exported opt-in addendum appended ONLY when `settings.classSystemTrackCompanions === true`, documenting selective `[Name]` bracketed syntax for `[PARTY]` companions and recurring NPCs.
3. **`buildAmbitionHookLines(ambition, subjectName = '')`** (shared by `{{user}}` and companions)
   - Handles all 4 states cleanly:
     - `blocked`: alternate-route guidance.
     - `ready`: transition guidance + explicit instruction not to emit `Ambition progress` or `Ambition hook`.
     - **Mechanical-only waiting** (`unmetNarrative.length === 0 && unmetMechanical.length > 0`): explicitly reports that all narrative milestones are complete, lists done + remaining auto-tracked mechanical steps, and instructs the GM not to emit `Ambition progress` or `Ambition hook`.
     - **Unmet narrative milestones**: lists `[step-id]` labels with indented `• Active planted lead:` items underneath, plus explicit **Already completed (`✓`)** and **Auto-tracked mechanical (`○`)** off-limits sections.
4. **Relevance-Capped Companion/NPC Context in `buildClassSystemGmSection`**
   - Accepts `extraContext: { lorebookHints?, presentNames?, recentNarrative? }`.
   - When `classSystemTrackCompanions === true`:
     - Adds a compact 1-line `Party Companion Classes:` summary for active non-paused `'party'` companions.
     - Adds a compact `Tracked NPC Classes:` summary for up to `CLASS_SYSTEM_MAX_NPC_CONTEXT` (`6`) relevant non-party NPCs (present in `presentNames`, mentioned in `recentNarrative`, or having an active `forcedArc` / `ambition`).
     - Appends companion ambition hook sub-blocks inside `[CLASS_AMBITION_HOOK]` ONLY for party/relevant characters with an active pinned ambition.

---

## 6. Memo, Combat/Skill Registry & Runtime Wiring

- **Memo (`src/features/class-system/class-system-memo.js`):**
  - Hidden ambition hooks are never emitted in `[CLASS_SYSTEM]`, and inline `<!-- ... -->` comments are stripped defensively.
  - `buildClassSystemMemoBlock(state, registry, { includeCompanions })` appends a compact 1-line `Companions:` summary for active non-paused `'party'` companions.
  - `syncCompanionClassHeaderInPartyMemo(memo, companionName, newClassName)` deterministically updates `Name (OldClass)` → `Name (NewClass)` inside `[PARTY]` while preserving race prefixes (`Race / Class`), level suffixes (`, Lv 3`), bullets, and all other stat lines.
- **Runtime Hooks & Combat (`narrative-hooks.js`, `index.js`):**
  - Auto-syncs `[PARTY]` companions into `state.companions` when `classSystemTrackCompanions === true`.
  - Syncs unlocked class skills & permanent capstones of active `'party'` companions into `skillRegistry` via `syncClassLoadoutToRegistry(settings, comp, comp.name)` (shelving unmastered skills on class change).
  - Updates `[PARTY]` class headers on companion class transitions (`class_change`, `forced_class_change`, `hybrid_formed`).
  - Awards party combat mastery ticks on Narrated Combat end and `rt_combat_encounter_finished` (filtering by participating units when `detail.state.units` is present), and level-up ticks in `handleLevelUp()`.
  - Compiles missing companion Class Cards and companion Ambition checklists in background (`scheduleMissingClassCompilations`).
  - Suppresses `toastr` notifications for hidden `ambition_hook` / `ambition_hook_closed` tags and no-op/duplicate checklist events (`alreadyDone`, `unmatched`, `skippedCompanion`, `mismatchedClass`, `mechanicalStep`, `paused`); prefixes companion toasts with `<Name> — `.

---

## 7. Class Codex UI & Styles (`class-system-ui.js`, `style.css`)

- **Collapsed "Planted Hooks (Spoiler)" Drawer:**
  - Closed-by-default `<details class="rt-cs-hooks-drawer">` under Pinned Ambition showing active/resolved/closed counts, status badges, step badges, summaries, close reasons, and manual `Close` / `Remove` buttons.
- **Character Switcher Bar:**
  - Shown at the top of the Class Codex when `classSystemTrackCompanions === true` or `state.companions` has entries (`{{user}}` | Party companions | Benched/NPCs).
  - Companion view includes a role/status bar with `Pause Tracking` / `Resume Tracking` and `Remove`, reuses the active class track, promotion seeds from compiled Class Cards, forced arc / sealed class controls, and pinned ambition + spoiler hooks drawer (with `requireCapstone: false` and automatic `[PARTY]` header + Skill Registry sync on transitions).

---

## 8. File-by-File Manifest for Porting

| File | Role in This Change |
| --- | --- |
| `src/features/class-system/class-system-constants.js` | Hook caps (`3`/`4`) and companion/NPC limits (`24`/`6`) |
| `src/features/class-system/class-system-store.js` | `normalizeAmbitionHook`, `step.hooks`, `ambition.hooks`, `createEmptyCompanionClassState`, `normalizeCompanionClassState`, `state.companions` |
| `src/features/class-system/class-system-annotations.js` | HTML comment hook tags, `[step-id]` parsing, `[CharName]` target parsing across all annotation types |
| `src/features/class-system/class-system-engine.js` | Hook CRUD/dedup/capping/auto-resolve, hardened `advanceAmbitionStep`, companion sync/combat/level-up ticks, targeted annotation routing |
| `src/features/class-system/class-system-prompts.js` | Updated GM prompt, `DEFAULT_CLASS_SYSTEM_COMPANIONS_ADDENDUM`, `buildAmbitionHookLines` (4 states incl. mechanical-only), compact companion/NPC context |
| `src/features/class-system/class-system-memo.js` | Compact `Companions:` line in `[CLASS_SYSTEM]`, hidden-hook omission, `syncCompanionClassHeaderInPartyMemo` |
| `src/features/class-system/class-system-ui.js` | Collapsed spoiler hooks drawer, Character Switcher bar, companion controls, settings checkbox binding |
| `style.css` | Styles for `.rt-cs-hooks-drawer`, `.rt-cs-hook-*`, `.rt-cs-char-switcher`, `.rt-cs-companion-bar` |
| `src/state/defaults.js`, `src/state/settings.js`, `settings.html` | Opt-in `classSystemTrackCompanions` setting and checkbox |
| `narrative-hooks.js`, `index.js` | Prompt context wiring (`presentNames`, `recentNarrative`), companion sync, Skill Registry & `[PARTY]` header sync, combat/level-up party ticks, hidden-hook/duplicate toast suppression |
| `tests/class-system.test.js`, `tests/settings-migration-combat-class.test.js` | Unit & integration coverage for hooks, dedup, mechanical-only waiting, companions/NPCs, Codex markup, and per-swipe rollback |
