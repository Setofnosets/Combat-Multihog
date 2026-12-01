import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { normalizeGmContent, unwrapManagedSectionContent } from '../src/state/sysprompt-content.js';
import {
    BLOCK_ICONS,
    BLOCK_ORDER,
    buildCombatAndSkillScalingHint,
    DEFAULT_STOCK_PROMPTS,
    NO_PAGINATE,
    RT_PROMPTS,
} from '../constants.js';

describe('system-prompt section content normalization', () => {
    const tag = 'homebrew_and_custom_classes';
    const corrupted = `<homebrew_and_custom_classes>
<homebrew_and_custom_classes>
<homebrew_and_custom_classes>
Non-standard/homebrew classes use thematic BAB progression.
</homebrew_and_custom_classes>
test
</homebrew_and_custom_classes>
test
</homebrew_and_custom_classes>`;

    it('repairs repeated editor wrappers without losing appended instructions', () => {
        expect(normalizeGmContent(tag, corrupted)).toBe(`<homebrew_and_custom_classes>
Non-standard/homebrew classes use thematic BAB progression.
test
test
</homebrew_and_custom_classes>`);
    });

    it('is idempotent across repeated saves', () => {
        const normalized = normalizeGmContent(tag, corrupted);
        expect(normalizeGmContent(tag, normalized)).toBe(normalized);
    });

    it('presents only the editable body when the outer tag is managed', () => {
        expect(unwrapManagedSectionContent(tag, `<${tag}>\nAdd one rule.\n</${tag}>`)).toBe('Add one rule.');
    });

    it('requires a new action after an out-of-range attack attempt', () => {
        const expectedBlock = `<spatial_and_entity_constraints>
Out-of-range attack attempt → note {{user}} couldn't attack due to range; ask for another action. Max active [PARTY] size = 5 + {{user}} (no more added); cap doesn't apply to [BENCHED PARTY].
</spatial_and_entity_constraints>`;
        const sources = [
            RT_PROMPTS['sysprompt.txt'],
            RT_PROMPTS['sysprompt_legacy.txt'],
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];

        for (const source of sources) expect(source.replaceAll('\r\n', '\n')).toContain(expectedBlock);
    });

    it('ships the travel random-event contract in every narrator prompt source', () => {
        const expectedBlock = `<random_events>
Travel/time-skips only, not spammed. Pop a number: ≥10 = event occurs. If event, pop again: ≤8 negative, 9–11 ambiguous, ≥12 favorable. Not used for rest interruption.

If the party is traveling through a dangerous area, you can narrate enemy encounters anyway, regardless of the random event roll. It is not the only source of enemies during travel.
</random_events>`;
        const sources = [
            RT_PROMPTS['sysprompt.txt'],
            RT_PROMPTS['sysprompt_legacy.txt'],
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];

        for (const source of sources) {
            expect(source.replaceAll('\r\n', '\n')).toContain(expectedBlock);
            expect(source).not.toContain('Batch both RollTheDice calls together');
        }
    });

    it('spells out damage types in every shipped combat prompt example', () => {
        const sources = [
            readFileSync(new URL('../constants.js', import.meta.url), 'utf8'),
            readFileSync(new URL('../index.js', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];
        const abbreviatedDamage = /\b\d+d\d+(?:[+-]\d+)?\s*[BPS]\b/i;

        for (const source of sources) expect(source).not.toMatch(abbreviatedDamage);
    });

    it('keeps every shipped mapping module synchronized with the root source text', () => {
        const normalize = (value) => String(value).replaceAll('\r\n', '\n');
        const mappingModule = (value) => normalize(value).match(
            /<dungeon_reality_and_hidden_mapping>[\s\S]*?<\/dungeon_reality_and_hidden_mapping>/,
        )?.[0];
        const source = mappingModule(readFileSync(new URL('../dungeon_reality_and_hidden_mapping.txt', import.meta.url), 'utf8'));

        expect(mappingModule(RT_PROMPTS['sysprompt.txt'])).toBe(source);
        expect(mappingModule(RT_PROMPTS['sysprompt_legacy.txt'])).toBe(source);
        expect(mappingModule(readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'))).toBe(source);
        expect(mappingModule(readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'))).toBe(source);
    });

    it('ships the short Map Architect and external-agent ownership contract in both narrator prompts', () => {
        const sources = [
            RT_PROMPTS['sysprompt.txt'],
            RT_PROMPTS['sysprompt_legacy.txt'],
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];

        for (const source of sources) {
            expect(source).toContain('When an unmapped site warrants a stable graph');
            expect(source).toContain('DUNGEON: high-risk room graph');
            expect(source).toContain('INTERIOR: significant lower-risk multi-room site');
            expect(source).toContain('SETTLEMENT: town/city/village as a whole, district-scale');
            expect(source).toContain('ordinary named shops, inns, chapels, and houses are BUILDING');
            expect(source).toContain('Only one map can be created at a time');
            expect(source).toContain('unmapped "transition space" between granularly mapped areas of interest');
            expect(source).toContain('A map-worthy high-risk child is a SUBDUNGEON');
            expect(source).toContain('attach a nested map from anywhere without moving the player');
            expect(source).toContain('No BUILDING, OBJECT, or pre-created SUB* asset is required');
            expect(source).toContain('limited to three mapped documents');
            expect(source).toContain('fresh chat may begin inside a standalone DUNGEON/INTERIOR');
            expect(source).toContain('include: ["Exact Current SUB* Name"]');
            expect(source).toContain('leave the child standalone');
            expect(source).toContain('runtime creates the SUBDUNGEON/SUBINTERIOR gateway');
            expect(source).toContain('Importance alone is not sufficient');
            expect(source).toContain('BUILDING interiors use lazy asset generation and are empty on initialization');
            expect(source).toContain('When the player expresses the intent to enter BUILDING');
            expect(source).toContain('an external Map Updater agent fills it out with its own asset content');
            expect(source).toContain('the map is not a strict limitation, especially in SETTLEMENT areas');
            expect(source).toContain('Successful Perception checks do not spawn new enemies');
            expect(source).toContain('perception checks only reveal them (if they exist.)');
            expect(source).toContain('rumors are canoninized by the Map Updater');
            expect(source).not.toContain('A first-entry footer remains a retry fallback');
            expect(source).not.toContain('establishes its objective hidden contents before your next narration');
            expect(source).toContain('optional settlement-only include[]');
            expect(source).toContain('creation-only for SETTLEMENT absorption');
            expect(source).toContain('BUILDING has no map unless explicitly promoted');
            expect(source).toContain('Invent `site` as this new place\'s name');
            expect(source).toContain('it does not need to already appear in the live Location footer');
            expect(source).toContain('the exact names this map will use');
            expect(source).toContain('BUILDING keeps its parent map active');
            expect(source).toContain('mapped child becomes active at the deepest complete matching footer path');
            expect(source).toContain('Hosted child reality includes a compact host brief');
            expect(source).toContain('may be four or more tiers');
            expect(source).toContain('always append the exact current mapped area after the complete site breadcrumb');
            expect(source).toContain('Never refer to unmapped BUILDINGs positionally in the footer');
            expect(source).toContain('Main Street, General Store');
            expect(source).toContain('private objective canon');
            expect(source).toContain('[DUNGEON_REALITY — INTERNAL GM CANON]');
            expect(source).toContain('[MAPPED_SITES — INTERNAL]');
            expect(source).not.toContain('<div hidden data-dungeon-map>');
            expect(source).not.toContain('one valid JSON object');
            expect(source).not.toContain('CreateDungeonMap');
            expect(source).not.toContain('Occupancy on the attached map may lag');
            expect(source).not.toContain('own cadence (often every turn)');
            expect(source).not.toContain('use the latest DUNGEON_REALITY block and do not invent catch-up facts');
            expect(source).not.toContain('Lorebook Agent');
        }
    });

    it('ships Hybrid bench ETA as RollTheDice and Pre-Seeded Only as an RNG Queue pop', () => {
        const hybrid = [
            RT_PROMPTS['sysprompt.txt'],
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
        ];
        const legacy = [
            RT_PROMPTS['sysprompt_legacy.txt'],
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];
        for (const source of hybrid) {
            expect(source.replaceAll('\r\n', '\n')).toContain('call RollTheDice to resolve task success/failure');
            expect(source).not.toContain('pop a d20 from [RNG_QUEUE v7.0] to resolve task success/failure');
        }
        for (const source of legacy) {
            expect(source.replaceAll('\r\n', '\n')).toContain('pop a d20 from [RNG_QUEUE v7.0] to resolve task success/failure');
            expect(source).not.toContain('call RollTheDice to resolve task success/failure');
        }
    });

    it('ships unified DC scale, 5-tier Hybrid NPC scaling, <combat_pacing>, and Willpower vs Will Save rules across all four prompt sources', () => {
        const sources = [
            RT_PROMPTS['sysprompt.txt'],
            RT_PROMPTS['sysprompt_legacy.txt'],
            readFileSync(new URL('../sysprompt.txt', import.meta.url), 'utf8'),
            readFileSync(new URL('../sysprompt_legacy.txt', import.meta.url), 'utf8'),
        ];

        for (const raw of sources) {
            const source = raw.replaceAll('\r\n', '\n');
            expect(source).toContain('DC SCALE: Trivial 7 | Easy 10 | Moderate 14 | Hard 18 | Severe 22 | Near-impossible 26+');
            expect(source).not.toContain('DC SCALE: Trivial 8 | Easy 14');

            // Unified 5-tier Hybrid table
            expect(source).toContain('Minion — untrained | HP 8–15 | AC 10–12 | Attack +0–2 | Spell DC 11–12');
            expect(source).toContain('Soldier — trained | HP 18–32 | AC 13–15 | Attack +3–5 | Spell DC 12–14');
            expect(source).toContain('Elite — veteran | HP 36–65 (solo 55–85) | AC 15–17 | Attack +6–9 (2 attacks at +8+) | Spell DC 15–17');
            expect(source).toContain('Boss — powerful individual | HP 75–135 (solo 110–190) | AC 16–19 | Attack +9–12 (2 attacks standard) | Spell DC 17–20');
            expect(source).toContain('Legendary — world-threat | HP 160–350+ (solo 220–500+) | AC 19–22 | Attack +13–17 (2–3 APR) | Spell DC 21–24');
            expect(source).not.toContain('Boss ≈ Severe');

            // <combat_pacing> inside <combat>
            const combatBlock = source.match(/<combat>[\s\S]*?<\/combat>/)?.[0] || '';
            expect(combatBlock).toContain('<combat_pacing>');
            expect(combatBlock).toContain('</combat_pacing>');
            expect(combatBlock).toContain('single combat round');
            expect(combatBlock).toContain('Strict roster discipline');
            expect(combatBlock).toContain('Morale and decisive endings');
            expect(combatBlock).toContain('Solo-boss pacing');

            // Unified <saving_throws> across Narrated, Tactical, and Traditional + Legendary tier
            expect(source).toContain('Willpower vs Will Save (all modes — Narrated, Tactical, and Traditional)');
            expect(source).toContain('d20 + Will save vs Spell DC');
            expect(source).toContain('Minion +0–2 flat | Soldier +2–4 (one elevated) | Elite +3–6 (two elevated, one weak) | Boss +5–8 (thematic high, one weak) | Legendary +8–12 (two high, one moderate)');
            expect(source).not.toContain('Willpower pool replaces rolled Will saves');

            // Lewd Combat presence hygiene
            expect(source).toContain('physically present participant names');
        }
    });

    it('keeps DEFAULT_STOCK_PROMPTS.combat, scaling hint, and CLASS_SYSTEM metadata synchronized', () => {
        const combatPrompt = DEFAULT_STOCK_PROMPTS.combat;
        expect(combatPrompt).toContain('physically present combatants only');
        expect(combatPrompt).toContain('never pad headcount');
        expect(combatPrompt).toContain('Tier:');
        expect(combatPrompt).toContain('Resist:');
        expect(combatPrompt).toContain('Immune:');
        expect(combatPrompt).toContain('Vulnerable:');
        expect(combatPrompt).toContain('Minion: HP 8–15 | AC 10–12 | Attack +0–2 (1 attack) | Spell DC 11–12 | Saves +0–2 flat');
        expect(combatPrompt).toContain('Soldier: HP 18–32 | AC 13–15 | Attack +3–5 (1 attack) | Spell DC 12–14 | Saves +2–4 (one elevated)');
        expect(combatPrompt).toContain('Elite: HP 36–65 (solo 55–85) | AC 15–17 | Attack +6–9 (2 attacks at +8+) | Spell DC 15–17 | Saves +3–6 (two elevated, one weak)');
        expect(combatPrompt).toContain('Boss: HP 75–135 (solo 110–190) | AC 16–19 | Attack +9–12 (2 attacks standard) | Spell DC 17–20 | Saves +5–8 (thematic high, one weak)');
        expect(combatPrompt).toContain('Legendary: HP 160–350+ (solo 220–500+) | AC 19–22 | Attack +13–17 (2–3 attacks) | Spell DC 21–24 | Saves +8–12 (two high, one moderate)');
        expect(combatPrompt).toContain('standard Will-save spells roll d20 + Will save vs Spell DC');

        const scalingHint = buildCombatAndSkillScalingHint();
        expect(scalingHint).toContain('Trivial 7 | Easy 10 | Moderate 14 | Hard 18 | Severe 22 | Near-impossible 26+');
        expect(scalingHint).toContain('Dual-wielding');
        expect(scalingHint).toContain('max 3 attacks per round');

        expect(BLOCK_ICONS.CLASS_SYSTEM).toBe('🎓');
        expect(BLOCK_ORDER.indexOf('CLASS_SYSTEM')).toBe(BLOCK_ORDER.indexOf('CHARACTER') + 1);
        expect(BLOCK_ORDER[BLOCK_ORDER.length - 1]).toBe('LEWD');
        expect(NO_PAGINATE.has('CLASS_SYSTEM')).toBe(true);
        expect(DEFAULT_STOCK_PROMPTS.class_system).toContain('[CLASS_SYSTEM]');
    });
});
