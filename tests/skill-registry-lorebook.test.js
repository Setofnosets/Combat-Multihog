import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getSettings } from '../state-manager.js';
import {
    createEmptySkillRegistry,
    deleteSkillRace,
    findSkillClass,
    findSkillRace,
    findSkillRegistryEntry,
    upsertSkillClass,
    upsertSkillRace,
    upsertSkillRegistryEntry,
} from '../src/features/skill-registry/skill-registry.js';
import {
    hydrateSkillRegistryFromLorebook,
    mirrorSkillRegistryToLorebook,
} from '../src/features/skill-registry/skill-lorebook.js';
import { persistSkillRegistry } from '../src/features/skill-registry/skill-registry-store.js';

const baseContext = globalThis.SillyTavern.getContext;
const baseChatId = globalThis._rpgCurrentChatId;
let savedBook = null;
let ctx = null;

beforeEach(() => {
    globalThis._rpgCurrentChatId = () => 'vitest-chat';
    const settings = getSettings();
    for (const key of Object.keys(settings)) delete settings[key];
    Object.assign(settings, {
        chatStates: {},
        routerCampaignPrefix: 'TestCampaign',
        routerCampaignPrefixOverride: 'TestCampaign',
        routerCampaignPrefixOverrideAnchorChatId: 'vitest-chat',
        skillRegistry: createEmptySkillRegistry(),
        skillRegistryLorebookMirror: true,
        skillRegistryLorebookKeywords: false,
        routerDefaultOrder: 100,
        routerDefaultPosition: 0,
        routerDefaultDepth: 4,
    });
    savedBook = null;
    ctx = {
        extensionSettings: settings,
        chatId: 'vitest-chat',
        saveSettingsDebounced() {},
        getRequestHeaders() { return {}; },
        async loadWorldInfo() { return savedBook; },
        async saveWorldInfo(name, book) { savedBook = JSON.parse(JSON.stringify(book)); },
        async updateWorldInfoList() {},
    };
    globalThis.SillyTavern.getContext = () => ctx;
});

afterEach(() => {
    globalThis.SillyTavern.getContext = baseContext;
    globalThis._rpgCurrentChatId = baseChatId;
});

describe('skill registry lorebook mirror', () => {
    it('writes a managed skill entry with machine-readable metadata', async () => {
        const settings = getSettings();
        upsertSkillRegistryEntry(settings.skillRegistry, {
            name: 'Dread Wail',
            type: 'ability',
            brief: 'A wail that breaks resolve.',
            source: 'resolver',
            status: 'resolved',
            mechanics: {
                kind: 'special',
                effectTemplate: [{ type: 'damage', target: '$target', amount: '2d6', resource: 'willpower' }],
            },
        });
        const changed = await mirrorSkillRegistryToLorebook(settings, { chatId: 'vitest-chat' });
        expect(changed).toBe(1);
        expect(savedBook.name).toMatch(/_Skills$/);
        expect(savedBook.name.toLowerCase()).toContain('vitest');
        expect(savedBook.name.toLowerCase()).toContain('skills');
        const entry = Object.values(savedBook.entries)[0];
        expect(entry.comment).toBe('Dread Wail');
        expect(entry.disable).toBe(true);
        expect(entry.extensions.multihogManaged).toBe(true);
        expect(entry.extensions.multihogSkill.mechanics.effectTemplate[0].amount).toBe('2d6');
        expect(entry.content).toContain('Effect:');
    });

    it('removes managed mirror entries when the registry entry is cleared', async () => {
        const settings = getSettings();
        upsertSkillRegistryEntry(settings.skillRegistry, {
            name: 'Dread Wail',
            source: 'resolver',
            status: 'resolved',
            mechanics: {
                kind: 'special',
                effectTemplate: [{ type: 'damage', target: '$target', amount: '2d6' }],
            },
        });
        await mirrorSkillRegistryToLorebook(settings, { chatId: 'vitest-chat' });
        expect(Object.keys(savedBook.entries)).toHaveLength(1);
        settings.skillRegistry.skills = {};
        await mirrorSkillRegistryToLorebook(settings, { chatId: 'vitest-chat' });
        expect(Object.keys(savedBook.entries)).toHaveLength(0);
    });

    it('mirrors class skeletons and restores them', async () => {
        const settings = getSettings();
        settings.skillRegistry.classes.wizard = {
            id: 'wizard',
            name: 'Wizard',
            brief: 'Arcane scholar.',
            skillIds: ['Fireball', 'Shield'],
            source: 'memo',
            owners: [{ type: 'character', name: 'Mira' }],
        };
        await mirrorSkillRegistryToLorebook(settings, { chatId: 'vitest-chat' });
        const classEntry = Object.values(savedBook.entries).find(entry => entry.comment === 'Class: Wizard');
        expect(classEntry).toBeTruthy();
        expect(classEntry.extensions.multihogClass.skillIds).toContain('Fireball');

        const targetSettings = getSettings();
        targetSettings.skillRegistry = createEmptySkillRegistry();
        await hydrateSkillRegistryFromLorebook(targetSettings, { chatId: 'vitest-chat' });
        expect(targetSettings.skillRegistry.classes.wizard.skillIds).toContain('Shield');
    });

    it('hydrates missing registry entries from the mirror without clobbering existing ones', async () => {
        const sourceSettings = getSettings();
        upsertSkillRegistryEntry(sourceSettings.skillRegistry, {
            name: 'Dread Wail',
            source: 'resolver',
            status: 'resolved',
            mechanics: {
                kind: 'special',
                effectTemplate: [{ type: 'damage', target: '$target', amount: '2d6' }],
            },
        });
        await mirrorSkillRegistryToLorebook(sourceSettings, { chatId: 'vitest-chat' });

        const targetSettings = getSettings();
        targetSettings.skillRegistry = createEmptySkillRegistry();
        const changed = await hydrateSkillRegistryFromLorebook(targetSettings, { chatId: 'vitest-chat' });
        expect(changed).toBe(1);
        expect(findSkillRegistryEntry(targetSettings, 'Dread Wail').mechanics.effectTemplate[0].amount).toBe('2d6');
    });

    it('snapshots the registry and schedules the mirror even outside a board persist', async () => {
        const settings = getSettings();
        settings.chatStates['vitest-chat'] = { campaignBooks: [] };
        upsertSkillRegistryEntry(settings.skillRegistry, {
            name: 'Cinder Burst',
            source: 'resolver',
            status: 'resolved',
            mechanics: {
                kind: 'special',
                effectTemplate: [{ type: 'damage', target: '$target', amount: '2d6' }],
            },
        });
        expect(persistSkillRegistry(settings, 'vitest-chat')).toBe(true);
        expect(findSkillRegistryEntry(settings.chatStates['vitest-chat'].skillRegistry, 'Cinder Burst')).toBeTruthy();
        await new Promise(resolve => setTimeout(resolve, 1700));
        expect(Object.values(savedBook.entries || {}).some(entry => entry.comment === 'Cinder Burst')).toBe(true);
        expect(settings.chatStates['vitest-chat'].campaignBooks.some(name => name.endsWith('_Skills'))).toBe(true);
    });

    it('mirrors enriched Class Cards inside [CORE] and round-trips every field through hydration', async () => {
        const settings = getSettings();
        upsertSkillClass(settings, {
            name: 'Warrior Maid',
            brief: 'Frontline protector blending martial steel with courtly poise.',
            kind: 'hybrid',
            parents: ['Warrior', 'Maid'],
            lewdCompatible: true,
            compiled: true,
            source: 'compiler',
            progression: {
                combatTier: 'high',
                hitDie: 'd10',
                favoredSaves: ['fort', 'ref'],
                preferredRow: 'front',
                primaryStats: ['STR', 'DEX'],
            },
            unlocks: {
                novice: { skill: { name: 'Poised Footwork', brief: 'Passive: flawless footing.', passive: true } },
                apprentice: {
                    skill: { name: 'Sweeping Parry', kind: 'attack', damage: '1d8+2', range: 1, maxUses: 2 },
                    bonus: { type: 'skill', target: 'Acrobatics', value: 1 },
                },
                mastered: {
                    skill: { name: 'Unflappable Blade', brief: 'Passive: unbroken focus.', passive: true },
                    capstoneTrial: 'Protect the household against an ambush.',
                },
            },
            promotionSeeds: [
                { name: 'Royal Battle-Maid', condition: 'Master Warrior Maid and swear fealty to a royal estate.', brief: 'Apex manor guardian.' },
            ],
            owners: [{ type: 'character', name: 'Aria' }],
        });

        await mirrorSkillRegistryToLorebook(settings, { chatId: 'vitest-chat' });
        const classEntry = Object.values(savedBook.entries).find(entry => entry.comment === 'Class: Warrior Maid');
        expect(classEntry).toBeTruthy();
        expect(classEntry.content).toContain('[CORE]');
        expect(classEntry.content).toContain('Kind: hybrid');
        expect(classEntry.content).toContain('Parents: Warrior, Maid');
        expect(classEntry.content).toContain('Lewd-Compatible: yes');
        expect(classEntry.content).toContain('Progression: high combat · Hit Die d10 · Saves FORT/REF · Row front · Primary STR/DEX');
        expect(classEntry.content).toContain('Promotion Paths: Royal Battle-Maid');
        expect(classEntry.content).toContain('Mastery Unlocks:');
        expect(classEntry.content).toContain('- Novice: Poised Footwork');
        expect(classEntry.content).toContain('- Apprentice: Sweeping Parry');
        expect(classEntry.content).toContain('+1 Acrobatics');
        expect(classEntry.content).toContain('- Mastered: Unflappable Blade');
        expect(classEntry.content).toContain('[/CORE]');
        expect(classEntry.extensions.multihogClass.compiled).toBe(true);

        // Hydrate into a fresh registry containing only an uncompiled skeleton to verify upgrade + round-trip.
        settings.skillRegistry = createEmptySkillRegistry();
        upsertSkillClass(settings, { name: 'Warrior Maid', skillIds: ['Sweeping Parry'], compiled: false, source: 'memo' });
        const hydratedCount = await hydrateSkillRegistryFromLorebook(settings, { chatId: 'vitest-chat' });
        expect(hydratedCount).toBe(1);

        const restored = findSkillClass(settings, 'Warrior Maid');
        expect(restored).toMatchObject({
            name: 'Warrior Maid',
            kind: 'hybrid',
            parents: ['Warrior', 'Maid'],
            lewdCompatible: true,
            compiled: true,
            progression: {
                combatTier: 'high',
                hitDie: 'd10',
                favoredSaves: ['fort', 'ref'],
                preferredRow: 'front',
                primaryStats: ['STR', 'DEX'],
            },
        });
        expect(restored.unlocks.apprentice.bonus).toEqual({ type: 'skill', target: 'Acrobatics', value: 1 });
        expect(restored.unlocks.mastered.capstoneTrial).toBe('Protect the household against an ambush.');
        expect(restored.promotionSeeds[0].name).toBe('Royal Battle-Maid');
    });

    it('mirrors Race Cards inside [CORE], round-trips via hydration, and prunes deleted races', async () => {
        const settings = getSettings();
        upsertSkillRace(settings, {
            name: 'kitsune',
            brief: 'Nine-tailed fox spirit woven from illusion and flame.',
            kind: 'evolution',
            parents: ['Foxkin'],
            lewdCompatible: true,
            compiled: true,
            source: 'compiler',
            traits: {
                summary: 'Foxfire affinity and shifting tails.',
                affinities: ['Fire', 'Illusion'],
                weaknesses: ['Sacred Iron'],
            },
            innateSkills: [{ name: 'Foxfire Wisp', kind: 'attack', damage: '2d6', range: 5, maxUses: 3 }],
            bonus: { type: 'skill', target: 'Deception', value: 2 },
            awakened: {
                minLevel: 7,
                skill: { name: 'Ninefold Mirage', brief: 'Passive: mirrors deflect first strike.', passive: true },
                awakeningTrigger: 'Sprout the ninth tail under a solstice moon.',
            },
            evolutionSeeds: [{ name: 'Celestial Kitsune', condition: 'Master all nine tails.' }],
            owners: [{ type: 'character', name: 'Tamamo' }],
        });

        await mirrorSkillRegistryToLorebook(settings, { chatId: 'vitest-chat' });
        const raceEntry = Object.values(savedBook.entries).find(entry => entry.comment === 'Race: kitsune');
        expect(raceEntry).toBeTruthy();
        expect(raceEntry.key).toEqual(['kitsune', 'Race: kitsune']);
        expect(raceEntry.content).toContain('[CORE]');
        expect(raceEntry.content).toContain('Type: race');
        expect(raceEntry.content).toContain('Kind: evolution');
        expect(raceEntry.content).toContain('Parents: Foxkin');
        expect(raceEntry.content).toContain('Lewd-Compatible: yes');
        expect(raceEntry.content).toContain('Brief: Nine-tailed fox spirit');
        expect(raceEntry.content).toContain('Traits: Foxfire affinity and shifting tails.');
        expect(raceEntry.content).toContain('Affinities: Fire, Illusion');
        expect(raceEntry.content).toContain('Weaknesses: Sacred Iron');
        expect(raceEntry.content).toContain('Innate Skills:');
        expect(raceEntry.content).toContain('- Foxfire Wisp');
        expect(raceEntry.content).toContain('Bonus: +2 Deception');
        expect(raceEntry.content).toContain('Bloodline Awakening: Lv 7: Ninefold Mirage');
        expect(raceEntry.content).toContain('Evolution Paths: Celestial Kitsune');
        expect(raceEntry.content).toContain('Owners: Tamamo');
        expect(raceEntry.content).toContain('[/CORE]');
        expect(raceEntry.extensions.multihogRace.compiled).toBe(true);

        // Hydrate into a registry containing an uncompiled skeleton to verify upgrade + round-trip.
        settings.skillRegistry = createEmptySkillRegistry();
        upsertSkillRace(settings, { name: 'kitsune', skillIds: ['Foxfire Wisp'], compiled: false, source: 'memo' });
        const hydratedCount = await hydrateSkillRegistryFromLorebook(settings, { chatId: 'vitest-chat' });
        expect(hydratedCount).toBe(1);

        const restored = findSkillRace(settings, 'kitsune');
        expect(restored).toMatchObject({
            name: 'kitsune',
            kind: 'evolution',
            parents: ['Foxkin'],
            lewdCompatible: true,
            compiled: true,
            bonus: { type: 'skill', target: 'Deception', value: 2 },
        });
        expect(restored.awakened.skill.name).toBe('Ninefold Mirage');
        expect(restored.evolutionSeeds[0].name).toBe('Celestial Kitsune');

        // Delete from registry and verify pruning removes the managed Race mirror entry.
        expect(deleteSkillRace(settings, 'kitsune')).toBe(true);
        await mirrorSkillRegistryToLorebook(settings, { chatId: 'vitest-chat' });
        expect(Object.values(savedBook.entries).some(entry => entry.comment === 'Race: kitsune')).toBe(false);
    });
});


