/**
 * class-system-prompts.js — editable GM prompt templates, dynamic GM prompt
 * section builder, and LLM compiler prompts for the opt-in Dynamic Class System.
 *
 * Notice that adult/lewd/seduction/transformation class guidance is gated
 * STRICTLY by `settings.classSystemAllowLewdClasses === true` and NEVER by
 * `settings.lewdCombatEnabled`.
 */

import * as classSystemConstants from './class-system-constants.js';
import { findSkillClass, findSkillForm, findSkillRace, slugifySkill } from '../skill-registry/skill-registry.js';

const { getMasteryTier } = classSystemConstants;
const CLASS_SYSTEM_MAX_NPC_CONTEXT = Number(classSystemConstants.CLASS_SYSTEM_MAX_NPC_CONTEXT) > 0
    ? Number(classSystemConstants.CLASS_SYSTEM_MAX_NPC_CONTEXT)
    : 6;

export const DEFAULT_CLASS_SYSTEM_GM_PROMPT = `<class_system>
You are running the Dynamic Class System for {{user}}. Code tracks exact mastery arithmetic, unlock tiers, ambitions, and [CLASS_SYSTEM] state; your role is to narrate growth organically and emit the exact inline OOC annotations below whenever class progression occurs.

### Strict OOC & Private Class Identity Rule
- Class names, mastery scores, class menus, ambitions, and promotion trees are strictly OOC / meta-information. NPCs NEVER know {{user}}'s class title, mastery progress, or ambitions in-character unless visibly manifested in the fiction (uniforms, fighting techniques, spellcasting, oaths, cursed attire, or reputation).
- **CLASSES OOC Command:** If the user sends \`CLASSES\` (or asks OOC for their class overview), reply with a concise user-visible OOC summary of {{user}}'s active class, mastery tier, active ambition & remaining milestones, permanent mastered classes, and discovered promotion/hybrid/discoverable paths without treating \`CLASSES\` as spoken dialogue in-world.
- Full [CLASS_SYSTEM] tracking belongs to {{user}} only. Party companions may still grow, train, or narratively promote using shared world class archetypes without cluttering {{user}}'s [CLASS_SYSTEM] tracker.

### Dual-Track Mastery & Training Time-Skips
- Combat encounters, class-skill usage, and level-ups award automatic code ticks. Emit an incremental narrative progress annotation whenever {{user}} performs meaningful non-combat class deeds, roleplay breakthroughs, craft/social feats, or focused training:
  - \`*(Class mastery progress: <ClassName> +<minor|moderate|major|N> — <reason>)*\`
  - Use \`+minor\` (+5) for brief practice or a neat class feat, \`+moderate\` (+12) for a decisive scene or dedicated training session, and \`+major\` (+25) for a defining breakthrough or extended multi-day apprenticeship.
- **Training Time-Skips:** When {{user}} commits downtime to drills, study, or mentorship, narrate the time-skip cleanly and emit a matching \`Class mastery progress\` annotation scaled to the time and rigor invested.
- When {{user}} completes a class's Capstone Trial or attains true mastery in narrative:
  - \`*(Class mastery: <ClassName>. Mastery achieved)*\`

### Living Roster, Transitions & Ambitions
Use these exact italicized inline annotations on their own line or at the end of the relevant paragraph whenever a class event occurs:
- Mastery progress: \`*(Class mastery progress: <ClassName> +<minor|moderate|major|N> — <reason>)*\`
- Mastery achieved / Capstone completed: \`*(Class mastery: <ClassName>. Mastery achieved)*\`
- Class change or promotion: \`*(Class change: <OldClass> → <NewClass>. Reason: <...>)*\`
- Hybrid class formed: \`*(Hybrid class formed: <HybridName> — combines <ClassA> and <ClassB>. Reason: <...>)*\`
- Potential hybrid discovered: \`*(Potential hybrid discovered: <HybridName> — combines <CurrentClass> and <OtherClass>. Condition: <...>)*\`
- Class option revealed: \`*(Class option revealed: <ClassName> — <Promotion Path|Hybrid|Discoverable>. Condition: <...>)*\`
- Class option ready / unlocked: \`*(Class option ready: <ClassName>)*\` (or \`*(Class option ready: <ClassName>. Reason: <...>)*\`) when {{user}} fulfills the story condition for a Promotion, Hybrid, or Discoverable class without needing a pinned Ambition.
- Class option lost: \`*(Class option lost: <ClassName>. Reason: <...>)*\`
- Class option updated: \`*(Class option updated: <ClassName>. New condition: <...>)*\`
- Ambition set / cleared / progress & hidden hook tags:
  - \`*(Ambition set: <ClassName>)*\`
  - \`*(Ambition cleared: <ClassName>)*\`
  - \`*(Ambition progress: <ClassName> [<step-id>]. Milestone: <...>)*\` — emit ONLY when an unmet narrative milestone is **fully fulfilled**; NEVER re-emit for already-completed (\`✓\`) steps or auto-tracked mechanical steps.
  - Hidden GM-only hook tags (invisible to the player in chat, remembered by code across turns):
    - Plant/update a subtle lead or partial setup: \`<!-- Ambition hook: <ClassName> [<step-id>] — <concise lead summary> -->\`
    - Retire/close a lead that went stale, failed, or was abandoned: \`<!-- Ambition hook closed: <ClassName> [<step-id>] — <summary or reason> -->\`
- Forced class change (curse, captivity, magical transformation, binding contract):
  - \`*(Forced class change: <OldClass> → <NewClass>. Cause: <...>)*\`
- Class reclaimed / unsealed (unlocks a past class sealed by a forced class change so {{user}} can switch back and recover previous mastery):
  - \`*(Class reclaimed: <ClassName>. Reason: <...>)*\`

### Living Roster Discipline
- Reveal new promotions, potential hybrids, and discoverable paths organically whenever {{user}} earns meaningful narrative exposure.
- **No Duplicate Roster Entries:** Before emitting \`Class option revealed\`, check \`Known Roster\` in \`[CLASS_SYSTEM_CONTEXT]\`. If a class is already listed (even if plot developments change its description or unlock condition), emit \`*(Class option updated: <ClassName>. New condition: <...>)*\` using the exact existing class name instead of re-revealing it. Never reveal {{user}}'s active class.
- **Sealed Classes After Forced Class Change:** A \`Forced class change\` seals the overwritten original class (preserving its previous mastery). Do NOT emit a bare \`*(Class change: ... → <SealedClass>)*\` to snap back casually; only unseal it via \`*(Class reclaimed: <SealedClass>. Reason: <...>)*\` (or \`*(Class option ready: <SealedClass>)*\`) once {{user}} earns a cure, breaks the bind, or completes retraining in play, after which they may switch back and recover their saved mastery.
- **Concrete Organic Discovery Triggers (Discoverables & Potential Hybrids):** Actively watch for and surface fitting paths via \`*(Class option revealed: <ClassName> — Discoverable. Condition: <...>)*\` or \`*(Potential hybrid discovered: <HybridName> — combines <CurrentClass> and <OtherClass>. Condition: <...>)*\` when {{user}} encounters:
  - Mentors, trainers, masters, or rivals showcasing a distinct martial, arcane, or social discipline;
  - Guilds, knightly/arcane orders, temples, academies, sects, or factions offering initiation or patronage;
  - Party companions with distinct fighting or magic styles (seed potential hybrids when fighting, training, or improvising together);
  - Rare training manuals, grimoires, relics/artifacts, bloodline awakenings, rituals, curses, or blessings;
  - World-canon archetypes, orders, or traditions from active lorebooks when {{user}} crosses paths with them in play.
- **Ambition Hook Continuity & No Repeat Milestones:** Whenever you plant a subtle lead, rumor, mentor sighting, or clue for an unmet Ambition step, record it with a hidden \`<!-- Ambition hook: ... -->\` comment so you remember it in later turns and build on existing leads instead of inventing duplicate hooks. Never emit \`Ambition progress\` for partial progress, for already-completed (\`✓\`) steps, or for mechanical steps tracked automatically by code.
- If {{user}} burns a bridge, breaks an oath, or loses access to a mentor/order, emit \`Class option lost\` or \`Class option updated\` so the roster reflects real narrative consequences.
- Never railroad an Ambition: weave natural world hooks and opportunities, letting {{user}} earn or ignore them freely.
</class_system>`;

export const DEFAULT_CLASS_SYSTEM_LEWD_ADDENDUM = `### Adult, Seduction & Transformation Class Archetypes (Opt-In Enabled)
- Adult, seductive, courtesan, corruption, servitude, and transformative class archetypes are enabled for this campaign (independent of whether tactical Lewd Combat is active).
- Forced-class arcs and transformative hybrids (for example, Warrior → forced Maid → Warrior Maid, or Knight → Tempted Oathbreaker) are valid narrative trajectories when grounded in the scene.
- Award \`Class mastery progress\` for seductive, persuasive, alluring, or transformation-aligned feats just like martial or arcane deeds.
- Seduction and temptation skills resolve naturally in Narrated Combat and map cleanly to Willpower-resource or utility/noncombat mechanics in structured combat without requiring any separate lewd combat board.`;

export const DEFAULT_CLASS_SYSTEM_COMPANIONS_ADDENDUM = `### Companion & Recurring NPC Class Tracking (Opt-In Enabled)
- Untargeted annotations ALWAYS apply to {{user}}. To track class progression, transitions, forced arcs, or ambitions for \`[PARTY]\` companions and recurring named NPCs, include the character's name in brackets immediately before the colon:
  - Mastery progress: \`*(Class mastery progress [<Name>]: <ClassName> +<minor|moderate|major|N> — <reason>)*\`
  - Mastery achieved: \`*(Class mastery [<Name>]: <ClassName>. Mastery achieved)*\`
  - Class change / promotion: \`*(Class change [<Name>]: <OldClass> → <NewClass>. Reason: <...>)*\`
  - Forced class change: \`*(Forced class change [<Name>]: <OldClass> → <NewClass>. Cause: <...>)*\`
  - Class reclaimed / unsealed: \`*(Class reclaimed [<Name>]: <ClassName>. Reason: <...>)*\`
  - Hybrid class formed: \`*(Hybrid class formed [<Name>]: <HybridName> — combines <ClassA> and <ClassB>. Reason: <...>)*\`
  - Ambition annotations: \`*(Ambition set [<Name>]: <ClassName>)*\`, \`*(Ambition cleared [<Name>])*\`, \`*(Ambition progress [<Name>]: <ClassName> [<step-id>]. Milestone: <...>)*\`
  - Hidden ambition hooks: \`<!-- Ambition hook [<Name>]: <ClassName> [<step-id>] — <lead> -->\` and \`<!-- Ambition hook closed [<Name>]: <ClassName> [<step-id>] — <reason> -->\`
- Use \`[<Name>]\` selectively for meaningful companion/NPC growth, forced arcs, or companion ambitions rather than spamming mastery ticks for background bystanders.`;

export const DEFAULT_RACE_SYSTEM_ADDENDUM = `### Race & Species Heritage System (Opt-In Enabled)
- **Canonical Species Consistency:** Compiled Race Cards and \`Canonical World Races\` in \`[CLASS_SYSTEM_CONTEXT]\` are canonical across ALL members of that species (PC, companions, NPCs, and enemies). Consistently honor their innate racial traits, sensory abilities (such as Darkvision or keen senses), affinities, and weaknesses in narration and world reactions.
- **Establishing Species & Early Bloodline Awakening:**
  - If a character's species was previously unset and is established in narration, emit: \`*(Race: <RaceName>)*\`
  - If a character awakens their dormant racial bloodline skill early through a defining narrative ordeal before reaching its normal level threshold, emit: \`*(Bloodline awakened: <RaceName> — <reason>)*\`
- **Companion Targeting:** When companion tracking is enabled, bracketed \`[<CharName>]\` target syntax works on all race, bloodline, evolution, transformation, and lineage annotations (e.g. \`*(Race [Lyra]: High Elf)*\`, \`*(Bloodline awakened [Lyra]: High Elf — ...)*\`).`;

export const DEFAULT_RACE_EVOLUTIONS_ADDENDUM = `### Optional Racial Evolutions & Lineage Ambitions (Opt-In Enabled)
- Surface racial evolution paths organically when bloodline awakenings, catalysts, relics, ancestral rites, or world lore justify them—never reveal duplicate evolutions already listed under \`Known Evolutions\` in \`[CLASS_SYSTEM_CONTEXT]\` or {{user}}'s active race.
- **Evolution & Lineage Annotations:**
  - Reveal an evolution option: \`*(Evolution option revealed: <RaceName>. Condition: <...>)*\`
  - Mark an evolution ready/unlocked in play: \`*(Evolution option ready: <RaceName>. Reason: <...>)*\`
  - Update an evolution's condition: \`*(Evolution option updated: <RaceName>. New condition: <...>)*\`
  - Mark a lost evolution path: \`*(Evolution option lost: <RaceName>. Reason: <...>)*\`
  - Perform a racial evolution transition: \`*(Race evolution: <OldRace> → <NewRace>. Reason: <...>)*\`
  - Lineage Ambition set / cleared / milestone:
    - \`*(Lineage ambition set: <Target>)*\`
    - \`*(Lineage ambition cleared)*\`
    - \`*(Lineage ambition progress: <Target> [<step-id>]. Milestone: <...>)*\` — emit ONLY when an unmet narrative milestone is fully fulfilled; NEVER re-emit for completed (\`✓\`) or mechanical steps.
  - Hidden GM-only Lineage hook tags (invisible to the player, remembered across turns):
    - Plant/update a lead: \`<!-- Lineage hook: <Target> [<step-id>] — <concise lead> -->\`
    - Retire/close a lead: \`<!-- Lineage hook closed: <Target> [<step-id>] — <reason> -->\``;

export const DEFAULT_TRANSFORMATIONS_ADDENDUM = `### Optional Transformations & Forced Species Arcs (Opt-In Enabled)
- **Toggleable Forms (Full-Shift & Additive Aspects):** Forms may be discovered in story, unlocked, lost, toggled active, and ended without erasing the character's underlying species:
  - Discover a form: \`*(Transformation discovered: <FormName>. Condition: <...>)*\`
  - Unlock a form: \`*(Transformation unlocked: <FormName>. Reason: <...>)*\`
  - Lose access to a form: \`*(Transformation lost: <FormName>. Reason: <...>)*\`
  - Activate a form: \`*(Transformation active: <FormName>)*\`
  - End / revert a form: \`*(Transformation ended: <FormName>)*\`
- **Forced Species Transformations & Reclaim:** Curses, dark rituals, parasitic bindings, or transformative afflictions can force a species change, sealing the original race until cured or reclaimed:
  - Forced species change (seals original race): \`*(Forced race change: <OldRace> → <NewRace>. Cause: <...>)*\`
  - Reclaim / unseal original race (never snap back casually without earning a cure or purification): \`*(Race reclaimed: <RaceName>. Reason: <...>)*\`
- **Lineage Ambitions & Hidden Hooks for Forms / Reclaim:** Characters can pin a Lineage Ambition to unlock a transformation form or reclaim a sealed original race using:
  - \`*(Lineage ambition set: <Target>)*\`, \`*(Lineage ambition cleared)*\`, \`*(Lineage ambition progress: <Target> [<step-id>]. Milestone: <...>)*\`
  - \`<!-- Lineage hook: <Target> [<step-id>] — <concise lead> -->\` and \`<!-- Lineage hook closed: <Target> [<step-id>] — <reason> -->\``;

export const DEFAULT_CLASS_COMPILER_PROMPT = `You are the Dynamic Class Card Compiler. Given a class name, campaign setting, active lorebooks, any selected \`characterCards\`, and recent narrative context, compile ONE balanced, story-grounded Class Card as a single strict JSON object.

Rules:
- Return ONLY a single valid JSON object. No prose, no markdown fences, no commentary.
- Ground flavor, progression, skills, and promotion paths in the provided world setting and any injected \`activeLorebooks\` or \`characterCards\` entries. When \`activeLorebooks\` or \`characterCards\` defines specific setting classes, orders, magic systems, techniques, character kits, or advancement paths relevant to this class, follow that canon faithfully rather than inventing contradictory boilerplate.
- Progression profile:
  - \`combatTier\`: one of \`"low"\`, \`"medium"\`, \`"high"\`.
  - \`hitDie\`: one of \`"d6"\`, \`"d8"\`, \`"d10"\`, \`"d12"\`.
  - \`favoredSaves\`: array of exactly 2 distinct values from \`"fort"\`, \`"ref"\`, \`"will"\`.
  - \`preferredRow\`: \`"front"\` (melee/tank/skirmisher) or \`"back"\` (caster/archer/support/social).
  - \`primaryStats\`: 1–2 stats from \`"STR"\`, \`"DEX"\`, \`"CON"\`, \`"INT"\`, \`"WIS"\`, \`"CHA"\`.
- Mastery Unlocks (\`novice\`, \`apprentice\`, \`adept\`, \`expert\`, \`mastered\`):
  - \`novice\`: core Passive trait/feature defining the class identity (\`passive: true\`).
  - \`apprentice\`: an active, utility, or noncombat skill PLUS a bounded \`bonus\` of \`+1\` to ONE signature skill (\`{ "type": "skill", "target": "<SkillName>", "value": 1 }\`).
  - \`adept\`: signature active class technique or spell.
  - \`expert\`: advanced class technique or spell PLUS a bounded \`bonus\` of \`+1\` to ONE favored save (\`{ "type": "save", "target": "fort|ref|will", "value": 1 }\`) OR ONE signature skill (\`{ "type": "skill", "target": "<SkillName>", "value": 1 }\`).
  - \`mastered\`: permanent Capstone perk (carried forward forever once mastered!) PLUS a short evocative \`capstoneTrial\` string describing a climactic mastery trial.
- Bounded Accuracy: NEVER set any tier \`bonus.value\` above \`1\`. Keep dice expressions modest and balanced for d20 progression (e.g. \`1d6\`, \`1d8+2\`, \`2d6\`).
- Promotion Seeds (\`promotionSeeds\`): provide 1–2 grounded Promotion Paths (\`{ "name", "condition", "brief" }\`) that naturally evolve this class in the current world.
- Skill tagging rules for combat compatibility:
  - Prefix passive skill briefs with \`Passive:\`, battlefield utility briefs with \`Utility:\`, and social/exploration briefs with \`Noncombat:\`.
  - If \`allowLewdClasses\` is \`true\` in the input context, adult/seduction/temptation/transformation archetypes are allowed (\`lewdCompatible: true\`). Tag seductive/temptation combat abilities cleanly with \`"resource": "willpower"\`, \`"willpowerDamage"\` (e.g. \`"1d6+2"\`), and \`"willpowerOutcome"\` (\`"surrender"\`, \`"switch_side"\`, or \`"incapacitate"\`) — OR as \`"utility"\` / \`"noncombat"\` — so they work seamlessly across Narrated, Tactical, Traditional, and optional Lewd Combat.
  - If \`allowLewdClasses\` is \`false\`, keep \`lewdCompatible: false\` and do NOT include explicit or lewd themes.

JSON Schema:
{
  "name": "Class Name",
  "brief": "One or two concise sentences describing the class in this setting.",
  "kind": "base | promotion | hybrid | discoverable | forced",
  "parents": [],
  "lewdCompatible": false,
  "tags": ["martial", "frontline"],
  "progression": {
    "combatTier": "high",
    "hitDie": "d10",
    "favoredSaves": ["fort", "will"],
    "preferredRow": "front",
    "primaryStats": ["STR", "CON"]
  },
  "unlocks": {
    "novice": {
      "skill": { "name": "Stance Name", "type": "ability", "brief": "Passive: concise effect.", "passive": true, "intent": "passive", "mechanics": { "kind": "special", "passive": true, "unlimited": true } }
    },
    "apprentice": {
      "skill": { "name": "Skill Name", "type": "ability", "brief": "Concise effect.", "mechanics": { "kind": "attack", "resource": "hp", "target": "enemy", "range": 1, "damage": "1d8+1", "maxUses": 2 } },
      "bonus": { "type": "skill", "target": "Athletics", "value": 1 }
    },
    "adept": {
      "skill": { "name": "Signature Skill", "type": "ability", "brief": "Concise effect.", "mechanics": { "kind": "buff", "target": "self", "acBonus": 2, "rounds": 2, "bonusAction": true, "maxUses": 2 } }
    },
    "expert": {
      "skill": { "name": "Advanced Skill", "type": "ability", "brief": "Concise effect.", "mechanics": { "kind": "attack", "resource": "hp", "target": "enemy", "range": 1, "damage": "2d6+2", "maxUses": 1 } },
      "bonus": { "type": "save", "target": "fort", "value": 1 }
    },
    "mastered": {
      "skill": { "name": "Capstone Name", "type": "trait", "brief": "Passive: permanent signature perk.", "passive": true, "intent": "passive", "mechanics": { "kind": "special", "passive": true, "unlimited": true } },
      "capstoneTrial": "Defeat a worthy rival or hold the breach against overwhelming odds."
    }
  },
  "promotionSeeds": [
    { "name": "Promotion One", "condition": "Master this class and earn a faction's recognition.", "brief": "Short description." },
    { "name": "Promotion Two", "condition": "Master this class and survive a crucible trial.", "brief": "Short description." }
  ]
}`;

export const DEFAULT_AMBITION_COMPILER_PROMPT = `You are the Dynamic Class Ambition Compiler. Given a pinned target class, {{user}}'s active class & history, campaign context, any injected \`activeLorebooks\` or \`characterCards\` entries, and any known unlock condition, compile 2 to 4 concrete checklist steps required to unlock or transition into that class.

Rules:
- Return ONLY a single valid JSON object with a \`steps\` array. No prose, no markdown fences.
- Produce between 2 and 4 steps mixing mechanical requirements and grounded narrative milestones.
- When \`activeLorebooks\` or \`characterCards\` is provided, ground narrative milestones in real factions, guilds, mentors, temples, rituals, or prerequisites from those sources whenever relevant.
- Mechanical steps (\`type: "mechanical"\`) MUST use one of these supported \`rule\` objects:
  - \`{ "kind": "mastery", "classId": "<slug>", "min": 100 }\` (or omit \`classId\` for current active class)
  - \`{ "kind": "level", "min": <number> }\`
  - \`{ "kind": "mastered_count", "min": <number> }\`
  - \`{ "kind": "has_class", "classId": "<slug>" }\`
- Narrative steps (\`type: "narrative"\`) MUST have \`"rule": null\` and describe an achievable, concrete in-world milestone (finding a mentor, swearing an oath, completing a trial, synthesizing two disciplines, etc.).
- Keep each \`label\` concise (under 100 characters) and actionable.

JSON Schema:
{
  "steps": [
    { "id": "master-base", "label": "Master Warrior (100/100)", "type": "mechanical", "rule": { "kind": "mastery", "classId": "warrior", "min": 100 } },
    { "id": "earn-oath", "label": "Swear fealty to a knightly order or noble patron", "type": "narrative", "rule": null }
  ]
}`;

export const CLASS_CARD_JSON_SCHEMA = Object.freeze({
    type: 'object',
    properties: {
        name: { type: 'string' },
        brief: { type: 'string' },
        kind: { type: 'string', enum: ['base', 'promotion', 'hybrid', 'discoverable', 'forced'] },
        parents: { type: 'array', items: { type: 'string' } },
        lewdCompatible: { type: 'boolean' },
        tags: { type: 'array', items: { type: 'string' } },
        progression: { type: 'object' },
        unlocks: { type: 'object' },
        promotionSeeds: { type: 'array', items: { type: 'object' } },
    },
    required: ['name', 'brief', 'progression', 'unlocks', 'promotionSeeds'],
});

export const AMBITION_STEPS_JSON_SCHEMA = Object.freeze({
    type: 'object',
    properties: {
        steps: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    type: { type: 'string', enum: ['mechanical', 'narrative'] },
                    rule: { type: ['object', 'null'] },
                },
                required: ['id', 'label', 'type'],
            },
        },
    },
    required: ['steps'],
});

export const DEFAULT_CLASS_DISCOVERY_PROMPT = `You are the Broad-Catalog Class Discovery Scanner for {{user}}'s Dynamic Class Codex. Given {{user}}'s active class, mastery, past classes, existing roster (including lost paths), party companions, recent chat narrative, campaign setting, \`allowLewdClasses\`, and any injected \`activeLorebooks\` or \`characterCards\` entries, identify fitting \`discoverables\` and potential \`hybrids\` as a single strict JSON object.

Rules:
- Return ONLY a single valid JSON object with \`discoverables\` and \`hybrids\` arrays. No prose, no markdown fences, no commentary.
- **Broad Catalog Lorebook & Character Card Discovery (\`discoverables\`):** Return up to 6 grounded discoverable classes (\`{ "name", "condition", "brief" }\`). Explicitly scan \`activeLorebooks\` and \`characterCards\` for world-canon classes, professions, knightly/arcane orders, guilds, sects, schools, or specialized traditions **even if {{user}} has not encountered them in chat yet**. Give each a concrete, lore-based unlock condition (such as finding a specific guild, passing an order's trial, studying under a named faction/mentor, or surviving an initiation ritual). You may also ground discoverables in party companion disciplines or clear hooks in the recent narrative/setting.
- **Potential Hybrids (\`hybrids\`):** Return up to 3 grounded potential hybrid classes (\`{ "name", "parents": ["ClassA", "ClassB"], "condition", "brief" }\`) combining {{user}}'s active class with a past class, a party companion's class, a lorebook/character-card faction or tradition, or an active scene theme.
- **Deduplication & Lost Paths:** NEVER duplicate {{user}}'s \`activeClass\`, any class already present in \`existingRoster\` (promotions, hybrids, or discoverables), or any \`lostClasses\` / lost paths.
- **Strict Content Gate (\`allowLewdClasses\`):** Strictly honor \`allowLewdClasses\`. If \`allowLewdClasses\` is \`false\`, do NOT suggest adult, lewd, seduction, courtesan, concubine, or servitude classes. Only include adult/seduction/servitude archetypes when \`allowLewdClasses\` is \`true\`.
- Keep \`name\` concise, \`condition\` concrete and actionable (under 180 chars), and \`brief\` evocative (under 200 chars).

JSON Schema:
{
  "discoverables": [
    {
      "name": "Dawnblade",
      "condition": "Seek out the Solarium Sanctum and survive the Dawn Vigil.",
      "brief": "Sun-steel vanguard channeling solar vows through heavy blades."
    }
  ],
  "hybrids": [
    {
      "name": "Spellblade",
      "parents": ["Warrior", "Wizard"],
      "condition": "Synthesize frontline swordplay with arcane spellweaving alongside an arcane ally.",
      "brief": "Agile duelist weaving runic spells directly into steel strikes."
    }
  ]
}`;

export const CLASS_DISCOVERY_JSON_SCHEMA = Object.freeze({
    type: 'object',
    properties: {
        discoverables: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    name: { type: 'string' },
                    condition: { type: 'string' },
                    brief: { type: 'string' },
                },
                required: ['name', 'condition', 'brief'],
            },
        },
        hybrids: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    name: { type: 'string' },
                    parents: { type: 'array', items: { type: 'string' } },
                    condition: { type: 'string' },
                    brief: { type: 'string' },
                },
                required: ['name', 'parents', 'condition', 'brief'],
            },
        },
    },
    required: ['discoverables', 'hybrids'],
});

function escapeRegExp(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isNameMentionedInText(name, text) {
    const trimmed = String(name || '').trim();
    if (!trimmed || !text) return false;
    const rx = new RegExp(`(?:^|[^a-zA-Z0-9_])${escapeRegExp(trimmed)}(?=$|[^a-zA-Z0-9_])`, 'i');
    return rx.test(text);
}

function formatCompanionContextEntry(comp, options = {}) {
    const includeRaces = options?.includeRaces === true;
    const className = comp.activeClassName || comp.className || 'Unclassed';
    const raceName = includeRaces ? String(comp.raceName || '').trim() : '';
    const classDisplay = raceName ? `${raceName} · ${className}` : className;
    const mastery = Math.max(0, Math.min(100, Math.round(Number(comp.mastery) || 0)));
    const tierLabel = getMasteryTier(mastery).label;
    const extras = [];
    if (comp.forcedArc?.className) {
        extras.push(`Forced: ${comp.forcedArc.className}`);
    }
    if (includeRaces && comp.forcedRaceArc?.raceName) {
        extras.push(`Forced Race: ${comp.forcedRaceArc.raceName}`);
    }
    if (includeRaces && comp.activeFormName) {
        extras.push(`Form: ${comp.activeFormName}`);
    }
    const sealedNames = Object.values(comp.history || {})
        .filter(entry => entry && entry.classId && entry.classId !== comp.activeClassId && entry.reclaimLocked === true && entry.name)
        .map(entry => entry.name);
    if (sealedNames.length > 0) {
        extras.push(`Sealed: ${sealedNames.join(', ')}`);
    }
    if (comp.ambition?.targetName) {
        extras.push(`Ambition: ${comp.ambition.targetName}`);
    }
    if (includeRaces && comp.raceAmbition?.targetName) {
        extras.push(`Lineage: ${comp.raceAmbition.targetName}`);
    }
    const extraStr = extras.length > 0 ? `, ${extras.join(', ')}` : '';
    return `${comp.name} — ${classDisplay} (${tierLabel}, ${mastery}/100${extraStr})`;
}

/**
 * Build rich GM ambition hook lines for either `{{user}}` (`subjectName = ''`)
 * or a tracked companion/NPC (`subjectName = 'Name'`).
 *
 * Supports `options.mode === 'lineage'` for Racial Evolution / Transformation /
 * Race Reclaim ambitions alongside the default `'class'` mode.
 *
 * @param {object|null} ambition
 * @param {string} [subjectName]
 * @param {{ mode?: 'class'|'lineage' }} [options]
 * @returns {string[]}
 */
export function buildAmbitionHookLines(ambition, subjectName = '', options = {}) {
    if (!ambition || !ambition.targetName) return [];

    const isLineage = options?.mode === 'lineage';
    const labelPrefix = isLineage ? 'Pinned Lineage/Form Ambition' : 'Pinned Ambition';
    const progressTag = isLineage ? 'Lineage ambition progress' : 'Ambition progress';
    const hookTag = isLineage ? 'Lineage hook' : 'Ambition hook';
    const hookClosedTag = isLineage ? 'Lineage hook closed' : 'Ambition hook closed';

    const cleanSubject = String(subjectName || '').trim();
    const targetBracket = cleanSubject ? ` [${cleanSubject}]` : '';
    const subjectLabel = cleanSubject || '{{user}}';
    const headerScope = cleanSubject ? ` (${cleanSubject})` : '';
    const steps = Array.isArray(ambition?.steps) ? ambition.steps : [];

    const unmetNarrative = steps.filter(s => s && s.type !== 'mechanical' && !s.done);
    const unmetMechanical = steps.filter(s => s && s.type === 'mechanical' && !s.done);
    const completedSteps = steps.filter(s => s && s.done);

    if (ambition.status === 'blocked') {
        const alternateHint = isLineage
            ? 'alternate catalyst, cure, or unconventional route'
            : 'alternate mentor, relic, or unconventional route';
        return [
            `${labelPrefix}${headerScope}: ${ambition.targetName} is currently BLOCKED (${ambition.blockedReason || 'original path lost'}). If organically fitting, surface rumors of an ${alternateHint} without forcing it.`,
        ];
    }

    if (ambition.status === 'ready') {
        if (isLineage) {
            return [
                `${labelPrefix}${headerScope}: ${ambition.targetName} has ALL checklist steps complete (READY) — do NOT emit ${progressTag} or ${hookTag}. When ${subjectLabel} takes a fitting moment to embrace the transition, emit *(Race evolution${targetBracket}: <OldRace> → ${ambition.targetName}. Reason: ...)*, *(Transformation unlocked${targetBracket}: ${ambition.targetName}. Reason: ...)*, or *(Race reclaimed${targetBracket}: ${ambition.targetName}. Reason: ...)*.`,
            ];
        }
        return [
            `Pinned Ambition${headerScope}: ${ambition.targetName} has ALL checklist steps complete (READY) — do NOT emit Ambition progress or Ambition hook. When ${subjectLabel} takes a fitting moment to embrace the transition, emit *(Class change${targetBracket}: <Old> → ${ambition.targetName}. Reason: ...)* or *(Hybrid class formed${targetBracket}: ${ambition.targetName} — combines <ClassA> and <ClassB>. Reason: ...)*.`,
        ];
    }

    if (unmetNarrative.length === 0 && unmetMechanical.length > 0) {
        const lines = [
            `${labelPrefix}${headerScope}: ${ambition.targetName} — All narrative milestones are COMPLETE.`,
        ];
        if (completedSteps.length > 0) {
            lines.push('Completed steps:');
            for (const step of completedSteps) {
                lines.push(`- ✓ [${step.id}] ${step.label}`);
            }
        }
        lines.push('Remaining mechanical requirements:');
        for (const step of unmetMechanical) {
            lines.push(`- ○ [${step.id}] ${step.label} — tracked automatically by code`);
        }
        lines.push(`Do NOT emit ${progressTag} or ${hookTag} again; wait for code-tracked mechanical progress to finish.`);
        return lines;
    }

    if (unmetNarrative.length > 0) {
        const lines = [
            `${labelPrefix}${headerScope}: ${ambition.targetName} (OOC — NPCs do not know this goal).`,
            `Unmet narrative milestones to weave organic hooks for (never railroad; let ${subjectLabel} choose whether to pursue them):`,
        ];

        const shownHookKeys = new Set();
        for (const step of unmetNarrative) {
            lines.push(`- [${step.id}] ${step.label}`);
            const activeStepHooks = (Array.isArray(step.hooks) ? step.hooks : [])
                .filter(h => h && h.status === 'active' && h.summary);
            for (const hook of activeStepHooks) {
                lines.push(`  • Active planted lead: ${hook.summary}`);
                shownHookKeys.add(hook.id || hook.summary);
            }
        }

        const unlinkedHooks = (Array.isArray(ambition.hooks) ? ambition.hooks : [])
            .filter(h => h && h.status === 'active' && h.summary && !shownHookKeys.has(h.id || h.summary));
        if (unlinkedHooks.length > 0) {
            lines.push('Other active planted leads:');
            for (const hook of unlinkedHooks) {
                lines.push(`  • ${hook.summary}`);
            }
        }

        if (completedSteps.length > 0) {
            lines.push(`Already completed (DONE — NEVER re-emit ${progressTag} or ${hookTag} for these):`);
            for (const step of completedSteps) {
                lines.push(`- ✓ [${step.id}] ${step.label}`);
            }
        }

        if (unmetMechanical.length > 0) {
            lines.push(`Auto-tracked mechanical requirements (tracked by code — NEVER emit ${progressTag} for these):`);
            for (const step of unmetMechanical) {
                lines.push(`- ○ [${step.id}] ${step.label}`);
            }
        }

        lines.push(
            `- If you plant a new subtle lead/rumor/clue for an unmet step (avoid duplicating active leads above), append hidden tag: <!-- ${hookTag}${targetBracket}: ${ambition.targetName} [<step-id>] — <short lead summary> -->`,
            `- If a planted lead goes stale or is abandoned, append: <!-- ${hookClosedTag}${targetBracket}: ${ambition.targetName} [<step-id>] — <summary or reason> -->`,
            `- Emit *(${progressTag}${targetBracket}: ${ambition.targetName} [<step-id>]. Milestone: <summary>)* ONLY when that milestone is fully completed.`,
        );
        return lines;
    }

    return [];
}

function formatRaceTraitsCompact(raceCard) {
    if (!raceCard || typeof raceCard !== 'object') return '';
    const bits = [];
    if (raceCard.traits?.summary) bits.push(raceCard.traits.summary);
    if (Array.isArray(raceCard.traits?.affinities) && raceCard.traits.affinities.length) {
        bits.push(`Affinities: ${raceCard.traits.affinities.join(', ')}`);
    }
    if (Array.isArray(raceCard.traits?.weaknesses) && raceCard.traits.weaknesses.length) {
        bits.push(`Weaknesses: ${raceCard.traits.weaknesses.join(', ')}`);
    }
    return bits.join(' | ');
}

function collectCanonicalWorldRaceLines(state, registry, trackedCompanions, extraContext = {}) {
    const races = Object.values(registry?.races || {});
    if (!races.length) return [];

    const compiledRaces = races.filter(race => race && race.compiled === true && race.name);
    if (!compiledRaces.length) return [];

    const activeRaceIds = new Set();
    const activeRaceNames = new Set();
    const addRaceRef = (id, name) => {
        const cleanId = slugifySkill(id || name || '', '');
        if (cleanId) activeRaceIds.add(cleanId);
        const cleanName = String(name || '').trim().toLowerCase();
        if (cleanName) activeRaceNames.add(cleanName);
    };

    if (state && typeof state === 'object') {
        addRaceRef(state.raceId, state.raceName);
    }
    for (const comp of trackedCompanions) {
        if (!comp) continue;
        addRaceRef(comp.raceId, comp.raceName);
    }

    const presentText = Array.isArray(extraContext?.presentNames)
        ? extraContext.presentNames.map(n => String(n || '').trim()).filter(Boolean).join(' ')
        : '';
    const recentNarrative = String(extraContext?.recentNarrative || '');

    const matched = [];
    const seenIds = new Set();
    for (const race of compiledRaces) {
        const raceId = slugifySkill(race.id || race.name, '');
        if (!raceId || seenIds.has(raceId)) continue;
        const raceLower = String(race.name || '').trim().toLowerCase();
        const aliasList = Array.isArray(race.aliases) ? race.aliases : [];

        const matchesStateOrComp = activeRaceIds.has(raceId)
            || (raceLower && activeRaceNames.has(raceLower))
            || aliasList.some(a => activeRaceNames.has(String(a || '').trim().toLowerCase()));

        const candidateNames = [race.name, ...aliasList].filter(Boolean);
        const mentionedInScene = candidateNames.some(candidate =>
            isNameMentionedInText(candidate, presentText) || isNameMentionedInText(candidate, recentNarrative),
        );

        if (!matchesStateOrComp && !mentionedInScene) continue;
        seenIds.add(raceId);
        matched.push(race);
        if (matched.length >= 6) break;
    }

    if (!matched.length) return [];

    const lines = ['Canonical World Races (apply consistently to all members of these species):'];
    for (const race of matched) {
        const innateNames = (Array.isArray(race.innateSkills) ? race.innateSkills : [])
            .map(skill => skill?.name)
            .filter(Boolean);
        const innatePart = innateNames.length
            ? innateNames.join(', ')
            : (race.brief || 'Standard racial abilities');
        const traitsPart = formatRaceTraitsCompact(race) || race.brief || 'Standard traits';
        lines.push(`- ${race.name}: ${innatePart} | ${traitsPart}`);
    }
    return lines;
}

function buildRaceContextLines(state, registry, trackedCompanions, extraContext = {}, options = {}) {
    const lines = [];
    const evolutionsEnabled = options.evolutionsEnabled === true;
    const transformationsEnabled = options.transformationsEnabled === true;

    if (state && typeof state === 'object') {
        if (state.raceName) {
            const raceCard = registry ? findSkillRace(registry, state.raceId || state.raceName) : null;
            const awakenedTag = state.bloodlineAwakened ? ' (Bloodline Awakened)' : '';
            const traitSummary = formatRaceTraitsCompact(raceCard);
            lines.push(`Active Race: ${state.raceName}${awakenedTag}${traitSummary ? ` — ${traitSummary}` : ''}`);
        }

        if (state.forcedRaceArc?.raceName) {
            lines.push(
                `Forced Race Arc Active: ${state.forcedRaceArc.raceName}${state.forcedRaceArc.cause ? ` (Cause: ${state.forcedRaceArc.cause})` : ''}.`,
            );
        }

        const sealedPastRaces = Object.values(state.raceHistory || {})
            .filter(entry => entry && entry.raceId && entry.raceId !== state.raceId && entry.reclaimLocked === true);
        if (sealedPastRaces.length) {
            const sealedSummary = sealedPastRaces.map(entry => {
                const statusTag = entry.reclaimUnlocked ? 'Reclaim Ready' : 'Sealed';
                const causeNote = entry.reclaimReason ? ` — ${entry.reclaimReason}` : '';
                return `${entry.name} (${statusTag}${causeNote})`;
            }).join('; ');
            lines.push(
                `Sealed Past Races (blocked from casual revert until unsealed via *(Race reclaimed: <Name>. Reason: <...>)*; original race recovers on reclaim): ${sealedSummary}.`,
            );
        }

        if (state.activeFormName) {
            const formCard = registry ? findSkillForm(registry, state.activeFormId || state.activeFormName) : null;
            const rosterForm = (Array.isArray(state.raceRoster?.transformations) ? state.raceRoster.transformations : [])
                .find(t => t && (t.formId === state.activeFormId || t.name === state.activeFormName));
            let modeTag = '';
            if (formCard) {
                modeTag = formCard.replaceSkills ? ' (Full-Shift)' : ' (Additive Aspect)';
            } else if (rosterForm && typeof rosterForm.replaceSkills === 'boolean') {
                modeTag = rosterForm.replaceSkills ? ' (Full-Shift)' : ' (Additive Aspect)';
            }
            lines.push(`Active Transformation Form: ${state.activeFormName}${modeTag}`);
        }

        if (evolutionsEnabled && Array.isArray(state.raceRoster?.evolutions)) {
            const activeEvos = state.raceRoster.evolutions.filter(item => item && item.status !== 'lost' && item.name);
            if (activeEvos.length > 0) {
                const formatted = activeEvos.map(item => (item.status === 'ready' ? `${item.name} [Ready]` : item.name));
                lines.push(`Known Evolutions: ${formatted.join(', ')}`);
            }
        }

        if (transformationsEnabled && Array.isArray(state.raceRoster?.transformations)) {
            const activeTransforms = state.raceRoster.transformations.filter(item => item && item.status !== 'lost' && item.name);
            if (activeTransforms.length > 0) {
                const formatted = activeTransforms.map(item => {
                    const isActive = state.activeFormName && (
                        (state.activeFormId && item.formId === state.activeFormId)
                        || item.name.toLowerCase() === state.activeFormName.toLowerCase()
                    );
                    if (isActive) return `${item.name} [Active]`;
                    if (item.status === 'unlocked') return `${item.name} [Unlocked]`;
                    if (item.status === 'ready' || item.gmReady === true) return `${item.name} [Ready]`;
                    return `${item.name} [Discovered]`;
                });
                lines.push(`Known Transformations: ${formatted.join(', ')}`);
            }
        }
    }

    const canonicalLines = collectCanonicalWorldRaceLines(state, registry, trackedCompanions, extraContext);
    if (canonicalLines.length > 0) {
        lines.push(...canonicalLines);
    }

    return lines;
}

/**
 * Assemble the live GM `<class_system>` prompt section for narrator context.
 *
 * - Returns `''` when `settings.classSystemEnabled === false`.
 * - Appends `[CLASS_AMBITION_HOOK]` when `{{user}}` (or tracked companions/NPCs)
 *   has an Ambition (or Lineage Ambition when Race System is enabled) with unmet
 *   narrative milestones, mechanical-only waiting steps, or Ready / Blocked status.
 * - Appends adult/lewd/seduction/transformation class guidance ONLY when
 *   `settings.classSystemAllowLewdClasses === true` (strictly independent of
 *   `settings.lewdCombatEnabled`).
 * - Appends companion/NPC tracking guidance, compact status context, and
 *   companion ambition hooks ONLY when `settings.classSystemTrackCompanions === true`.
 * - Appends Race System, Optional Racial Evolutions, and Optional Transformations
 *   guidance & context ONLY when their corresponding opt-in flags are enabled.
 *
 * @param {Record<string, any>} settings
 * @param {object|null} [state]
 * @param {object|null} [registry]
 * @param {{ lorebookHints?: string, presentNames?: string[], recentNarrative?: string }} [extraContext]
 * @returns {string}
 */
export function buildClassSystemGmSection(settings = {}, state = null, registry = null, extraContext = {}) {
    if (settings && settings.classSystemEnabled === false) return '';

    const basePrompt = String(settings?.classSystemGmPrompt || '').trim() || DEFAULT_CLASS_SYSTEM_GM_PROMPT;
    const parts = [basePrompt];

    // Strictly gated on classSystemAllowLewdClasses — NEVER checks lewdCombatEnabled.
    if (settings?.classSystemAllowLewdClasses === true) {
        parts.push(DEFAULT_CLASS_SYSTEM_LEWD_ADDENDUM);
    }

    const trackCompanions = settings?.classSystemTrackCompanions === true;
    if (trackCompanions) {
        parts.push(DEFAULT_CLASS_SYSTEM_COMPANIONS_ADDENDUM);
    }

    const racesEnabled = settings?.classSystemRacesEnabled === true;
    const evolutionsEnabled = racesEnabled && settings?.classSystemRaceEvolutionsEnabled === true;
    const transformationsEnabled = racesEnabled && settings?.classSystemTransformationsEnabled === true;

    if (racesEnabled) {
        parts.push(DEFAULT_RACE_SYSTEM_ADDENDUM);
        if (evolutionsEnabled) {
            parts.push(DEFAULT_RACE_EVOLUTIONS_ADDENDUM);
        }
        if (transformationsEnabled) {
            parts.push(DEFAULT_TRANSFORMATIONS_ADDENDUM);
        }
    }

    const lorebookHints = String(extraContext?.lorebookHints || '').trim();
    const recentNarrative = String(extraContext?.recentNarrative || '');
    const presentNameSet = new Set(
        (Array.isArray(extraContext?.presentNames) ? extraContext.presentNames : [])
            .map(n => String(n || '').trim().toLowerCase())
            .filter(Boolean),
    );

    const companionContextLines = [];
    let partyCompanions = [];
    let relevantNpcs = [];

    if (trackCompanions && state && typeof state === 'object') {
        const rawCompanions = state.companions;
        const allCompanions = Array.isArray(rawCompanions)
            ? rawCompanions
            : (rawCompanions && typeof rawCompanions === 'object' ? Object.values(rawCompanions) : []);
        const activeCompanions = allCompanions.filter(comp => comp && typeof comp === 'object' && comp.paused !== true && comp.name);

        partyCompanions = activeCompanions.filter(comp => comp.role === 'party');
        if (partyCompanions.length > 0) {
            companionContextLines.push(
                `Party Companion Classes: ${partyCompanions.map(comp => formatCompanionContextEntry(comp, { includeRaces: racesEnabled })).join('; ')}`,
            );
        }

        const nonParty = activeCompanions.filter(comp => comp.role !== 'party');
        relevantNpcs = nonParty
            .filter(comp => {
                if (comp.forcedArc?.className || comp.ambition?.targetName) return true;
                if (racesEnabled && (comp.forcedRaceArc?.raceName || comp.raceAmbition?.targetName)) return true;
                if (presentNameSet.has(String(comp.name || '').trim().toLowerCase())) return true;
                if (isNameMentionedInText(comp.name, recentNarrative)) return true;
                return false;
            })
            .sort((a, b) => {
                const aHasArcOrAmb = (
                    a.forcedArc?.className
                    || a.ambition?.targetName
                    || (racesEnabled && (a.forcedRaceArc?.raceName || a.raceAmbition?.targetName))
                ) ? 1 : 0;
                const bHasArcOrAmb = (
                    b.forcedArc?.className
                    || b.ambition?.targetName
                    || (racesEnabled && (b.forcedRaceArc?.raceName || b.raceAmbition?.targetName))
                ) ? 1 : 0;
                if (bHasArcOrAmb !== aHasArcOrAmb) return bHasArcOrAmb - aHasArcOrAmb;
                const aTime = Number(a.lastSeenAt || a.updatedAt || 0);
                const bTime = Number(b.lastSeenAt || b.updatedAt || 0);
                return bTime - aTime;
            })
            .slice(0, CLASS_SYSTEM_MAX_NPC_CONTEXT);

        if (relevantNpcs.length > 0) {
            companionContextLines.push(
                `Tracked NPC Classes: ${relevantNpcs.map(comp => formatCompanionContextEntry(comp, { includeRaces: racesEnabled })).join('; ')}`,
            );
        }
    }

    const trackedCompanions = [...partyCompanions, ...relevantNpcs];
    const raceContextLines = racesEnabled
        ? buildRaceContextLines(state, registry, trackedCompanions, extraContext, {
            evolutionsEnabled,
            transformationsEnabled,
        })
        : [];

    if (state && typeof state === 'object' && state.activeClassName) {
        const tier = getMasteryTier(state.mastery);
        const classCard = registry ? findSkillClass(registry, state.activeClassId || state.activeClassName) : null;
        const statusLines = [
            `[CLASS_SYSTEM_CONTEXT]`,
            `Active Class: ${state.activeClassName} (${tier.label}, ${state.mastery}/100${state.capstonePending ? ' — Capstone Trial Pending' : ''})`,
        ];
        if (state.capstonePending) {
            const trial = classCard?.unlocks?.mastered?.capstoneTrial;
            statusLines.push(
                trial
                    ? `Capstone Trial Ready: ${trial}. When {{user}} accomplishes a fitting climax/trial, emit *(Class mastery: ${state.activeClassName}. Mastery achieved)*.`
                    : `Capstone Trial Ready: Mastery is held at 99/100 until {{user}} completes a defining trial and you emit *(Class mastery: ${state.activeClassName}. Mastery achieved)*.`,
            );
        }
        if (state.forcedArc?.className) {
            statusLines.push(`Forced Class Arc Active: ${state.forcedArc.className}${state.forcedArc.cause ? ` (Cause: ${state.forcedArc.cause})` : ''}.`);
            const priorId = state.forcedArc.priorClassId || slugifySkill(state.forcedArc.priorClassName || '', '');
            const priorHist = (priorId && state.history?.[priorId]) || null;
            const priorClassName = state.forcedArc.priorClassName || priorHist?.name || '';
            const priorMastery = priorHist
                ? (priorHist.mastered ? 100 : (Number(priorHist.mastery) || 0))
                : 0;
            if (priorMastery >= 25 && priorClassName) {
                statusLines.push(
                    `Forced Arc Hybrid Opportunity: {{user}} previously reached ${priorMastery}/100 in ${priorClassName}. If {{user}} keeps that identity alive during ${state.forcedArc.className}, you may organically reveal a fitting hybrid via *(Potential hybrid discovered: <FittingHybridName> — combines ${priorClassName} and ${state.forcedArc.className}. Condition: <...>)* — only when narratively earned.`,
                );
            }
        }

        const sealedPast = Object.values(state.history || {})
            .filter(entry => entry && entry.classId && entry.classId !== state.activeClassId && entry.reclaimLocked === true);
        if (sealedPast.length) {
            const sealedSummary = sealedPast.map(entry => {
                const statusTag = entry.reclaimUnlocked ? 'Reclaim Ready' : 'Sealed';
                const causeNote = entry.reclaimReason ? ` — ${entry.reclaimReason}` : '';
                return `${entry.name} (${entry.mastery}/100, ${statusTag}${causeNote})`;
            }).join('; ');
            statusLines.push(
                `Sealed Past Classes (blocked from casual Class change until unsealed via *(Class reclaimed: <Name>. Reason: <...>)* or *(Class option ready: <Name>)*; saved mastery recovers on reclaim): ${sealedSummary}.`,
            );
        }

        const roster = state.roster && typeof state.roster === 'object' ? state.roster : {};
        const activePromotions = (Array.isArray(roster.promotions) ? roster.promotions : []).filter(p => p && p.status !== 'lost');
        const activeHybrids = (Array.isArray(roster.hybrids) ? roster.hybrids : []).filter(h => h && h.status !== 'lost');
        const activeDiscoverables = (Array.isArray(roster.discoverables) ? roster.discoverables : []).filter(d => d && d.status !== 'lost');
        const formatNames = (list) => (list.length ? list.map(item => item.name).filter(Boolean).join(', ') : 'None');

        statusLines.push(
            `Known Roster — Promotions: ${formatNames(activePromotions)}; Hybrids: ${formatNames(activeHybrids)}; Discoverables: ${formatNames(activeDiscoverables)}.`,
        );

        if (!activeDiscoverables.length || !activeHybrids.length) {
            const missingKind = !activeDiscoverables.length && !activeHybrids.length
                ? 'discoverable classes and potential hybrids'
                : (!activeDiscoverables.length ? 'discoverable classes' : 'potential hybrids');
            statusLines.push(
                `Discovery Nudge: Watch for organic story hooks (mentors, factions, companions, artifacts, or lorebook orders) to reveal fitting ${missingKind} via *(Class option revealed: ...)* / *(Potential hybrid discovered: ...)* when earned.`,
            );
        }

        if (raceContextLines.length > 0) {
            statusLines.push(...raceContextLines);
        }

        if (companionContextLines.length > 0) {
            statusLines.push(...companionContextLines);
        }

        if (lorebookHints) {
            statusLines.push(
                `Lorebook Class & Order Reference (OOC catalog — reveal organically via Class option revealed / Potential hybrid discovered when fitting):\n${lorebookHints}`,
            );
        }

        statusLines.push(`[/CLASS_SYSTEM_CONTEXT]`);
        parts.push(statusLines.join('\n'));
    } else if (lorebookHints || companionContextLines.length > 0 || raceContextLines.length > 0) {
        const ctxLines = [`[CLASS_SYSTEM_CONTEXT]`];
        if (raceContextLines.length > 0) {
            ctxLines.push(...raceContextLines);
        }
        if (companionContextLines.length > 0) {
            ctxLines.push(...companionContextLines);
        }
        if (lorebookHints) {
            ctxLines.push(
                `Lorebook Class & Order Reference (OOC catalog — reveal organically via Class option revealed / Potential hybrid discovered when fitting):\n${lorebookHints}`,
            );
        }
        ctxLines.push(`[/CLASS_SYSTEM_CONTEXT]`);
        parts.push(ctxLines.join('\n'));
    }

    const ambitionSections = [];
    const userHookLines = buildAmbitionHookLines(state?.ambition, '');
    if (userHookLines.length > 0) {
        ambitionSections.push(userHookLines.join('\n'));
    }

    if (racesEnabled && state?.raceAmbition?.targetName) {
        const userLineageHookLines = buildAmbitionHookLines(state.raceAmbition, '', { mode: 'lineage' });
        if (userLineageHookLines.length > 0) {
            ambitionSections.push(userLineageHookLines.join('\n'));
        }
    }

    if (trackCompanions) {
        const seenCompanions = new Set();
        for (const comp of trackedCompanions) {
            if (!comp || seenCompanions.has(comp)) continue;
            seenCompanions.add(comp);
            if (comp.ambition?.targetName) {
                const compHookLines = buildAmbitionHookLines(comp.ambition, comp.name);
                if (compHookLines.length > 0) {
                    ambitionSections.push(compHookLines.join('\n'));
                }
            }
            if (racesEnabled && comp.raceAmbition?.targetName) {
                const compLineageHookLines = buildAmbitionHookLines(comp.raceAmbition, comp.name, { mode: 'lineage' });
                if (compLineageHookLines.length > 0) {
                    ambitionSections.push(compLineageHookLines.join('\n'));
                }
            }
        }
    }

    if (ambitionSections.length > 0) {
        parts.push(`[CLASS_AMBITION_HOOK]\n${ambitionSections.join('\n\n')}\n[/CLASS_AMBITION_HOOK]`);
    }

    return parts.join('\n\n');
}
