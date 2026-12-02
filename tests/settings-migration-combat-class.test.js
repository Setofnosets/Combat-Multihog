import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testExtensionSettings } from './setup.js';

vi.mock('../../../../script.js', () => ({
    getRequestHeaders: () => ({}),
}));

import { getSettings } from '../src/state/settings.js';
import { hydrateEncounterState } from '../src/features/tactical-combat/tactical-combat-engine.js';
import { buildDefaultSettings } from '../src/state/defaults.js';
import { buildClassCodexMarkup } from '../src/features/class-system/class-system-ui.js';
import { createEmptyClassSystemState } from '../src/features/class-system/class-system-store.js';
import { buildClassSystemGmSection } from '../src/features/class-system/class-system-prompts.js';
import { buildFallbackClassCard } from '../src/features/class-system/class-system-compiler.js';
import { createEmptySkillRegistry, upsertSkillClass } from '../src/features/skill-registry/skill-registry.js';
import { isClassesOocCommand, extractPcClassAndLevelFromMemo } from '../narrative-hooks.js';
import { renderMemoAsCards } from '../renderer.js';

describe('Legacy Hydration, Safe Migrations, Class Codex & Independent Lewd Class Toggle', () => {
    beforeEach(() => {
        for (const key of Object.keys(testExtensionSettings)) delete testExtensionSettings[key];
    });

    it('hydrates legacy saved combat boards safely with saves, affinities, row, downed, and lifted WP cap', () => {
        const legacyBoard = {
            id: 'legacy-1',
            status: 'active',
            round: 2,
            turnStyle: 'phase',
            phase: 'player',
            grid: { rows: 10, cols: 10, cells: [] },
            units: [
                {
                    id: 'u1',
                    name: 'Legacy Hero',
                    side: 'player',
                    hp: 25,
                    maxHp: 30,
                    ac: 15,
                    attackBonus: 5,
                    damage: '1d8+2',
                    x: 1,
                    y: 1,
                },
                {
                    id: 'u2',
                    name: 'Ancient Dragon',
                    side: 'enemy',
                    hp: 260,
                    maxHp: 260,
                    willpower: 120,
                    maxWillpower: 120,
                    ac: 20,
                    attackBonus: 13,
                    damage: '2d10+6',
                    x: 7,
                    y: 7,
                },
            ],
        };
        const hydrated = hydrateEncounterState(legacyBoard);
        expect(hydrated.units[0].saves).toBeTruthy();
        expect(hydrated.units[0].downed).toBe(false);
        expect(['front', 'back']).toContain(hydrated.units[0].row);
        expect(hydrated.units[1].maxWillpower).toBe(120); // not clamped down to 99
        expect(Array.isArray(hydrated.telegraphs)).toBe(true);
    });

    it('defaults brand-new installs to initiative turn style, standard pacing, and opt-in classSystemEnabled=false', () => {
        const defaults = buildDefaultSettings();
        expect(defaults.tacticalCombatTurnStyle).toBe('initiative');
        expect(defaults.combatPacingPreset).toBe('standard');
        expect(defaults.classSystemEnabled).toBe(false);
        expect(defaults.classSystemRequireCapstone).toBe(false);
        expect(defaults.classSystemAllowLewdClasses).toBe(false);
        expect(defaults.blockOrder).not.toContain('CLASS_SYSTEM');

        const fresh = getSettings();
        expect(fresh.tacticalCombatTurnStyle).toBe('initiative');
        expect(fresh.combatPacingPreset).toBe('standard');
        expect(fresh.classSystemEnabled).toBe(false);
    });

    it('preserves existing users tacticalCombatTurnStyle and user-edited prompts while cleaning up runaway CLASS_SYSTEM_1 clones', () => {
        testExtensionSettings.rpg_tracker = {
            settingsVersion: '2026.8.80',
            tacticalCombatEnabled: true,
            // Pre-existing install that explicitly saved 'phase'
            tacticalCombatTurnStyle: 'phase',
            // Unmodified legacy shipped tactical encounter prompt
            tacticalCombatEncounterPrompt: '1. Enemy count: 2-6. Match the party.\n2. Stats: HP 8-60, AC 11-19.',
            // User-customized traditional encounter prompt (must NOT be overwritten!)
            traditionalCombatEncounterPrompt: 'My custom homebrew grimdark encounter prompt.',
            blockOrder: ['COMBAT', 'CHARACTER', 'CLASS_SYSTEM', 'CLASS_SYSTEM_1', 'CLASS_SYSTEM_1_1', 'PARTY'],
            customFields: [
                { tag: 'CLASS_SYSTEM', label: 'Class System', enabled: true },
                { tag: 'CLASS_SYSTEM_1', label: 'Class System', enabled: false },
                { tag: 'CLASS_SYSTEM_1_1', label: 'Class System', enabled: false },
                { tag: 'CLASS_SYSTEM_1_1_1', label: 'Class System', enabled: false },
                { tag: 'CORRUPTION', label: 'Corruption', enabled: true },
            ],
            trackerModuleDatabase: [
                { tag: 'CLASS_SYSTEM', label: 'Class System' },
                { tag: 'CLASS_SYSTEM_1', label: 'Class System' },
                { tag: 'CLASS_SYSTEM_1_1', label: 'Class System' },
                { tag: 'CORRUPTION', label: 'Corruption' },
            ],
            chatStates: {
                'chat-1': {
                    setup: {
                        blockOrder: ['COMBAT', 'CHARACTER', 'CLASS_SYSTEM_1', 'CLASS_SYSTEM_1_1'],
                        customFieldStates: {
                            CLASS_SYSTEM: true,
                            CLASS_SYSTEM_1: false,
                            CLASS_SYSTEM_1_1: false,
                        },
                    },
                },
            },
        };

        const migrated = getSettings();
        expect(migrated.tacticalCombatTurnStyle).toBe('phase');
        expect(migrated.tacticalCombatEncounterPrompt).not.toContain('Enemy count: 2-6');
        expect(migrated.traditionalCombatEncounterPrompt).toBe('My custom homebrew grimdark encounter prompt.');
        expect(migrated.combatBalancePacingMigratedV1).toBe(true);
        expect(migrated.classSystemDuplicateTagCleanupV1).toBe(true);
        // Runaway clones stripped across customFields, trackerModuleDatabase, blockOrder, and chatStates
        expect(migrated.customFields.map(f => f.tag)).toEqual(['CLASS_SYSTEM', 'CORRUPTION']);
        expect(migrated.trackerModuleDatabase.map(f => f.tag)).toEqual(['CLASS_SYSTEM', 'CORRUPTION']);
        expect(migrated.blockOrder).toEqual(['COMBAT', 'CHARACTER', 'CLASS_SYSTEM', 'PARTY']);
        expect(migrated.chatStates['chat-1'].setup.blockOrder).toEqual(['COMBAT', 'CHARACTER']);
        expect(Object.keys(migrated.chatStates['chat-1'].setup.customFieldStates)).toEqual(['CLASS_SYSTEM']);
    });

    it('keeps classSystemAllowLewdClasses completely independent of lewdCombatEnabled', () => {
        const state = createEmptyClassSystemState('chat-1', 'Courtesan');
        const settingsLewdClassesOnly = {
            classSystemEnabled: true,
            classSystemAllowLewdClasses: true,
            lewdCombatEnabled: false,
        };
        const gmPrompt = buildClassSystemGmSection(settingsLewdClassesOnly, state, null);
        expect(gmPrompt).toContain('Adult, Seduction & Transformation');
        expect(gmPrompt).toContain('Willpower');

        const settingsLewdCombatOnly = {
            classSystemEnabled: true,
            classSystemAllowLewdClasses: false,
            lewdCombatEnabled: true,
        };
        const nonLewdPrompt = buildClassSystemGmSection(settingsLewdCombatOnly, state, null);
        expect(nonLewdPrompt).not.toContain('Adult, Seduction & Transformation');

        // Fallback seduction class compiles with Willpower resource even when lewdCombatEnabled is false
        const card = buildFallbackClassCard('Enchantress', { allowLewdClasses: true });
        expect(card.lewdCompatible).toBe(true);
        const skills = Object.values(card.unlocks || {}).map(u => u?.skill).filter(Boolean);
        expect(skills.some(s => s?.mechanics?.resource === 'willpower')).toBe(true);
    });

    it('renders pure Class Codex markup with Active Class, Ambition, Living Roster, and Past Classes', () => {
        const state = createEmptyClassSystemState('chat-1', 'Blade Dancer');
        state.mastery = 55;
        state.tier = 'adept';
        state.ambition = {
            targetName: 'Dawnblade',
            targetClassId: 'dawnblade',
            kind: 'promotion',
            status: 'active',
            steps: [
                { id: 's1', label: 'Master Blade Dancer (100/100)', type: 'mechanical', done: false, rule: { kind: 'mastery', min: 100 } },
                { id: 's2', label: 'Win a duel at sunrise', type: 'narrative', done: true, rule: null },
            ],
        };
        const registry = createEmptySkillRegistry();
        upsertSkillClass(registry, buildFallbackClassCard('Blade Dancer'));

        const html = buildClassCodexMarkup(state, registry, { classSystemEnabled: true });
        expect(html).toContain('Blade Dancer');
        expect(html).toContain('55/100');
        expect(html).toContain('Dawnblade');
        expect(html).toContain('Win a duel at sunrise');
    });

    it('detects CLASSES OOC command and parses PC class/level from both Multihog header and key-value [CHARACTER] memos', () => {
        expect(isClassesOocCommand('CLASSES')).toBe(true);
        expect(isClassesOocCommand('/classes')).toBe(true);
        expect(isClassesOocCommand('I walk into the tavern.')).toBe(false);

        const kvParsed = extractPcClassAndLevelFromMemo('[CHARACTER]\nName: Aria\nClass: Battle-Mage (Level 5)\nHP: 34/34\n[/CHARACTER]');
        expect(kvParsed.className).toBe('Battle-Mage');
        expect(kvParsed.level).toBe(5);
        expect(kvParsed.pcName).toBe('Aria');

        const multihogParsed = extractPcClassAndLevelFromMemo(
            '[CHARACTER]\nKorgath Iron-Hide (Dwarven Warrior): 32/32 HP\nWillpower: 12/12\n[/CHARACTER]\n[XP]\nLevel 3 (450/900)\n[/XP]',
        );
        expect(multihogParsed.pcName).toBe('Korgath Iron-Hide');
        expect(multihogParsed.className).toBe('Dwarven Warrior');
        expect(multihogParsed.level).toBe(3);

        const slashParsed = extractPcClassAndLevelFromMemo(
            '[CHARACTER]\nLyra (High Elf / Shadowblade, Lv. 4): 28/28 HP\n[/CHARACTER]',
        );
        expect(slashParsed.pcName).toBe('Lyra');
        expect(slashParsed.className).toBe('Shadowblade');
        expect(slashParsed.level).toBe(4);
    });

    it('renders [CLASS_SYSTEM] card right after [CHARACTER] with Codex button even though CLASS_SYSTEM is not in BLOCK_ORDER', () => {
        testExtensionSettings.rpg_tracker = { classSystemEnabled: true };
        const memo = `[CHARACTER]
Aria (Warrior): 28/28 HP
[/CHARACTER]
[INVENTORY]
- Longsword
[/INVENTORY]
[CLASS_SYSTEM]
Active Class: ((BADGE)) Warrior (Apprentice)
Mastery: ((XPBAR)) 30/100
[/CLASS_SYSTEM]`;
        const html = renderMemoAsCards(memo, null, {});
        expect(html).toContain('data-open-class-codex');
        expect(html).toContain('Codex');
        expect(html).toContain('Class System');
        // Positioned after CHARACTER and before INVENTORY
        const charIdx = html.indexOf('data-tag="CHARACTER"');
        const classIdx = html.indexOf('data-tag="CLASS_SYSTEM"');
        const invIdx = html.indexOf('data-tag="INVENTORY"');
        expect(charIdx).toBeGreaterThan(-1);
        expect(classIdx).toBeGreaterThan(charIdx);
        expect(invIdx).toBeGreaterThan(classIdx);
    });
});
