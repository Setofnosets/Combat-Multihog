import { describe, expect, it } from 'vitest';
import {
    buildEncounterFromContext,
    buildFallbackEnemies,
    buildFallbackPlayer,
    collectEncounterContext,
    extractDungeonRealityCreatures,
    extractLorebookCombatProfiles,
    loadActiveNpcLorebookEntries,
    sanitizeEnemyNames,
} from '../src/features/tactical-combat/tactical-combat-context.js';
import {
    buildEncounterRequestPayload,
    normalizeEncounterPayload,
    validateEncounterRoster,
} from '../src/features/tactical-combat/tactical-combat-agent.js';
import { createEncounterState } from '../src/features/tactical-combat/tactical-combat-engine.js';
import { seedCombatMemo } from '../src/features/tactical-combat/tactical-combat-memo.js';

const THREE_PERSON_MEMO = `[CHARACTER]
Name: Aria
Class: Paladin (Level 4)
HP: 36/36
AC: 17
Attack: +6 (Longsword, 1d8+3 Slashing)
Saves: Fort +5, Ref +2, Will +4
[/CHARACTER]

[PARTY]
- Bram (Fighter, Lv 4, HP 38/38, AC 16, Attack +6, 1d8+3)
- Lyra (Wizard, Lv 4, HP 24/24, AC 13, Attack +5, 1d10 Fire)
[/PARTY]`;

describe('Strict Roster Fidelity ("No Phantom Spawns")', () => {
    it('preserves duplicate enemy names instead of collapsing them to one', () => {
        expect(sanitizeEnemyNames(['Goblin', 'Goblin'])).toEqual(['Goblin', 'Goblin']);
        expect(sanitizeEnemyNames(['Iron Golem'])).toEqual(['Iron Golem']);
        expect(sanitizeEnemyNames(['Bandit', 'Bandit', 'Bandit Chief'])).toEqual(['Bandit', 'Bandit', 'Bandit Chief']);
    });

    it('builds a genuine 3v1 solo boss encounter without conjuring extra minions', () => {
        const settings = { currentMemo: THREE_PERSON_MEMO, tacticalCombatMovement: 6 };
        const context = collectEncounterContext(settings, {}, {
            enemyNames: ['Iron Golem'],
            rosterLocked: true,
        });
        expect(context.playerUnits.length).toBeGreaterThanOrEqual(1);
        expect(context.enemyNames).toEqual(['Iron Golem']);

        const enemies = buildFallbackEnemies(context, 42);
        expect(enemies).toHaveLength(1);
        expect(enemies[0].name).toBe('Iron Golem');
        expect(enemies[0].isBoss || enemies[0].tier === 'boss' || enemies[0].tier === 'elite').toBe(true);
    });

    it('disambiguates duplicate enemyNames cleanly as exact-count instances', () => {
        const settings = { currentMemo: THREE_PERSON_MEMO };
        const context = collectEncounterContext(settings, {}, {
            enemyNames: ['Goblin', 'Goblin'],
            rosterLocked: true,
        });
        const enemies = buildFallbackEnemies(context, 7);
        expect(enemies).toHaveLength(2);
        expect(enemies.map(e => e.name)).toEqual(['Goblin 1', 'Goblin 2']);
    });

    it('grounds buildFallbackPlayer at Level 1 baseline stats', () => {
        const player = buildFallbackPlayer({ name1: 'Novice' });
        expect(player.level).toBe(1);
        expect(player.maxHp).toBeLessThanOrEqual(16);
        expect(player.ac).toBeLessThanOrEqual(14);
        expect(player.attackBonus).toBeLessThanOrEqual(4);
    });

    it('hydrates canonical NPC lorebook Combat Profile blocks verbatim', () => {
        const lorebookEntries = [
            {
                comment: 'Captain Vane',
                key: ['Captain Vane', 'Vane'],
                content: `Name: Captain Vane
Role: Iron Guard Commander
Combat Profile:
Tier: Boss
HP: 130/130
AC: 18
Attack: +10/+5 (Greatsword, 2d6+4 Slashing)
Saves: Fort +7, Ref +4, Will +6
Resist: Fire
Vulnerable: Lightning`,
            },
        ];
        const profiles = extractLorebookCombatProfiles({}, ['Captain Vane'], { lorebookEntries });
        expect(profiles.length).toBe(1);
        expect(profiles[0].name).toBe('Captain Vane');
        expect(profiles[0].maxHp).toBe(130);
        expect(profiles[0].ac).toBe(18);
        expect(profiles[0].resistances).toContain('fire');
        expect(profiles[0].vulnerabilities).toContain('lightning');
    });

    it('extracts present creatures from current-room DUNGEON_REALITY state', () => {
        const creatures = extractDungeonRealityCreatures({}, 'Crypt :: Reliquary', {
            dungeonReality: {
                assets: [
                    { kind: 'CREATURE', name: 'Bone Warden', state: 'ACTIVE', count: 1, detail: 'Guarding the reliquary altar' },
                    { kind: 'CREATURE', name: 'Skeleton', state: 'DESTROYED', count: 2 },
                    { kind: 'OBJECT', name: 'Iron Chest', state: 'ACTIVE' },
                ],
            },
        });
        expect(creatures).toEqual(['Bone Warden']);
    });

    it('validateEncounterRoster rejects phantom enemy padding and mismatched rosters', () => {
        const context = {
            enemyNames: ['Iron Golem'],
            rosterLocked: true,
            existingCombat: { enemies: [] },
        };
        const padded = normalizeEncounterPayload({
            title: 'Vault Ambush',
            description: 'The golem awakens.',
            enemies: [
                { name: 'Iron Golem', maxHp: 140, ac: 18, attackBonus: 10, damage: '2d8+4' },
                { name: 'Clockwork Scout', maxHp: 22, ac: 13, attackBonus: 4, damage: '1d6+2' },
                { name: 'Clockwork Archer', maxHp: 20, ac: 13, attackBonus: 4, damage: '1d6+2' },
            ],
        });
        const checkErr = validateEncounterRoster(padded.encounter, context);
        expect(checkErr).toMatch(/locked|count|roster|match|extra/i);

        const exact = normalizeEncounterPayload({
            title: 'Vault Duel',
            description: 'The iron golem steps forward alone.',
            enemies: [
                { name: 'Iron Golem', tier: 'boss', isBoss: true, maxHp: 145, ac: 18, attackBonus: 10, damage: '2d8+4' },
            ],
        });
        expect(exact.ok).toBe(true);
        expect(validateEncounterRoster(exact.encounter, context)).toBe('');
    });

    it('includes rosterLocked, engagementRange, and pacingPreset in architect request payload', () => {
        const settings = { currentMemo: THREE_PERSON_MEMO, combatPacingPreset: 'gritty' };
        const context = collectEncounterContext(settings, {}, {
            enemyNames: ['Iron Golem'],
            rosterLocked: true,
            engagementRange: 'close',
        });
        const payload = buildEncounterRequestPayload(context, settings);
        expect(payload.rosterLocked).toBe(true);
        expect(payload.engagementRange).toBe('close');
        expect(payload.pacingPreset).toBe('gritty');
    });

    it('preserves weapon name, APR, saves, affinities, and boss tier round-trip in [COMBAT] memo', () => {
        const state = createEncounterState({
            title: 'Gatehouse Showdown',
            units: [
                {
                    id: 'p1',
                    name: 'Aria',
                    side: 'player',
                    hp: 36,
                    maxHp: 36,
                    ac: 17,
                    attackBonus: 6,
                    damage: '1d8+3',
                    weaponName: 'Longsword',
                    x: 1,
                    y: 1,
                },
                {
                    id: 'e1',
                    name: 'Captain Vane',
                    side: 'enemy',
                    tier: 'boss',
                    isBoss: true,
                    hp: 130,
                    maxHp: 130,
                    ac: 18,
                    attackBonus: 10,
                    apr: 2,
                    attacks: [
                        { bonus: 10, damage: '2d6+4', damageType: 'slashing', offhand: false },
                        { bonus: 5, damage: '2d6+4', damageType: 'slashing', offhand: false },
                    ],
                    weaponName: 'Greatsword',
                    damage: '2d6+4',
                    damageType: 'slashing',
                    saves: { fort: 7, ref: 4, will: 6 },
                    resistances: ['fire'],
                    vulnerabilities: ['lightning'],
                    x: 5,
                    y: 5,
                },
            ],
        });
        const settings = { currentMemo: THREE_PERSON_MEMO };
        seedCombatMemo(state, settings);
        expect(settings.currentMemo).toContain('Captain Vane');
        expect(settings.currentMemo).toMatch(/Greatsword/i);
        expect(settings.currentMemo).toMatch(/2 attacks|\+10\/\+5/i);
        expect(settings.currentMemo).toMatch(/Fort \+7/i);
        expect(settings.currentMemo).toMatch(/Resist:\s*Fire/i);
        expect(settings.currentMemo).toMatch(/Vulnerable:\s*Lightning/i);
    });

    it('buildEncounterFromContext locks exact 1v1 duel without adding enemies', () => {
        const settings = {
            currentMemo: `[CHARACTER]\nName: Duelist\nHP: 28/28\nAC: 15\nAttack: +5 (Rapier, 1d8+3)\n[/CHARACTER]`,
            tacticalCombatTurnStyle: 'initiative',
        };
        const context = collectEncounterContext(settings, {}, {
            enemyNames: ['Rival Swordsman'],
            rosterLocked: true,
        });
        const built = buildEncounterFromContext(context, settings, { seed: 9 });
        const enemies = built.state.units.filter(u => u.side === 'enemy');
        expect(enemies).toHaveLength(1);
        expect(enemies[0].name).toBe('Rival Swordsman');
    });

    it('extractDungeonRealityCreatures parses live settings.dungeonReality.sites v3 mapChunks for the active room', () => {
        const v3Map = JSON.stringify({
            version: 3,
            site: 'Sunken Vault',
            kind: 'DUNGEON',
            areas: [
                { id: 'entry-hall', name: 'Entry Hall', knowledge: 'VISITED', connections: [{ to: 'crypt-sanctum', state: 'OPEN', detail: 'Stone stairs' }] },
                { id: 'crypt-sanctum', name: 'Crypt Sanctum', knowledge: 'DISCOVERED', connections: [{ to: 'entry-hall', state: 'OPEN', detail: 'Stone stairs' }] },
            ],
            assets: [
                { id: 'a1', kind: 'CREATURE', name: 'Bone Sentinel', location: 'crypt-sanctum', state: 'ACTIVE', count: 2 },
                { id: 'a2', kind: 'CREATURE', name: 'Slain Cultist', location: 'crypt-sanctum', state: 'DEAD', count: 1 },
                { id: 'a3', kind: 'CREATURE', name: 'Hall Guard', location: 'entry-hall', state: 'ACTIVE', count: 1 },
            ],
        });
        const settings = {
            dungeonReality: {
                sites: {
                    'sunken vault': {
                        siteRoot: 'Sunken Vault',
                        mapChunks: [v3Map],
                    },
                },
            },
        };
        const creatures = extractDungeonRealityCreatures(settings, 'Sunken Vault, Crypt Sanctum', { chatId: 'c1' });
        expect(creatures).toEqual(['Bone Sentinel', 'Bone Sentinel']);
    });

    it('loadActiveNpcLorebookEntries loads enabled entries from <prefix>_NPCs and fails safely offline', async () => {
        const ctx = {
            chatId: 'c-live',
            loadWorldInfo: async (bookName) => {
                if (bookName !== 'Eldoria_NPCs') return null;
                return {
                    entries: {
                        0: { comment: 'Captain Vane', content: 'Combat Profile:\nHP: 130/130\nAC: 18', disable: false },
                        1: { comment: 'Disabled Ghost', content: 'Combat Profile:\nHP: 40/40', disable: true },
                    },
                };
            },
        };
        const loaded = await loadActiveNpcLorebookEntries({ routerCampaignPrefix: 'Eldoria' }, ctx, { chatId: 'c-live' });
        expect(loaded).toHaveLength(1);
        expect(loaded[0].comment).toBe('Captain Vane');

        const offline = await loadActiveNpcLorebookEntries({ routerCampaignPrefix: 'Eldoria' }, null);
        expect(offline).toEqual([]);
    });
});
