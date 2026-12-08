# Dynamic Class System: Race Registry, Racial Evolutions & Transformations

This document records all schema, registry, parser, engine, compiler, prompt, memo, combat, runtime, and UI changes added for the opt-in **Race & Species Registry**, **Racial Evolutions**, and **Transformations & Alternate Forms** extension. It serves as both repository documentation and a porting reference for sibling projects sharing a similar class/skill registry architecture.

---

## 1. Motivation & Design Overview

In fantasy campaigns, racial traits and skills are often buried in character cards or lorebooks, leading to two failure modes:
- Racial abilities are forgotten or omitted in combat and narration.
- Two characters of the same species (PC, companion, NPC, enemy) receive inconsistent racial abilities.

This extension solves both by compiling **one canonical Race Card per species** into `registry.races` (mirrored to `<prefix>_Skills` alongside `registry.classes` and `registry.forms`), applying innate + awakened racial skills deterministically across `{{user}}`, companions, GM context, and Tactical/Traditional combat, and layering two strictly opt-in fantasy progression systems on top:
1. **Racial Evolutions** — permanent species upgrades (e.g., *Goblin → Hobgoblin → Oni*) with clean skill replacement and a dedicated Lineage Ambition slot.
2. **Transformations & Alternate Forms** — both **Toggleable Forms** (Additive Aspect & Full-Shift forms bridged directly into `registry.forms`) and **Forced Species Transformations** (cursed/ritual overwrites sealing the original race until reclaimed).

---

## 2. Opt-In Settings (`src/state/defaults.js`, `src/state/settings.js`, `settings.html`)

All three settings default to `false`, normalize non-booleans to `false` in `getSettings`, and persist in `CHAT_STATE_GLOBAL_UI_KEYS`:

| Setting Key | Checkbox ID | Default | Purpose |
| --- | --- | --- | --- |
| `classSystemRacesEnabled` | `#rpg_class_system_races_enabled` | `false` | Master toggle: canonical `registry.races`, innate + awakened racial skills, 3-tab Codex UI, GM & combat consistency |
| `classSystemRaceEvolutionsEnabled` | `#rpg_class_system_race_evolutions_enabled` | `false` | Sub-toggle: Racial Evolutions, `evolutionSeeds`, discovery, Lineage Ambition |
| `classSystemTransformationsEnabled` | `#rpg_class_system_transformations_enabled` | `false` | Sub-toggle: Toggleable Forms (`registry.forms`) + Forced Species Transformations & sealed-race reclaim |
| `classSystemInjectCharacterCards` | `#rpg_class_system_inject_character_cards` | `false` | Opt-in: inject selected SillyTavern character cards (`classSystemCharacterCardFilter`; active chat card only when empty) into Class, Ambition, Race, Form, and Discovery compilers |

Sub-toggles live in `#rpg_class_system_race_suboptions` and are revealed when `classSystemRacesEnabled` is checked. Lewd/corruption/transformation archetypes remain strictly gated by `classSystemAllowLewdClasses === true` (never `lewdCombatEnabled`).

---

## 3. Skill Registry & Lorebook Mirror (`skill-registry.js`, `skill-lorebook.js`)

### `registry.races` (`MAX_REGISTRY_RACES = 80`)
- Added `'race'` to allowed skill `owners` types (`character`, `class`, `race`, `form`, `system`, `enemy`).
- Canonical Race Card schema (`normalizeSkillRace`):
```js
{
  id: 'high-elf',
  name: 'High Elf',
  brief: 'Graceful arcane-attuned lineage...',
  kind: 'base' | 'evolution' | 'forced' | 'hybrid',
  parents: [],                  // prior evolution stage(s)
  lewdCompatible: false,
  traits: {
    summary: 'Keen senses, Darkvision 60ft, long-lived poise',
    affinities: ['arcane', 'light'],
    weaknesses: ['iron'],
  },
  innateSkills: [               // 1-2 passives + 1 active/utility, granted at Level 1
    { name: 'Fey Ancestry', type: 'trait', passive: true, ... },
    { name: 'Starlight Step', type: 'ability', ... },
  ],
  bonus: { type: 'skill' | 'save', target: 'Perception', value: 1 }, // clamped to +1
  awakened: {                   // 1 mid-level or narrative Bloodline Awakening skill
    minLevel: 5,
    skill: { name: 'Astral Resonance', ... },
    awakeningTrigger: 'Channel ancestral starlight in a moment of peril.',
  },
  evolutionSeeds: [             // 1-2 grounded evolution paths (used if evolutions enabled)
    { name: 'Star Elf', condition: '...', brief: '...' },
  ],
  compiled: true,
  tags: ['fey', 'arcane'],
  skillIds: ['Fey Ancestry', 'Starlight Step', 'Astral Resonance'],
  source: 'compiler' | 'fallback' | 'memo' | 'manual',
  owners: [{ type: 'character', name: 'Aria' }],
  updatedAt: 1700000000000,
}
```
- Exports: `MAX_REGISTRY_RACES`, `normalizeSkillRace`, `findSkillRace`, `upsertSkillRace`, `deleteSkillRace`.

### Enhanced `registry.forms` (`MAX_REGISTRY_FORMS = 120`)
- `normalizeSkillForm` now preserves `skills` even when `replaceSkills === false` so **Additive Aspect Forms** keep their bonus skills while **Full-Shift Forms** (`replaceSkills === true`) temporarily replace the character's normal kit.
- Added optional fields: `brief`, `condition`, `lewdCompatible`, `compiled`, `tags`, `statNotes`.
- Exported `findSkillForm` and `upsertSkillForm`.

### `<prefix>_Skills` Lorebook Mirroring (`skill-lorebook.js`)
- `mirrorSkillRegistryToLorebook` writes each compiled Race Card as `Race: <Name>` with `extensions.multihogRace`, formats readable `[CORE]` blocks (`Traits`, `Affinities`, `Weaknesses`, `Innate Skills`, `Bonus`, `Bloodline Awakening`, `Evolution Paths`, `Owners`), and prunes deleted races.
- `hydrateSkillRegistryFromLorebook` restores `multihogRace` entries back into `registry.races`.

---

## 4. Per-Character Lineage State (`class-system-constants.js`, `class-system-store.js`)

Added identically to both `{{user}}`'s root state and every `state.companions[id]` entry (so existing per-swipe snapshot rollback covers all race/form/lineage changes automatically):

```js
{
  raceId: '',
  raceName: '',
  bloodlineAwakened: false,
  raceHistory: {
    // [raceId]: { raceId, name, kind, awakened, reclaimLocked, reclaimSealedBy, reclaimReason, reclaimUnlocked, lastActiveAt }
  },
  forcedRaceArc: null,          // { raceId, raceName, priorRaceId, priorRaceName, cause, startedAt } | null
  raceRoster: {
    evolutions: [],             // [{ id, raceId, name, condition, parents, status: 'available'|'ready'|'lost', gmReady, reason, fromRaceId, addedAt }]
    transformations: [],        // [{ id, formId, name, condition, status: 'available'|'ready'|'unlocked'|'lost', gmReady, reason, replaceSkills, addedAt }]
  },
  activeFormId: '',
  activeFormName: '',
  raceAmbition: null,           // shares the Ambition schema (kind: 'evolution'|'transformation'|'reclaim_race'|'custom', steps + hidden hooks)
}
```
Constants added: `RACE_KINDS = ['base', 'evolution', 'forced', 'hybrid']`, `CLASS_RACE_DEFAULT_AWAKEN_LEVEL = 5`.

---

## 5. Annotation & Hidden Tag Grammar (`class-system-annotations.js`)

All 19 new event types support optional `[CharName]` target prefixes (`targetCharacter`, defaulting to `''` for `{{user}}`):

| Type | Canonical Syntax |
| --- | --- |
| `race_set` | `*(Race: <RaceName>)*` / `*(Species [Lyra]: <RaceName>)*` |
| `bloodline_awakened` | `*(Bloodline awakened: <RaceName> — <reason>)*` |
| `race_evolution` | `*(Race evolution: <OldRace> → <NewRace>. Reason: <...>)*` |
| `forced_race_change` | `*(Forced race change: <OldRace> → <NewRace>. Cause: <...>)*` |
| `race_reclaimed` | `*(Race reclaimed: <RaceName>. Reason: <...>)*` |
| `evolution_revealed` / `ready` / `updated` / `lost` | `*(Evolution option revealed/ready/updated/lost: <RaceName>...)*` |
| `transformation_discovered` / `unlocked` / `lost` | `*(Transformation discovered/unlocked/lost: <FormName>...)*` |
| `transformation_active` / `ended` | `*(Transformation active: <FormName>)*` / `*(Transformation ended[: <FormName>])*` |
| `lineage_ambition_set` / `cleared` / `progress` | `*(Lineage ambition progress: <Target> [<step-id>]. Milestone: <...>)*` |
| `lineage_hook` / `lineage_hook_closed` (hidden) | `<!-- Lineage hook [Name]: <Target> [<step-id>] — <lead> -->` / `<!-- Lineage hook closed ... -->` |

---

## 6. Engine, Loadout Merging & Compilers (`class-system-races.js`, `class-system-engine.js`)

### Core Race & Form Engine (`class-system-races.js`)
- **Memo & Player Card Extraction:** `extractSpeciesFromMemo(memo)`, `extractSpeciesFromPlayerCardBio(bio)`, `extractPcSpeciesFromContext(memo, settings, chatId)`, and `extractPartySpeciesFromMemo(memo)` parse `Species:`/`Race:`/`Ancestry:` lines, bold markdown or inline labels, multi-part `Name (Race, Class)` / `Name (Race / Class)` / `Name (Race - Class)` headers, `[CLASS_SYSTEM]` `Race:` fallbacks, and Lorebook Player Card `Species:` sections without misidentifying single-segment class headers (`Aria (Paladin):`).
- **Draft-First Registry Seeding:** `registerRaceDraftInRegistry(settingsOrRegistry, raceId, raceName, options)` inserts uncompiled (`compiled: false`) Draft race entries with character owners into `registry.races` immediately when a character's race is seeded or set manually, without downgrading compiled Race Cards or blocking the UI on an LLM call.
- **Race Lifecycle:** `setCharacterRace`, `awakenCharacterBloodline`, `evolveCharacterRace` (clean skill replacement — no passive stacking across stages), `applyForcedRaceChange` (seals prior race with `reclaimLocked: true`), `unlockReclaimRace`, `reclaimCharacterRace` (restores prior `awakened` state and clears `forcedRaceArc`).
- **Roster & Forms:** `upsertEvolutionOption`, `upsertTransformationOption`, `setActiveTransformationForm`, `clearActiveTransformationForm`, `evaluateRaceTransitionEligibility`.
- **Dedicated Lineage Ambition & Hidden Hook Engine:** `setLineageAmbition`, `clearLineageAmbition`, `evaluateLineageAmbitionStatus` (auto-evaluates `level`, `has_race`, `bloodline_awakened`, `mastered_count`), `advanceLineageAmbitionStep` (same stop-word-filtered `alreadyDone`/`mechanicalStep`/`unmatched` guards and auto-resolution of active step hooks), `recordLineageHook`, `closeLineageHook`, `removeLineageHook`.
- **Compile-Once LLM Compilers, Campaign Grounding, Character Cards & Fallbacks (`class-system-races.js`, `class-system-compiler.js`, `class-system-lorebooks.js`):** `compileRaceCardWithAgent`, `compileTransformationFormWithAgent`, and `discoverRaceOptionsWithAgent` automatically load matching active-chat Campaign Records via `loadCampaignRecordsForRaceCompiler` (Player Character Card bio from `settings.chatStates[chatId].playerCharacter` plus prefix-scoped `<prefix>_NPCs` and campaign books excluding `_Skills`/`_Skeleton`) with strict whole-term/owner relevance filtering and stop-word guards so unrelated species in chat do not contaminate non-standard races. When `classSystemInjectCharacterCards` is enabled, **all** Class, Ambition, Race, Form, and Discovery compilers also inject selected SillyTavern character cards via `loadClassCodexCharacterCards` (defaulting to only the active chat's character card when `classSystemCharacterCardFilter` is empty, hydrating lazy-loaded shallow cards automatically via `hydrateCharacterCards`). Offline deterministic builders (`buildFallbackRaceCard`, `buildFallbackTransformationForm`, `buildFallbackRaceDiscoveries`) remain intact.

### Loadout Integration (`class-system-engine.js`)
- `computeActiveClassLoadout(state, registry, { level, racesEnabled })`:
  - Merges innate racial skills + awakened bloodline skill (when `bloodlineAwakened || level >= minLevel`) and active form skills.
  - Combines racial `+1` bonuses with class tier bonuses under the shared global bounded accuracy caps (`≤ +2` save, `≤ +3` skill).
  - **Full-Shift Form (`replaceSkills: true`):** temporarily shelves normal class/capstone/racial skills and sets `allSkills = formSkills`; reverts cleanly on `clearActiveTransformationForm`.
  - **Additive Aspect Form (`replaceSkills: false`):** retains class + racial skills and appends `formSkills`.
- `syncClassLoadoutToRegistry` registers active race Draft entries (via `registerRaceDraftInRegistry`) and tags skill owners with `{ type: 'race', name }` and `{ type: 'form', name }`.
- `applyClassSystemAnnotations` routes all 19 race/evolution/transformation/lineage annotations through `applyRaceSystemAnnotation` (respecting `racesEnabled`, `evolutionsEnabled`, `transformationsEnabled`, and `[CharName]` companion targeting).

---

## 7. Prompts, Memo, Combat Consistency & Runtime

- **GM & Tracker Prompts (`class-system-prompts.js`, `memo-processor.js`):**
  - Exported opt-in `DEFAULT_RACE_SYSTEM_ADDENDUM`, `DEFAULT_RACE_EVOLUTIONS_ADDENDUM`, and `DEFAULT_TRANSFORMATIONS_ADDENDUM`.
  - Extended `buildAmbitionHookLines(ambition, subjectName, { mode: 'class' | 'lineage' })`.
  - Injects `Active Race`, `Forced Race Arc Active`, `Sealed Past Races`, `Active Transformation Form`, `Known Evolutions`, `Known Transformations`, up to 6 **Canonical World Races** in-scene (for NPC/enemy consistency), and `raceAmbition` hook sections inside `[CLASS_AMBITION_HOOK]`.
  - `buildModulesInstructionText` (`memo-processor.js`) injects opt-in `RACE REGISTRY:` guidance into `[CHARACTER]` and `[PARTY]` instructions when `classSystemEnabled && classSystemRacesEnabled` are both `true` so `Species:` lines stay populated.
- **State Memo (`class-system-memo.js`):**
  - Appends compact `Race:`, `Forced Race Arc:`, `Active Form:`, `Lineage Goal:`, `Evolutions:`, and `Transformations:` lines inside `[CLASS_SYSTEM]` (never leaking hidden hooks).
  - Exported `syncSpeciesInMemo(memo, characterName, newRaceName, isPcOrOptions)` to update `Species:`/`Race:` lines or multi-part `(Race, Class)` headers in `[CHARACTER]` / `[PARTY]` on race evolution or forced race change.
- **Tactical & Traditional Combat (`tactical-combat-agent.js`, `tactical-combat-engine.js`, `tactical-combat-settings.js`):**
  - Encounter payloads include `knownRaces` (up to 12) and `knownForms` (up to 10) right alongside `knownClasses`.
  - `applyTransform` / `revertTransform` now support Additive Aspect Forms (`replaceSkills: false` with `form.skills`), appending deduplicated form skills onto the combatant and restoring `originalSkills` cleanly on revert.
  - Skill Registry status line displays race count alongside skills, forms, and classes.
- **Runtime Hooks & Character Creation (`narrative-hooks.js`, `character-creator.js`, `index.js`):**
  - `ensureChatClassSystemState` and `initializeClassSystemForNewCharacter` auto-seed PC & companion races from memo or Player Card bio (or `fallbackRaceName`) and register Draft entries in `registry.races` immediately, mirroring active classes without blocking on LLM compilation; background `scheduleMissingClassCompilations` and Codex actions pass `chatId` and `includePlayerCard` so Campaign Records ground compiled Race Cards, Forms, and Discoveries cleanly.
  - Syncs `[CHARACTER]`/`[PARTY]` species headers on race transitions, suppresses toasts for hidden `lineage_hook` / `lineage_hook_closed` tags, and wires settings toggles (`toggle_races_enabled`, `toggle_race_evolutions_enabled`, `toggle_transformations_enabled` plus legacy short names).

---

## 8. 3-Tab Class Codex UI (`class-system-ui.js`, `style.css`)

When `classSystemRacesEnabled === true`, the Class Codex hydrates missing PC/companion race Drafts once on open (`hydrateCodexRacesOnOpen`) and renders a 3-tab bar sharing the Character Switcher (`{{user}}` | Party | NPCs), plus collapsible **Lorebook Injection** and **Character Card Injection** picker bars (mirrored in Extension Settings):
1. **`Classes`** — existing class progression, mastery track, Class Ambition, living roster, and past classes.
2. **`Lineage & Forms`** — Active Race Card (showing `Draft` badge until compiled, innate skills, traits/affinities/weaknesses, Bloodline Awakening toggle, Compile/Edit/instant Set or Change Race), Forced Race Arc banner, Lineage & Form Ambition + collapsed **Planted Hooks (Spoiler)** drawer, Racial Evolutions section, Transformations section (with Active Form banner & Shift toggle + Lorebook Discovery scan), and Lineage History / Sealed Races.
3. **`Race Encyclopedia`** — campaign-wide catalog of `registry.races` (`Draft` & `Compiled` entries, showing character membership, Compile/Edit/Delete/instant Assign) and `registry.forms` (`Additive Aspect` vs `Full-Shift` badge, Compile/Activate), plus quick "Add & Compile Race" and "Add & Compile Form" inputs.

---

## 9. File-by-File Porting Manifest

| File | Summary of Changes |
| --- | --- |
| `src/features/skill-registry/skill-registry.js` | `registry.races`, `MAX_REGISTRY_RACES`, `'race'` owner type, `normalizeSkillRace`/`find`/`upsert`/`delete`, additive `normalizeSkillForm`, `findSkillForm`/`upsertSkillForm` |
| `src/features/skill-registry/skill-lorebook.js` | Mirror, prune, and hydrate `registry.races` (`multihogRace`) in `<prefix>_Skills` |
| `src/features/class-system/class-system-constants.js` | `RACE_KINDS`, `CLASS_RACE_DEFAULT_AWAKEN_LEVEL` |
| `src/features/class-system/class-system-store.js` | Per-character race, bloodline, `raceHistory`, `forcedRaceArc`, `raceRoster`, `activeForm*`, `raceAmbition` on PC & companions |
| `src/features/class-system/class-system-lorebooks.js` | `loadCampaignRecordsForRaceCompiler` (Player Card bio + prefix-scoped `<prefix>_NPCs` / campaign lorebooks with anti-contamination scoring) and `getAvailableCharacterCards` / `summarizeClassCharacterCardSelection` / `loadClassCodexCharacterCards` (hydrated selectable ST character cards) |
| `src/features/class-system/class-system-compiler.js` | Injects selected character cards (`characterCards`) into Class Card, Ambition Checklist, and Class Discovery compilers and returns `characterCardsUsed` |
| `src/features/class-system/class-system-races.js` | **New module:** memo & Player Card species extraction (`extractSpeciesFromPlayerCardBio`, `extractPcSpeciesFromContext`), `registerRaceDraftInRegistry`, Race/Evolution/Transformation/Forced-Race/Lineage-Ambition engine, loadout computation, Campaign Records + Lorebook + Character Card grounded LLM Race/Form/Discovery compilers + fallbacks |
| `src/features/class-system/class-system-annotations.js` | 19 race/evolution/transformation/lineage annotation & hidden HTML hook parsers (`[CharName]` + `[step-id]`) |
| `src/features/class-system/class-system-engine.js` | Merges race/form loadouts & bounded caps, registers active race Draft in `syncClassLoadoutToRegistry`, supports Full-Shift shelving, delegates race annotations |
| `src/features/class-system/class-system-prompts.js` | 3 opt-in addenda, `lineage` mode in `buildAmbitionHookLines`, Canonical World Races & active race/form context, `characterCards` compiler prompt guidance |
| `src/features/class-system/class-system-memo.js` | Compact race/form/lineage lines in `[CLASS_SYSTEM]`, `syncSpeciesInMemo` |
| `memo-processor.js`, `character-creator.js` | Opt-in `RACE REGISTRY:` prompt hint in `[CHARACTER]`/`[PARTY]` instructions; PC race + Draft registry seeding in `initializeClassSystemForNewCharacter` |
| `src/features/class-system/class-system-ui.js`, `style.css` | 3-tab Codex (`Classes` / `Lineage & Forms` / `Race Encyclopedia`), instant Draft-first Set/Assign Race, on-open race hydration, Draft badge, Character Card Injection picker & Settings checklist, Campaign Record / Lorebook / Character Card source status notes, settings checkboxes & sub-options |
| `src/features/tactical-combat/tactical-combat-agent.js`, `tactical-combat-engine.js`, `tactical-combat-settings.js` | `knownRaces`/`knownForms` combat context, additive form skill append/revert, registry status race count |
| `src/state/defaults.js`, `src/state/settings.js`, `settings.html` | Race/Evolution/Transformation toggles plus `classSystemInjectCharacterCards` & `classSystemCharacterCardFilter` settings & UI controls |
| `narrative-hooks.js`, `index.js` | Memo/Player-Card species auto-seed + Draft registration, background Race/Form compilation with Campaign Records grounding, species sync, toast suppression/prefixing, `toggle_*_enabled` handlers |
| `tests/class-system-races.test.js`, `tests/class-system.test.js`, `tests/character-creator-class-init.test.js`, `tests/settings-migration-combat-class.test.js`, `tests/skill-registry.test.js`, `tests/skill-registry-lorebook.test.js` | Unit, Codex interactive UI, and integration coverage across all new capabilities and per-swipe rollback |
