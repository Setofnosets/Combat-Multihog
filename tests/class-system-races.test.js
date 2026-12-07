import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sendStateRequest } = vi.hoisted(() => ({ sendStateRequest: vi.fn() }));
vi.mock('../llm-client.js', () => ({ sendStateRequest }));

import {
    CLASS_AMBITION_MAX_HOOKS_PER_STEP,
    CLASS_MAX_CUMULATIVE_SAVE_BONUS,
    CLASS_MAX_CUMULATIVE_SKILL_BONUS,
    CLASS_RACE_DEFAULT_AWAKEN_LEVEL,
} from '../src/features/class-system/class-system-constants.js';
import { parseClassSystemAnnotations } from '../src/features/class-system/class-system-annotations.js';
import {
    createEmptyClassSystemState,
} from '../src/features/class-system/class-system-store.js';
import {
    applyClassSystemAnnotations,
    computeActiveClassLoadout,
    setClassAmbition,
    syncClassLoadoutToRegistry,
} from '../src/features/class-system/class-system-engine.js';
import {
    advanceLineageAmbitionStep,
    applyForcedRaceChange,
    awakenCharacterBloodline,
    buildFallbackRaceCard,
    buildFallbackTransformationForm,
    clearActiveTransformationForm,
    compileRaceCardWithAgent,
    compileTransformationFormWithAgent,
    evolveCharacterRace,
    extractPartySpeciesFromMemo,
    extractSpeciesFromMemo,
    reclaimCharacterRace,
    recordLineageHook,
    setActiveTransformationForm,
    setCharacterRace,
    setLineageAmbition,
    unlockReclaimRace,
    upsertEvolutionOption,
    upsertTransformationOption,
} from '../src/features/class-system/class-system-races.js';
import { buildClassCodexMarkup } from '../src/features/class-system/class-system-ui.js';
import {
    createEmptySkillRegistry,
    findSkillForm,
    findSkillRace,
    findSkillRegistryEntry,
    upsertSkillClass,
    upsertSkillForm,
    upsertSkillRace,
} from '../src/features/skill-registry/skill-registry.js';

function makeSettings(overrides = {}) {
    return {
        skillRegistry: createEmptySkillRegistry(),
        classSystemEnabled: true,
        classSystemRacesEnabled: true,
        classSystemRaceEvolutionsEnabled: true,
        classSystemTransformationsEnabled: true,
        classSystemTrackCompanions: true,
        classSystemRequireCapstone: false,
        classSystemAllowLewdClasses: false,
        lewdCombatEnabled: false,
        classSystemByChat: {},
        ...overrides,
    };
}

function makeClassCard(name, {
    apprenticeBonus = { type: 'skill', target: 'Athletics', value: 1 },
    expertBonus = { type: 'save', target: 'fort', value: 1 },
} = {}) {
    return {
        name,
        brief: `${name} archetype.`,
        kind: 'base',
        compiled: true,
        source: 'compiler',
        progression: {
            combatTier: 'high',
            hitDie: 'd10',
            favoredSaves: ['fort', 'will'],
            preferredRow: 'front',
            primaryStats: ['STR', 'CON'],
        },
        unlocks: {
            novice: {
                skill: { name: `${name} Stance`, brief: `Passive: ${name} stance.`, passive: true, intent: 'passive' },
            },
            apprentice: {
                skill: { name: `${name} Strike`, brief: `Strike with ${name}.`, kind: 'attack', damage: '1d8+1', range: 1, maxUses: 2 },
                bonus: apprenticeBonus,
            },
            adept: {
                skill: { name: `${name} Guard`, brief: `Guard for ${name}.`, kind: 'buff', acBonus: 2, rounds: 2, maxUses: 2 },
            },
            expert: {
                skill: { name: `${name} Finisher`, brief: `Finisher for ${name}.`, kind: 'attack', damage: '2d6+2', range: 1, maxUses: 1 },
                bonus: expertBonus,
            },
            mastered: {
                skill: { name: `${name} Apex`, brief: `Passive: ${name} capstone.`, passive: true, intent: 'passive' },
                capstoneTrial: `Master ${name}.`,
            },
        },
        promotionSeeds: [],
    };
}

function makeRaceCard(name, {
    kind = 'base',
    innateSkills = [
        { name: `${name} Sense`, brief: `Passive: ${name} innate trait.`, passive: true, intent: 'passive' },
        { name: `${name} Surge`, brief: `Active ${name} racial ability.`, kind: 'attack', damage: '1d6+1', range: 2, maxUses: 2 },
    ],
    bonus = { type: 'save', target: 'fort', value: 1 },
    awakenedSkillName = `${name} Bloodline`,
    awakenedMinLevel = CLASS_RACE_DEFAULT_AWAKEN_LEVEL,
    evolutionSeeds = [],
} = {}) {
    return {
        name,
        brief: `${name} race card.`,
        kind,
        compiled: true,
        source: 'compiler',
        traits: {
            summary: `${name} racial traits.`,
            affinities: ['lineage'],
            weaknesses: ['silver'],
        },
        innateSkills,
        bonus,
        awakened: {
            minLevel: awakenedMinLevel,
            skill: {
                name: awakenedSkillName,
                brief: `Passive: awakened ${name} bloodline.`,
                passive: true,
                intent: 'passive',
            },
        },
        evolutionSeeds,
    };
}

function makeFormCard(name, {
    replaceSkills = false,
    skills = [
        { name: `${name} Aura`, brief: `Passive ${name} aura.`, passive: true, intent: 'passive' },
        { name: `${name} Claw`, brief: `Active ${name} strike.`, kind: 'attack', damage: '1d8+2', range: 1, maxUses: 2 },
    ],
} = {}) {
    return {
        name,
        notes: `${name} transformation form.`,
        replaceSkills,
        skills,
        duration: { rounds: 4, permanent: false },
        compiled: true,
        source: 'compiler',
        status: 'resolved',
    };
}

// ---------------------------------------------------------------------------
// 1. Species Extraction & Race Card Setup
// ---------------------------------------------------------------------------

describe('1. Species Extraction & Race Card Setup', () => {
    it('extractSpeciesFromMemo parses explicit Species/Race lines and multi-part headers without misidentifying class-only headers', () => {
        expect(extractSpeciesFromMemo('[CHARACTER]\nName: Aria\nSpecies: High Elf\nClass: Paladin\n[/CHARACTER]')).toBe('High Elf');
        expect(extractSpeciesFromMemo('[CHARACTER]\nName: Vex\nRace: Tiefling\n[/CHARACTER]')).toBe('Tiefling');
        expect(extractSpeciesFromMemo('[CHARACTER]\nAria (High Elf, Paladin): 24/24 HP\n[/CHARACTER]')).toBe('High Elf');
        expect(extractSpeciesFromMemo('[CHARACTER]\nAria (High Elf / Paladin): 24/24 HP\n[/CHARACTER]')).toBe('High Elf');
        expect(extractSpeciesFromMemo('[CHARACTER]\nAria (High Elf, Paladin, Level 3): 24/24 HP\n[/CHARACTER]')).toBe('High Elf');
        expect(extractSpeciesFromMemo('[CHARACTER]\nAria (Paladin): 24/24 HP\n[/CHARACTER]')).toBe('');
        expect(extractSpeciesFromMemo('[CHARACTER]\nAria (Paladin, Level 4): 24/24 HP\n[/CHARACTER]')).toBe('');
    });

    it('extractPartySpeciesFromMemo extracts companion species from multi-part party lines and ignores class-only lines', () => {
        const memo = [
            '[PARTY]',
            'Lyra (Half-Elf, Cleric): 18/18 HP, AC 15',
            'Kael (Dragonborn / Fighter): 26/26 HP, AC 17',
            'Garrick (Rogue): 16/16 HP, AC 14',
            '[/PARTY]',
        ].join('\n');

        const partySpecies = extractPartySpeciesFromMemo(memo);
        expect(partySpecies).toEqual([
            { name: 'Lyra', raceName: 'Half-Elf' },
            { name: 'Kael', raceName: 'Dragonborn' },
        ]);
    });

    it('setCharacterRace initializes raceId, raceName, raceHistory, and seeds evolutionSeeds when evolutionsEnabled is true', () => {
        const registry = createEmptySkillRegistry();
        upsertSkillRace(registry, makeRaceCard('Goblin', {
            evolutionSeeds: [
                { name: 'Hobgoblin', condition: 'Awaken your bloodline and command a warband.', brief: 'Disciplined goblin evolution.' },
                { name: 'Goblin Lord', condition: 'Conquer a stronghold.', brief: 'Apex ruler.' },
            ],
        }));

        const stateWithoutEvo = createEmptyClassSystemState('chat-1', 'Fighter');
        const resNoEvo = setCharacterRace(stateWithoutEvo, 'Goblin', registry, { evolutionsEnabled: false, now: 1000 });
        expect(resNoEvo.ok).toBe(true);
        expect(stateWithoutEvo.raceId).toBe('goblin');
        expect(stateWithoutEvo.raceName).toBe('Goblin');
        expect(stateWithoutEvo.raceHistory.goblin).toMatchObject({
            raceId: 'goblin',
            name: 'Goblin',
            kind: 'base',
            awakened: false,
            reclaimLocked: false,
        });
        expect(stateWithoutEvo.raceRoster.evolutions).toEqual([]);

        const stateWithEvo = createEmptyClassSystemState('chat-2', 'Fighter');
        const resWithEvo = setCharacterRace(stateWithEvo, 'Goblin', registry, { evolutionsEnabled: true, now: 2000 });
        expect(resWithEvo.ok).toBe(true);
        expect(stateWithEvo.raceId).toBe('goblin');
        expect(stateWithEvo.raceName).toBe('Goblin');
        expect(stateWithEvo.raceHistory.goblin).toBeDefined();
        expect(stateWithEvo.raceRoster.evolutions.map(e => e.name)).toEqual(['Hobgoblin', 'Goblin Lord']);
        expect(stateWithEvo.raceRoster.evolutions[0]).toMatchObject({
            raceId: 'hobgoblin',
            fromRaceId: 'goblin',
            status: 'available',
        });
    });
});

// ---------------------------------------------------------------------------
// 2. Innate Kit + Bloodline Awakening & Shared Bounded Caps
// ---------------------------------------------------------------------------

describe('2. Innate Kit + Bloodline Awakening & Shared Bounded Caps', () => {
    it('gives innate racial skills at Level 1 while keeping the awakened skill shelved until Level 5 or awakenCharacterBloodline', () => {
        const settings = makeSettings();
        const registry = settings.skillRegistry;
        upsertSkillClass(registry, makeClassCard('Paladin'));
        upsertSkillRace(registry, makeRaceCard('High Elf', {
            innateSkills: [
                { name: 'Fey Ancestry', brief: 'Passive: charm resistance.', passive: true, intent: 'passive' },
                { name: 'Starlight Step', brief: 'Active step.', utility: true, intent: 'utility', mechanics: { kind: 'special', utility: true, maxUses: 2 } },
            ],
            awakenedSkillName: 'Highblood Resonance',
            awakenedMinLevel: 5,
        }));

        const state = createEmptyClassSystemState('chat-bloodline', 'Paladin');
        setCharacterRace(state, 'High Elf', registry, { evolutionsEnabled: false });

        const lv1 = computeActiveClassLoadout(state, registry, { level: 1, racesEnabled: true });
        expect(lv1.raceSkills.map(s => s.name)).toEqual(['Fey Ancestry', 'Starlight Step']);
        expect(lv1.awakenedSkill).toBeNull();
        expect(lv1.allSkills.map(s => s.name)).toContain('Fey Ancestry');
        expect(lv1.allSkills.map(s => s.name)).toContain('Starlight Step');
        expect(lv1.allSkills.map(s => s.name)).not.toContain('Highblood Resonance');
        expect(lv1.shelvedSkills).toContain('Highblood Resonance');

        // Reaching Level 5 unlocks the Bloodline skill automatically
        const lv5 = computeActiveClassLoadout(state, registry, { level: 5, racesEnabled: true });
        expect(lv5.awakenedSkill?.name).toBe('Highblood Resonance');
        expect(lv5.raceSkills.map(s => s.name)).toEqual(['Fey Ancestry', 'Starlight Step', 'Highblood Resonance']);
        expect(lv5.allSkills.map(s => s.name)).toContain('Highblood Resonance');
        expect(lv5.shelvedSkills).not.toContain('Highblood Resonance');

        // Or awakening via story at Level 1 also unlocks the Bloodline skill
        const awakenRes = awakenCharacterBloodline(state, 'Touched ancient leyline', { level: 1, registry });
        expect(awakenRes.ok).toBe(true);
        expect(state.bloodlineAwakened).toBe(true);
        expect(state.raceHistory['high-elf'].awakened).toBe(true);

        const lv1Awakened = computeActiveClassLoadout(state, registry, { level: 1, racesEnabled: true });
        expect(lv1Awakened.awakenedSkill?.name).toBe('Highblood Resonance');
        expect(lv1Awakened.allSkills.map(s => s.name)).toContain('Highblood Resonance');
        expect(lv1Awakened.shelvedSkills).not.toContain('Highblood Resonance');
    });

    it('merges racial +1 bonuses with class tier bonuses under shared CLASS_MAX_CUMULATIVE_SAVE_BONUS (+2) and SKILL_BONUS (+3) caps', () => {
        const registry = createEmptySkillRegistry();
        upsertSkillClass(registry, makeClassCard('Warrior', {
            apprenticeBonus: { type: 'skill', target: 'Athletics', value: 1 },
            expertBonus: { type: 'save', target: 'fort', value: 1 },
        }));
        upsertSkillClass(registry, makeClassCard('Knight', {
            apprenticeBonus: { type: 'skill', target: 'Athletics', value: 1 },
            expertBonus: { type: 'save', target: 'fort', value: 1 },
        }));
        upsertSkillClass(registry, makeClassCard('Guardian', {
            apprenticeBonus: { type: 'skill', target: 'Athletics', value: 1 },
            expertBonus: { type: 'save', target: 'fort', value: 1 },
        }));
        upsertSkillRace(registry, makeRaceCard('Dwarf', {
            bonus: { type: 'save', target: 'fort', value: 1 },
        }));

        const state = createEmptyClassSystemState('chat-caps', 'Guardian');
        state.mastery = 100;
        state.history.warrior = { classId: 'warrior', name: 'Warrior', mastery: 100, mastered: true, capstoneUnlocked: true };
        state.history.knight = { classId: 'knight', name: 'Knight', mastery: 100, mastered: true, capstoneUnlocked: true };
        state.history.guardian = { classId: 'guardian', name: 'Guardian', mastery: 100, mastered: true, capstoneUnlocked: true };
        setCharacterRace(state, 'Dwarf', registry);

        const loadout = computeActiveClassLoadout(state, registry, { level: 5, racesEnabled: true });
        expect(loadout.rawBonuses.saves.fort).toBe(4); // 3 from classes + 1 from race
        expect(loadout.bonuses.saves.fort).toBe(CLASS_MAX_CUMULATIVE_SAVE_BONUS);
        expect(loadout.bonuses.skills.Athletics).toBe(CLASS_MAX_CUMULATIVE_SKILL_BONUS);

        // Also check merging when racial +1 skill pushes total over skill cap (+3)
        upsertSkillClass(registry, makeClassCard('Barbarian', {
            apprenticeBonus: { type: 'skill', target: 'Athletics', value: 1 },
            expertBonus: { type: 'save', target: 'will', value: 1 },
        }));
        state.history.barbarian = { classId: 'barbarian', name: 'Barbarian', mastery: 100, mastered: true, capstoneUnlocked: true };
        upsertSkillRace(registry, makeRaceCard('Orc', {
            bonus: { type: 'skill', target: 'Athletics', value: 1 },
        }));
        setCharacterRace(state, 'Orc', registry);

        const skillCapLoadout = computeActiveClassLoadout(state, registry, { level: 5, racesEnabled: true });
        expect(skillCapLoadout.rawBonuses.skills.Athletics).toBe(5); // 4 from classes + 1 from Orc
        expect(skillCapLoadout.bonuses.skills.Athletics).toBe(CLASS_MAX_CUMULATIVE_SKILL_BONUS);
        expect(skillCapLoadout.bonuses.saves.will).toBe(1);
    });

    it('syncClassLoadoutToRegistry registers racial skills with race and character owners', () => {
        const settings = makeSettings();
        const registry = settings.skillRegistry;
        upsertSkillClass(registry, makeClassCard('Ranger'));
        upsertSkillRace(registry, makeRaceCard('Wood Elf', {
            innateSkills: [
                { name: 'Forest Mask', brief: 'Passive: blend into foliage.', passive: true, intent: 'passive' },
            ],
            awakenedSkillName: 'Verdant Heart',
            awakenedMinLevel: 5,
        }));

        const state = createEmptyClassSystemState('chat-sync', 'Ranger');
        setCharacterRace(state, 'Wood Elf', registry);

        syncClassLoadoutToRegistry(settings, state, 'Aria', { level: 1, racesEnabled: true });
        const innateEntry = findSkillRegistryEntry(registry, 'Forest Mask', { ownerName: 'Aria' });
        expect(innateEntry).toBeTruthy();
        expect(innateEntry.owners).toEqual(
            expect.arrayContaining([
                { type: 'character', name: 'Aria' },
                { type: 'race', name: 'Wood Elf' },
            ]),
        );

        const awakenedEntryBefore = findSkillRegistryEntry(registry, 'Verdant Heart');
        expect(awakenedEntryBefore).toBeNull();

        awakenCharacterBloodline(state, 'Forest shrine blessing', { level: 2, registry });
        syncClassLoadoutToRegistry(settings, state, 'Aria', { level: 2, racesEnabled: true });
        const awakenedEntryAfter = findSkillRegistryEntry(registry, 'Verdant Heart', { ownerName: 'Aria' });
        expect(awakenedEntryAfter).toBeTruthy();
        expect(awakenedEntryAfter.owners).toEqual(
            expect.arrayContaining([
                { type: 'character', name: 'Aria' },
                { type: 'race', name: 'Wood Elf' },
            ]),
        );
    });
});

// ---------------------------------------------------------------------------
// 3. Racial Evolutions & Clean Replacement
// ---------------------------------------------------------------------------

describe('3. Racial Evolutions & Clean Replacement', () => {
    it('evolveCharacterRace replaces prior race skills, shelves old skills, updates raceHistory & roster, and fulfills matching raceAmbition', () => {
        const settings = makeSettings();
        const registry = settings.skillRegistry;
        upsertSkillClass(registry, makeClassCard('Fighter'));
        upsertSkillRace(registry, makeRaceCard('Goblin', {
            innateSkills: [
                { name: 'Nimble Escape', brief: 'Passive: slip out of melee.', passive: true, intent: 'passive' },
                { name: 'Sneaky Jab', brief: 'Opportunistic strike.', kind: 'attack', damage: '1d6+1', range: 1, maxUses: 2 },
            ],
            bonus: { type: 'save', target: 'ref', value: 1 },
            awakenedSkillName: 'Pack Cunning',
            evolutionSeeds: [
                { name: 'Hobgoblin', condition: 'Awaken bloodline and lead a warband.' },
                { name: 'Bugbear', condition: 'Grow in size and ambush a giant.' },
            ],
        }));
        upsertSkillRace(registry, makeRaceCard('Hobgoblin', {
            kind: 'evolution',
            innateSkills: [
                { name: 'Martial Discipline', brief: 'Passive: iron formation focus.', passive: true, intent: 'passive' },
                { name: 'Commanding Blow', brief: 'Disciplined warlord strike.', kind: 'attack', damage: '1d8+2', range: 1, maxUses: 2 },
            ],
            bonus: { type: 'save', target: 'fort', value: 1 },
            awakenedSkillName: 'Warlord Authority',
            evolutionSeeds: [
                { name: 'Hobgoblin Warlord', condition: 'Unite three clans under one banner.' },
            ],
        }));

        const state = createEmptyClassSystemState('chat-evo', 'Fighter');
        setCharacterRace(state, 'Goblin', registry, { evolutionsEnabled: true, now: 1000 });
        awakenCharacterBloodline(state, 'Led the cave defense', { level: 3, registry, now: 1100 });
        syncClassLoadoutToRegistry(settings, state, 'Vex', { level: 3, racesEnabled: true });
        expect(findSkillRegistryEntry(registry, 'Nimble Escape', { ownerName: 'Vex' })).toBeTruthy();
        expect(findSkillRegistryEntry(registry, 'Pack Cunning', { ownerName: 'Vex' })).toBeTruthy();

        setLineageAmbition(state, 'Hobgoblin', { kind: 'evolution', registry, level: 3, now: 1200 });
        expect(state.raceAmbition?.targetRaceId).toBe('hobgoblin');

        const evoRes = evolveCharacterRace(state, 'Hobgoblin', registry, {
            evolutionsEnabled: true,
            level: 3,
            reason: 'Ascended through discipline',
            now: 1300,
        });
        expect(evoRes.ok).toBe(true);
        expect(evoRes.oldRaceId).toBe('goblin');
        expect(evoRes.newRaceId).toBe('hobgoblin');
        expect(evoRes.ambitionFulfilled).toBe(true);
        expect(state.raceAmbition).toBeNull();
        expect(state.raceId).toBe('hobgoblin');
        expect(state.raceName).toBe('Hobgoblin');
        expect(state.bloodlineAwakened).toBe(false);

        // History preserves both Goblin (with prior awakened flag) and Hobgoblin (kind: evolution)
        expect(state.raceHistory.goblin.awakened).toBe(true);
        expect(state.raceHistory.hobgoblin).toMatchObject({
            raceId: 'hobgoblin',
            name: 'Hobgoblin',
            kind: 'evolution',
        });

        // Stale Goblin evolutions pruned; new Hobgoblin seeds added
        expect(state.raceRoster.evolutions.map(e => e.name)).toEqual(['Hobgoblin Warlord']);

        // Loadout cleanly replaces Goblin skills with Hobgoblin skills and shelves Goblin skills
        const loadout = computeActiveClassLoadout(state, registry, { level: 3, racesEnabled: true });
        expect(loadout.allSkills.map(s => s.name)).toContain('Martial Discipline');
        expect(loadout.allSkills.map(s => s.name)).toContain('Commanding Blow');
        expect(loadout.allSkills.map(s => s.name)).not.toContain('Nimble Escape');
        expect(loadout.allSkills.map(s => s.name)).not.toContain('Pack Cunning');
        expect(loadout.shelvedSkills).toEqual(expect.arrayContaining(['Nimble Escape', 'Sneaky Jab', 'Pack Cunning']));
        expect(loadout.bonuses.saves).toEqual({ fort: 1, ref: 0, will: 0 });

        // Syncing detaches character ownership from prior Goblin skills
        syncClassLoadoutToRegistry(settings, state, 'Vex', { level: 3, racesEnabled: true });
        const oldGoblinSkill = findSkillRegistryEntry(registry, 'Nimble Escape');
        expect(oldGoblinSkill.owners.some(o => o.type === 'character' && o.name === 'Vex')).toBe(false);
        const newHobgoblinSkill = findSkillRegistryEntry(registry, 'Martial Discipline', { ownerName: 'Vex' });
        expect(newHobgoblinSkill).toBeTruthy();
    });

    it('keeps raceAmbition and state.ambition (Class Ambition) in independent slots without overwriting each other', () => {
        const registry = createEmptySkillRegistry();
        upsertSkillClass(registry, makeClassCard('Squire'));
        upsertSkillRace(registry, makeRaceCard('Goblin'));

        const state = createEmptyClassSystemState('chat-dual-ambition', 'Squire');
        setCharacterRace(state, 'Goblin', registry);

        const classAmb = setClassAmbition(state, 'Paladin', { kind: 'promotion', registry, level: 2 });
        const raceAmb = setLineageAmbition(state, 'Hobgoblin', { kind: 'evolution', registry, level: 2 });

        expect(classAmb.ok).toBe(true);
        expect(raceAmb.ok).toBe(true);
        expect(state.ambition?.targetName).toBe('Paladin');
        expect(state.raceAmbition?.targetName).toBe('Hobgoblin');

        // Fulfilling raceAmbition via evolution leaves class ambition intact
        evolveCharacterRace(state, 'Hobgoblin', registry, { level: 2 });
        expect(state.raceAmbition).toBeNull();
        expect(state.ambition?.targetName).toBe('Paladin');
    });
});

// ---------------------------------------------------------------------------
// 4. Toggleable Forms (Additive Aspect vs Full-Shift) & Forced Transformations
// ---------------------------------------------------------------------------

describe('4. Toggleable Forms (Additive Aspect vs Full-Shift) & Forced Species Transformations', () => {
    it('handles Additive Aspect Form (replaceSkills: false) keeping class + racial skills and shelving form skills when ended', () => {
        const settings = makeSettings();
        const registry = settings.skillRegistry;
        upsertSkillClass(registry, makeClassCard('Paladin'));
        upsertSkillRace(registry, makeRaceCard('Dragonkin'));
        upsertSkillForm(registry, makeFormCard('Dragon Aspect', {
            replaceSkills: false,
            skills: [
                { name: 'Aspect Scales', brief: 'Passive: radiant draconic scales.', passive: true, intent: 'passive' },
                { name: 'Aspect Breath', brief: 'Scorching flame cone.', kind: 'attack', damage: '2d6+1', range: 3, maxUses: 2 },
            ],
        }));

        const state = createEmptyClassSystemState('chat-aspect', 'Paladin');
        setCharacterRace(state, 'Dragonkin', registry);
        upsertTransformationOption(state, { name: 'Dragon Aspect', status: 'unlocked', replaceSkills: false });

        const activeRes = setActiveTransformationForm(state, 'Dragon Aspect', registry);
        expect(activeRes.ok).toBe(true);
        expect(state.activeFormId).toBe('dragon-aspect');

        const loadout = computeActiveClassLoadout(state, registry, { level: 1, racesEnabled: true });
        expect(loadout.formReplacesSkills).toBe(false);
        expect(loadout.allSkills.map(s => s.name)).toEqual(
            expect.arrayContaining(['Paladin Stance', 'Dragonkin Sense', 'Dragonkin Surge', 'Aspect Scales', 'Aspect Breath']),
        );

        syncClassLoadoutToRegistry(settings, state, 'Aria', { level: 1, racesEnabled: true });
        const formEntry = findSkillRegistryEntry(registry, 'Aspect Breath', { ownerName: 'Aria' });
        expect(formEntry.owners).toEqual(
            expect.arrayContaining([
                { type: 'character', name: 'Aria' },
                { type: 'form', name: 'Dragon Aspect' },
            ]),
        );

        const clearRes = clearActiveTransformationForm(state, { reason: 'Calm restored' });
        expect(clearRes.ok).toBe(true);
        expect(clearRes.cleared).toBe(true);
        expect(state.activeFormId).toBe('');

        const afterEnd = computeActiveClassLoadout(state, registry, { level: 1, racesEnabled: true });
        expect(afterEnd.allSkills.map(s => s.name)).toContain('Paladin Stance');
        expect(afterEnd.allSkills.map(s => s.name)).toContain('Dragonkin Sense');
        expect(afterEnd.allSkills.map(s => s.name)).not.toContain('Aspect Scales');
        expect(afterEnd.shelvedSkills).toEqual(expect.arrayContaining(['Aspect Scales', 'Aspect Breath']));

        syncClassLoadoutToRegistry(settings, state, 'Aria', { level: 1, racesEnabled: true });
        const shelvedFormSkill = findSkillRegistryEntry(registry, 'Aspect Breath');
        expect(shelvedFormSkill.owners.some(o => o.type === 'character' && o.name === 'Aria')).toBe(false);
    });

    it('handles Full-Shift Form (replaceSkills: true) shelving normal skills temporarily and restoring them on end', () => {
        const settings = makeSettings();
        const registry = settings.skillRegistry;
        upsertSkillClass(registry, makeClassCard('Warrior'));
        upsertSkillRace(registry, makeRaceCard('Human'));
        upsertSkillForm(registry, makeFormCard('Werewolf Form', {
            replaceSkills: true,
            skills: [
                { name: 'Rending Claws', brief: 'Feral claw slash.', kind: 'attack', damage: '1d10+3', range: 1, maxUses: 3 },
                { name: 'Lunar Howl', brief: 'Terrifying feral howl.', kind: 'buff', attackBonus: 2, rounds: 2, maxUses: 2 },
            ],
        }));

        const state = createEmptyClassSystemState('chat-werewolf', 'Warrior');
        state.mastery = 100;
        state.history.warrior = { classId: 'warrior', name: 'Warrior', mastery: 100, mastered: true, capstoneUnlocked: true };
        setCharacterRace(state, 'Human', registry);
        awakenCharacterBloodline(state, 'Awakened human grit', { level: 5, registry });

        // First sync normal skills so they exist on Aria
        syncClassLoadoutToRegistry(settings, state, 'Aria', { level: 5, racesEnabled: true });
        expect(findSkillRegistryEntry(registry, 'Warrior Stance', { ownerName: 'Aria' })).toBeTruthy();

        // Shift into Full-Shift Werewolf Form
        upsertTransformationOption(state, { name: 'Werewolf Form', status: 'unlocked', replaceSkills: true });
        const shiftRes = setActiveTransformationForm(state, 'Werewolf Form', registry);
        expect(shiftRes.ok).toBe(true);

        const shiftedLoadout = computeActiveClassLoadout(state, registry, { level: 5, racesEnabled: true });
        expect(shiftedLoadout.formReplacesSkills).toBe(true);
        expect(shiftedLoadout.allSkills.map(s => s.name)).toEqual(['Rending Claws', 'Lunar Howl']);
        expect(shiftedLoadout.shelvedSkills).toEqual(
            expect.arrayContaining(['Warrior Stance', 'Warrior Apex', 'Human Sense', 'Human Bloodline']),
        );

        syncClassLoadoutToRegistry(settings, state, 'Aria', { level: 5, racesEnabled: true });
        expect(findSkillRegistryEntry(registry, 'Warrior Stance').owners.some(o => o.type === 'character' && o.name === 'Aria')).toBe(false);
        expect(findSkillRegistryEntry(registry, 'Rending Claws', { ownerName: 'Aria' })).toBeTruthy();

        // Ending the form restores all normal class, capstone, and racial skills cleanly
        clearActiveTransformationForm(state);
        const restoredLoadout = computeActiveClassLoadout(state, registry, { level: 5, racesEnabled: true });
        expect(restoredLoadout.formReplacesSkills).toBe(false);
        expect(restoredLoadout.allSkills.map(s => s.name)).toEqual(
            expect.arrayContaining(['Warrior Stance', 'Warrior Apex', 'Human Sense', 'Human Surge', 'Human Bloodline']),
        );
        expect(restoredLoadout.allSkills.map(s => s.name)).not.toContain('Rending Claws');
        expect(restoredLoadout.shelvedSkills).toEqual(expect.arrayContaining(['Rending Claws', 'Lunar Howl']));

        syncClassLoadoutToRegistry(settings, state, 'Aria', { level: 5, racesEnabled: true });
        expect(findSkillRegistryEntry(registry, 'Warrior Stance', { ownerName: 'Aria' })).toBeTruthy();
        expect(findSkillRegistryEntry(registry, 'Rending Claws').owners.some(o => o.type === 'character' && o.name === 'Aria')).toBe(false);
    });

    it('handles Forced Species Transformation sealing prior race, blocking casual reclaim until unlockReclaimRace, and restoring awakened flag', () => {
        const registry = createEmptySkillRegistry();
        upsertSkillRace(registry, makeRaceCard('High Elf'));
        upsertSkillRace(registry, makeRaceCard('Slime', { kind: 'forced' }));

        const state = createEmptyClassSystemState('chat-forced', 'Mage');
        setCharacterRace(state, 'High Elf', registry, { now: 1000 });
        awakenCharacterBloodline(state, 'Starlight Rite', { level: 4, registry, now: 1100 });
        expect(state.bloodlineAwakened).toBe(true);

        const forcedRes = applyForcedRaceChange(state, 'Slime', 'Alchemical vat curse', registry, { now: 1200 });
        expect(forcedRes.ok).toBe(true);
        expect(state.raceId).toBe('slime');
        expect(state.bloodlineAwakened).toBe(false);
        expect(state.forcedRaceArc).toMatchObject({
            raceId: 'slime',
            raceName: 'Slime',
            priorRaceId: 'high-elf',
            priorRaceName: 'High Elf',
            cause: 'Alchemical vat curse',
        });
        expect(state.raceHistory['high-elf']).toMatchObject({
            awakened: true,
            reclaimLocked: true,
            reclaimSealedBy: 'slime',
            reclaimReason: 'Alchemical vat curse',
            reclaimUnlocked: false,
        });

        // Casual reclaim is blocked while sealed
        const blocked = reclaimCharacterRace(state, 'High Elf', registry);
        expect(blocked.ok).toBe(false);
        expect(blocked.blocked).toBe(true);
        expect(state.raceId).toBe('slime');

        // Unlocking reclaim unseals the race and allows restoration of original race + prior awakened flag
        const unlockRes = unlockReclaimRace(state, 'High Elf', 'Purified at the Moonwell', { registry, now: 1300 });
        expect(unlockRes.ok).toBe(true);
        expect(state.raceHistory['high-elf'].reclaimUnlocked).toBe(true);

        const reclaimRes = reclaimCharacterRace(state, 'High Elf', registry, { reason: 'Moonwell cleansing', now: 1400 });
        expect(reclaimRes.ok).toBe(true);
        expect(reclaimRes.raceId).toBe('high-elf');
        expect(reclaimRes.awakened).toBe(true);
        expect(state.raceId).toBe('high-elf');
        expect(state.raceName).toBe('High Elf');
        expect(state.bloodlineAwakened).toBe(true);
        expect(state.forcedRaceArc).toBeNull();
        expect(state.raceHistory['high-elf'].reclaimLocked).toBe(false);
    });
});

// ---------------------------------------------------------------------------
// 5. Lineage Ambition & Hidden Lineage Hooks + Strict Deduplication
// ---------------------------------------------------------------------------

describe('5. Lineage Ambition & Hidden Lineage Hooks + Strict Deduplication', () => {
    it('parseClassSystemAnnotations parses all race, evolution, transformation, and lineage hook annotations with [CharName] & [step-id]', () => {
        const text = [
            '*(Race [Lyra]: High Elf)*',
            '*(Bloodline awakened [Lyra]: High Elf — Ancient starlight stirred)*',
            '*(Evolution option revealed: Arch-Elf. Condition: Commune with the elder leyline)*',
            '*(Evolution option updated: Arch-Elf. New condition: Attune at the silver spire)*',
            '*(Evolution option ready: Arch-Elf. Reason: Leyline answered)*',
            '*(Evolution option lost: Dark Elf. Reason: Sun oath sworn)*',
            '*(Race evolution: High Elf -> Arch-Elf. Reason: Crowned by starlight)*',
            '*(Forced race change [Kael]: Human => Werewolf. Cause: Moonlit curse)*',
            '*(Race reclaimed [Kael]: Human. Reason: Silver wolfsbane tonic)*',
            '*(Transformation discovered: Dragon Aspect. Condition: Drink wyrmfire ember)*',
            '*(Transformation unlocked: Dragon Aspect. Reason: Ember absorbed)*',
            '*(Transformation active: Dragon Aspect)*',
            '*(Transformation ended: Dragon Aspect)*',
            '*(Transformation lost: Abyssal Form. Reason: Altar shattered)*',
            '*(Lineage ambition set [Lyra]: Sidhe Noble)*',
            '*(Lineage ambition progress [Lyra]: Sidhe Noble [evolution-catalyst]. Milestone: Claimed the silver crown)*',
            '<!-- Lineage hook [Lyra]: Sidhe Noble [evolution-catalyst] — Whispered rumor of a hidden fey gate -->',
            '<!-- Lineage hook closed [Lyra]: Sidhe Noble [evolution-catalyst] — Gate sealed by winter wards -->',
            '*(Lineage ambition cleared [Lyra]: Sidhe Noble)*',
        ].join('\n');

        const events = parseClassSystemAnnotations(text);
        expect(events.map(e => e.type)).toEqual([
            'race_set',
            'bloodline_awakened',
            'evolution_revealed',
            'evolution_updated',
            'evolution_ready',
            'evolution_lost',
            'race_evolution',
            'forced_race_change',
            'race_reclaimed',
            'transformation_discovered',
            'transformation_unlocked',
            'transformation_active',
            'transformation_ended',
            'transformation_lost',
            'lineage_ambition_set',
            'lineage_ambition_progress',
            'lineage_hook',
            'lineage_hook_closed',
            'lineage_ambition_cleared',
        ]);

        expect(events[0]).toMatchObject({ type: 'race_set', targetCharacter: 'Lyra', raceName: 'High Elf' });
        expect(events[6]).toMatchObject({ type: 'race_evolution', oldRace: 'High Elf', newRace: 'Arch-Elf', reason: 'Crowned by starlight' });
        expect(events[7]).toMatchObject({ type: 'forced_race_change', targetCharacter: 'Kael', oldRace: 'Human', newRace: 'Werewolf', cause: 'Moonlit curse' });
        expect(events[15]).toMatchObject({ type: 'lineage_ambition_progress', targetCharacter: 'Lyra', targetName: 'Sidhe Noble', stepId: 'evolution-catalyst', milestone: 'Claimed the silver crown' });
        expect(events[16]).toMatchObject({ type: 'lineage_hook', targetCharacter: 'Lyra', targetName: 'Sidhe Noble', stepId: 'evolution-catalyst', summary: 'Whispered rumor of a hidden fey gate' });
        expect(events[17]).toMatchObject({ type: 'lineage_hook_closed', targetCharacter: 'Lyra', targetName: 'Sidhe Noble', stepId: 'evolution-catalyst', summary: 'Gate sealed by winter wards' });
    });

    it('recordLineageHook deduplicates, enforces MAX_HOOKS_PER_STEP (3), rejects alreadyDone/mechanicalStep, and advanceLineageAmbitionStep resolves active hooks cleanly', () => {
        const state = createEmptyClassSystemState('chat-hooks', 'Fighter');
        setCharacterRace(state, 'Goblin');
        setLineageAmbition(state, 'Hobgoblin', {
            kind: 'evolution',
            steps: [
                { id: 'awaken-goblin', label: 'Awaken Goblin bloodline', type: 'mechanical', rule: { kind: 'bloodline_awakened', raceId: 'goblin' } },
                { id: 'rally-clan', label: 'Unite the scattered goblin warband', type: 'narrative' },
                { id: 'prove-warlord', label: 'Defeat the rival chieftain in single combat', type: 'narrative' },
            ],
            now: 1000,
        });

        // Mechanical step rejected by both recordLineageHook and advanceLineageAmbitionStep
        expect(recordLineageHook(state, 'Find bloodline shrine', { stepId: 'awaken-goblin' })).toMatchObject({ ok: false, mechanicalStep: true });
        expect(advanceLineageAmbitionStep(state, 'Bloodline stirred', 'awaken-goblin')).toMatchObject({ ok: false, mechanicalStep: true });

        // Deduplication on exact/overlapping hook
        const h1 = recordLineageHook(state, 'Scout reports a scattered warband near the ridge', { stepId: 'rally-clan', now: 1001 });
        expect(h1.ok).toBe(true);
        expect(h1.deduplicated).toBe(false);
        const hDup = recordLineageHook(state, 'Scout reports a scattered warband near the ridge', { stepId: 'rally-clan', now: 1002 });
        expect(hDup.ok).toBe(true);
        expect(hDup.deduplicated).toBe(true);

        // Enforce CLASS_AMBITION_MAX_HOOKS_PER_STEP (3 active): adding 4th auto-closes oldest
        recordLineageHook(state, 'Banner fragment discovered in the old watchtower', { stepId: 'rally-clan', now: 1003 });
        recordLineageHook(state, 'Former scout offers to guide the warband truce', { stepId: 'rally-clan', now: 1004 });
        recordLineageHook(state, 'Drum signal echoes across the canyon pass', { stepId: 'rally-clan', now: 1005 });

        const rallyStep = state.raceAmbition.steps.find(s => s.id === 'rally-clan');
        const activeHooks = rallyStep.hooks.filter(h => h.status === 'active');
        const closedHooks = rallyStep.hooks.filter(h => h.status === 'closed');
        expect(CLASS_AMBITION_MAX_HOOKS_PER_STEP).toBe(3);
        expect(activeHooks).toHaveLength(3);
        expect(closedHooks).toHaveLength(1);
        expect(closedHooks[0].closedReason).toBe('Superseded by newer lead');

        // Completing step resolves all remaining active hooks on that step
        const adv = advanceLineageAmbitionStep(state, 'United the scattered warband at the ridge', 'rally-clan', { now: 1006 });
        expect(adv.ok).toBe(true);
        expect(rallyStep.done).toBe(true);
        expect(rallyStep.hooks.filter(h => h.status === 'active')).toHaveLength(0);
        expect(rallyStep.hooks.filter(h => h.status === 'resolved')).toHaveLength(3);

        // Repeating already-completed step returns alreadyDone: true without falling through to 'prove-warlord'
        const repeatById = advanceLineageAmbitionStep(state, 'Again united warband', 'rally-clan');
        expect(repeatById).toMatchObject({ ok: false, alreadyDone: true });
        const repeatByText = advanceLineageAmbitionStep(state, 'United the scattered goblin warband', '');
        expect(repeatByText).toMatchObject({ ok: false, alreadyDone: true });
        expect(state.raceAmbition.steps.find(s => s.id === 'prove-warlord').done).toBe(false);

        // Recording a hook on an already-completed step is rejected
        expect(recordLineageHook(state, 'Late rumor about the warband', { stepId: 'rally-clan' })).toMatchObject({ ok: false, alreadyDone: true });
    });

    it('applyClassSystemAnnotations honors feature gates and [CharName] companion routing', () => {
        const registry = createEmptySkillRegistry();
        const prose = [
            '*(Race: High Elf)*',
            '*(Evolution option revealed: Arch-Elf. Condition: Leyline trial)*',
            '*(Transformation discovered: Starlight Aspect. Condition: Night sky)*',
            '*(Race [Lyra]: Tiefling)*',
            '*(Bloodline awakened [Lyra]: Tiefling — Infernal spark)*',
        ].join('\n');

        // 1. racesEnabled: false blocks everything race-related
        const sDisabled = createEmptyClassSystemState('chat-gate-1', 'Wizard');
        applyClassSystemAnnotations(sDisabled, prose, registry, {
            racesEnabled: false,
            evolutionsEnabled: true,
            transformationsEnabled: true,
            trackCompanions: true,
        });
        expect(sDisabled.raceId).toBe('');
        expect(sDisabled.companions.lyra).toBeUndefined();

        // 2. racesEnabled: true, evolutionsEnabled: false, transformationsEnabled: false
        const sPartial = createEmptyClassSystemState('chat-gate-2', 'Wizard');
        applyClassSystemAnnotations(sPartial, prose, registry, {
            racesEnabled: true,
            evolutionsEnabled: false,
            transformationsEnabled: false,
            trackCompanions: false,
        });
        expect(sPartial.raceId).toBe('high-elf');
        expect(sPartial.raceRoster.evolutions).toEqual([]);
        expect(sPartial.raceRoster.transformations).toEqual([]);
        expect(sPartial.companions.lyra).toBeUndefined();

        // 3. Full gates + trackCompanions: true routes [Lyra] to state.companions.lyra
        const sEnabled = createEmptyClassSystemState('chat-gate-3', 'Wizard');
        applyClassSystemAnnotations(sEnabled, prose, registry, {
            racesEnabled: true,
            evolutionsEnabled: true,
            transformationsEnabled: true,
            trackCompanions: true,
        });
        expect(sEnabled.raceId).toBe('high-elf');
        expect(sEnabled.raceRoster.evolutions.map(e => e.name)).toEqual(['Arch-Elf']);
        expect(sEnabled.raceRoster.transformations.map(t => t.name)).toEqual(['Starlight Aspect']);
        expect(sEnabled.companions.lyra).toMatchObject({
            name: 'Lyra',
            raceId: 'tiefling',
            raceName: 'Tiefling',
            bloodlineAwakened: true,
        });
    });
});

// ---------------------------------------------------------------------------
// 6. Compilers & Fallbacks (Lewd Gate Strictness)
// ---------------------------------------------------------------------------

describe('6. Compilers & Fallbacks (Lewd Gate Strictness)', () => {
    beforeEach(() => {
        sendStateRequest.mockReset();
    });

    it('buildFallbackRaceCard and buildFallbackTransformationForm respect allowLewdClasses strictly and ignore lewdCombatEnabled', () => {
        // lewdCombatEnabled: true alone must NEVER enable lewd templates
        const nonLewdRace = buildFallbackRaceCard('Succubus', {
            allowLewdClasses: false,
            lewdCombatEnabled: true,
        });
        expect(nonLewdRace.lewdCompatible).toBe(false);
        expect(nonLewdRace.tags).not.toContain('lewd');
        expect(nonLewdRace.innateSkills.some(s => s.mechanics?.resource === 'willpower')).toBe(false);

        const nonLewdForm = buildFallbackTransformationForm('Succubus Form', {
            allowLewdClasses: false,
            lewdCombatEnabled: true,
        });
        expect(nonLewdForm.skills.some(s => s.mechanics?.resource === 'willpower')).toBe(false);

        // allowLewdClasses: true enables lewd templates even when lewdCombatEnabled is false
        const lewdRace = buildFallbackRaceCard('Succubus', {
            allowLewdClasses: true,
            lewdCombatEnabled: false,
        });
        expect(lewdRace.lewdCompatible).toBe(true);
        expect(lewdRace.tags).toContain('lewd');
        expect(lewdRace.innateSkills.some(s => s.mechanics?.resource === 'willpower')).toBe(true);

        const lewdForm = buildFallbackTransformationForm('Succubus Form', {
            allowLewdClasses: true,
            lewdCombatEnabled: false,
        });
        expect(lewdForm.skills.some(s => s.mechanics?.resource === 'willpower')).toBe(true);
    });

    it('compileRaceCardWithAgent and compileTransformationFormWithAgent cache into registry.races / registry.forms (LLM + fallback paths)', async () => {
        const settings = makeSettings({
            classSystemAllowLewdClasses: false,
            lewdCombatEnabled: true,
        });

        sendStateRequest.mockResolvedValueOnce(JSON.stringify({
            name: 'Moon Elf',
            brief: 'Graceful nocturnal elves.',
            kind: 'base',
            lewdCompatible: true, // Should be forced false because classSystemAllowLewdClasses === false
            traits: { summary: 'Moonlit vision', affinities: ['lunar'], weaknesses: ['iron'] },
            innateSkills: [
                { name: 'Moonlit Eyes', brief: 'Passive darkvision.', passive: true, intent: 'passive' },
            ],
            bonus: { type: 'skill', target: 'Stealth', value: 3 }, // Clamped to +1
            awakened: {
                minLevel: 5,
                skill: { name: 'Lunar Ascension', brief: 'Passive lunar aura.', passive: true, intent: 'passive' },
            },
            evolutionSeeds: [{ name: 'Astral Elf', condition: 'Commune under an eclipse.' }],
        }));

        const raceRes = await compileRaceCardWithAgent('Moon Elf', {}, settings, { skipLorebooks: true });
        expect(raceRes.ok).toBe(true);
        expect(raceRes.fallback).toBe(false);
        expect(raceRes.fromCache).toBe(false);
        expect(raceRes.raceCard.lewdCompatible).toBe(false);
        expect(raceRes.raceCard.bonus.value).toBe(1);
        expect(findSkillRace(settings.skillRegistry, 'Moon Elf')).toBeTruthy();

        // Second call hits cache without invoking sendStateRequest
        const cachedRaceRes = await compileRaceCardWithAgent('Moon Elf', {}, settings, { skipLorebooks: true });
        expect(cachedRaceRes.fromCache).toBe(true);
        expect(sendStateRequest).toHaveBeenCalledTimes(1);

        // Fallback path on network/LLM failure still caches into registry.forms
        sendStateRequest.mockRejectedValueOnce(new Error('LLM offline'));
        const formRes = await compileTransformationFormWithAgent('Dragon Aspect', {}, settings, { skipLorebooks: true });
        expect(formRes.ok).toBe(true);
        expect(formRes.fallback).toBe(true);
        expect(formRes.form.replaceSkills).toBe(false);
        expect(findSkillForm(settings.skillRegistry, 'Dragon Aspect')).toBeTruthy();

        const cachedFormRes = await compileTransformationFormWithAgent('Dragon Aspect', {}, settings, { skipLorebooks: true });
        expect(cachedFormRes.fromCache).toBe(true);
        expect(sendStateRequest).toHaveBeenCalledTimes(2);
    });
});

// ---------------------------------------------------------------------------
// 7. Codex 3-Tab UI Markup
// ---------------------------------------------------------------------------

describe('7. Codex 3-Tab UI Markup', () => {
    it('omits .rt-cs-main-tabs when classSystemRacesEnabled is false, and renders 3 tabs when true', () => {
        const state = createEmptyClassSystemState('chat-ui-tabs', 'Paladin');
        const registry = createEmptySkillRegistry();

        const disabledMarkup = buildClassCodexMarkup(state, registry, makeSettings({ classSystemRacesEnabled: false }));
        expect(disabledMarkup).not.toContain('rt-cs-main-tabs');

        const enabledMarkup = buildClassCodexMarkup(state, registry, makeSettings({ classSystemRacesEnabled: true }));
        expect(enabledMarkup).toContain('rt-cs-main-tabs');
        expect(enabledMarkup).toContain('Classes');
        expect(enabledMarkup).toContain('Lineage &amp; Forms');
        expect(enabledMarkup).toContain('Race Encyclopedia');
    });

    it('renders Lineage & Forms tab with Active Race Card, Bloodline Awakening, collapsed hooks drawer, Evolutions, Active Form banner, and Lineage History', () => {
        const settings = makeSettings();
        const registry = settings.skillRegistry;

        upsertSkillRace(registry, makeRaceCard('High Elf', {
            innateSkills: [{ name: 'Fey Ancestry', brief: 'Charm resilience.', passive: true, intent: 'passive' }],
            awakenedSkillName: 'Highblood Resonance',
            evolutionSeeds: [{ name: 'Arch-Elf', condition: 'Commune with an elder leyline.' }],
        }));
        upsertSkillRace(registry, makeRaceCard('Human'));
        upsertSkillForm(registry, makeFormCard('Dragon Aspect', { replaceSkills: false }));

        const state = createEmptyClassSystemState('chat-ui-lineage', 'Paladin');
        setCharacterRace(state, 'Human', registry, { now: 1000 });
        evolveCharacterRace(state, 'High Elf', registry, { evolutionsEnabled: true, now: 1100 });
        upsertTransformationOption(state, { name: 'Dragon Aspect', status: 'unlocked', replaceSkills: false });
        setActiveTransformationForm(state, 'Dragon Aspect', registry, { now: 1200 });
        setLineageAmbition(state, 'Arch-Elf', { kind: 'evolution', registry, level: 2, now: 1300 });
        recordLineageHook(state, 'Rumor of a hidden starlit leyline', { stepId: 'evolution-catalyst', now: 1301 });

        const html = buildClassCodexMarkup(state, registry, settings, { activeTab: 'lineage', level: 2 });

        // Active Race Card + Bloodline Awakening
        expect(html).toContain('High Elf');
        expect(html).toContain('Bloodline Latent');
        expect(html).toContain('Bloodline Awakening');
        expect(html).toContain('Highblood Resonance');

        // Collapsed hooks drawer (without open attribute)
        expect(html).toContain('<details class="rt-cs-hooks-drawer">');
        expect(html).not.toContain('<details class="rt-cs-hooks-drawer" open');
        expect(html).toContain('Rumor of a hidden starlit leyline');

        // Evolutions section
        expect(html).toContain('Racial Evolutions');
        expect(html).toContain('Arch-Elf');

        // Transformations active form banner
        expect(html).toContain('rt-cs-form-active-banner');
        expect(html).toContain('Active Form: Dragon Aspect');
        expect(html).toContain('Additive Aspect');

        // Lineage History
        expect(html).toContain('Lineage History &amp; Sealed Races');
        expect(html).toContain('Human');
    });

    it('renders Race Encyclopedia tab with compiled races + character holders and forms with Additive Aspect / Full-Shift badges', () => {
        const settings = makeSettings();
        const registry = settings.skillRegistry;

        upsertSkillRace(registry, makeRaceCard('High Elf'));
        upsertSkillRace(registry, makeRaceCard('Tiefling'));
        upsertSkillForm(registry, makeFormCard('Dragon Aspect', { replaceSkills: false }));
        upsertSkillForm(registry, makeFormCard('Werewolf Form', { replaceSkills: true }));

        const state = createEmptyClassSystemState('chat-ui-encyc', 'Paladin');
        setCharacterRace(state, 'High Elf', registry);
        state.companions.lyra = {
            id: 'lyra',
            name: 'Lyra',
            role: 'party',
            paused: false,
            activeClassId: 'cleric',
            activeClassName: 'Cleric',
            mastery: 0,
            tier: 'novice',
            capstonePending: false,
            history: {},
            roster: { promotions: [], hybrids: [], discoverables: [] },
            ambition: null,
            forcedArc: null,
            raceId: 'tiefling',
            raceName: 'Tiefling',
            bloodlineAwakened: false,
            raceHistory: {},
            forcedRaceArc: null,
            raceRoster: { evolutions: [], transformations: [] },
            activeFormId: '',
            activeFormName: '',
            raceAmbition: null,
            recentEvents: [],
        };

        const html = buildClassCodexMarkup(state, registry, settings, {
            activeTab: 'encyclopedia',
            pcName: 'Aria',
        });

        expect(html).toContain('Registered Races (2)');
        expect(html).toContain('Active on:</strong> Aria');
        expect(html).toContain('Active on:</strong> Lyra');
        expect(html).toContain('Transformation Forms (2)');
        expect(html).toContain('Dragon Aspect');
        expect(html).toContain('Additive Aspect');
        expect(html).toContain('Werewolf Form');
        expect(html).toContain('Full-Shift');
    });
});
