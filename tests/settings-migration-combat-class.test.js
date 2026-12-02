import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testExtensionSettings } from './setup.js';

vi.mock('../../../../script.js', () => ({
    getRequestHeaders: () => ({}),
}));

import { getSettings, CHAT_STATE_GLOBAL_UI_KEYS } from '../src/state/settings.js';
import { hydrateEncounterState } from '../src/features/tactical-combat/tactical-combat-engine.js';
import { buildDefaultSettings } from '../src/state/defaults.js';
import { buildClassCodexMarkup } from '../src/features/class-system/class-system-ui.js';
import { createEmptyClassSystemState } from '../src/features/class-system/class-system-store.js';
import { buildClassSystemGmSection } from '../src/features/class-system/class-system-prompts.js';
import { buildFallbackClassCard } from '../src/features/class-system/class-system-compiler.js';
import { createEmptySkillRegistry, upsertSkillClass } from '../src/features/skill-registry/skill-registry.js';
import {
    isClassesOocCommand,
    extractPcClassAndLevelFromMemo,
    processClassSystemForAssistantMessage,
} from '../narrative-hooks.js';
import { configureRuntimeActions } from '../src/app/runtime-bridge.js';
import { renderMemoAsCards } from '../renderer.js';

describe('Legacy Hydration, Safe Migrations, Class Codex & Independent Lewd Class Toggle', () => {
    beforeEach(() => {
        for (const key of Object.keys(testExtensionSettings)) delete testExtensionSettings[key];
        configureRuntimeActions({ saveSettings: vi.fn() });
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
        expect(defaults.classSystemSandboxBypass).toBe(false);
        expect(defaults.classSystemInjectLorebooks).toBe(false);
        expect(defaults.classSystemLorebookFilter).toEqual([]);
        expect(defaults.blockOrder).not.toContain('CLASS_SYSTEM');
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemSandboxBypass');
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemInjectLorebooks');
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemLorebookFilter');

        const fresh = getSettings();
        expect(fresh.tacticalCombatTurnStyle).toBe('initiative');
        expect(fresh.combatPacingPreset).toBe('standard');
        expect(fresh.classSystemEnabled).toBe(false);
        expect(fresh.classSystemSandboxBypass).toBe(false);
        expect(fresh.classSystemInjectLorebooks).toBe(false);
        expect(fresh.classSystemLorebookFilter).toEqual([]);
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

    it('renders pure Class Codex markup with gating chips, sandbox banner, soft warning, and confirmation bar', () => {
        const state = createEmptyClassSystemState('chat-1', 'Blade Dancer');
        state.mastery = 55;
        state.tier = 'adept';
        state.history['blade-dancer'].mastery = 55;
        state.history.rogue = {
            classId: 'rogue',
            name: 'Rogue',
            mastery: 35,
            mastered: false,
            capstoneUnlocked: false,
            suppressed: false,
            kind: 'base',
            lastActiveAt: Date.now() - 1000,
        };
        state.roster.promotions = [
            {
                id: 'dawnblade',
                name: 'Dawnblade',
                classId: 'dawnblade',
                condition: 'Win a duel at sunrise',
                parents: ['Blade Dancer'],
                status: 'available',
                reason: '',
            },
        ];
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

        // Locked Promotion (55/100 < 100/100) renders gate chip and disabled transition button
        const lockedHtml = buildClassCodexMarkup(state, registry, { classSystemEnabled: true });
        expect(lockedHtml).toContain('Blade Dancer');
        expect(lockedHtml).toContain('55/100');
        expect(lockedHtml).toContain('Dawnblade');
        expect(lockedHtml).toContain('Win a duel at sunrise');
        expect(lockedHtml).toContain('rt-cs-gate-chip');
        expect(lockedHtml).toContain('Needs Mastery 100/100 (currently 55/100)');
        expect(lockedHtml).toMatch(/data-cs-action="transition-class"[^>]*disabled/);
        expect(lockedHtml).not.toContain('rt-cs-banner-sandbox');

        // Active combat locks Re-equip as well
        const combatHtml = buildClassCodexMarkup(state, registry, { classSystemEnabled: true }, { inCombat: true });
        expect(combatHtml).toContain('Unavailable during active combat');
        expect(combatHtml).toMatch(/data-cs-action="reequip-class"[^>]*disabled/);

        // Pending confirmation strip renders confirm-transition & cancel-confirm actions
        const confirmHtml = buildClassCodexMarkup(state, registry, { classSystemEnabled: true }, {
            pendingConfirm: {
                classId: 'dawnblade',
                className: 'Dawnblade',
                transitionType: 'promotion',
                rosterKind: 'promotion',
                warning: 'Win a duel at sunrise',
            },
        });
        expect(confirmHtml).toContain('rt-cs-confirm-bar');
        expect(confirmHtml).toContain('data-cs-action="confirm-transition"');
        expect(confirmHtml).toContain('data-cs-action="cancel-confirm"');

        // Sandbox Mode shows banner and bypasses disabled locks & gate chips
        const sandboxHtml = buildClassCodexMarkup(state, registry, {
            classSystemEnabled: true,
            classSystemSandboxBypass: true,
        }, { inCombat: true });
        expect(sandboxHtml).toContain('rt-cs-banner-sandbox');
        expect(sandboxHtml).toContain('Sandbox / Debug Mode');
        expect(sandboxHtml).not.toContain('rt-cs-gate-chip');
        expect(sandboxHtml).not.toMatch(/data-cs-action="transition-class"[^>]*disabled/);
        expect(sandboxHtml).not.toMatch(/data-cs-action="reequip-class"[^>]*disabled/);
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

    it('applies narrative class annotations, updates [CLASS_SYSTEM] memo, and emits capped fail-safe toasts', () => {
        const settings = {
            classSystemEnabled: true,
            classSystemRequireCapstone: false,
            classSystemAllowLewdClasses: true,
            classSystemByChat: {},
            skillRegistry: createEmptySkillRegistry(),
            currentMemo: '[CHARACTER]\nAria (Warrior): 28/28 HP\n[/CHARACTER]',
            modules: { abilities: true },
        };
        const chat = [
            { is_user: true, mes: 'I touch the cursed collar.' },
            {
                is_user: false,
                swipe_id: 0,
                mes: [
                    'The obsidian collar snaps shut around Aria\'s neck.',
                    '*(Forced class change: Warrior → Maid. Cause: Cursed collar bound her to service)*',
                    '*(Potential hybrid discovered: Warrior Maid — combines Warrior and Maid. Condition: Keep your martial discipline while serving)*',
                    '*(Class option ready: Shadow Dancer. Reason: Unlocked hidden manor passage)*',
                    '*(Class mastery progress: Maid +10 — Endured first evening of service)*',
                ].join('\n'),
            },
        ];

        const prevToastr = globalThis.toastr;
        const calls = [];
        globalThis.toastr = {
            info: (msg, title) => calls.push({ level: 'info', msg, title }),
            success: (msg, title) => calls.push({ level: 'success', msg, title }),
            warning: (msg, title) => calls.push({ level: 'warning', msg, title }),
        };
        try {
            const res = processClassSystemForAssistantMessage(chat, settings, 'chat-toast-1');
            expect(res.changed).toBe(true);
            expect(res.applied).toBe(4);
            expect(settings.classSystemByChat['chat-toast-1'].activeClassName).toBe('Maid');
            expect(settings.classSystemByChat['chat-toast-1'].forcedArc?.className).toBe('Maid');
            expect(settings.currentMemo).toContain('[CLASS_SYSTEM]');
            expect(settings.currentMemo).toContain('Maid');
            // Capped at 3 toasts per turn!
            expect(calls).toHaveLength(3);
            expect(calls[0]).toMatchObject({ level: 'warning', title: 'Class System' });
            expect(calls[0].msg).toContain('Forced Class Change: Warrior → Maid');
            expect(calls[1].msg).toContain('Class Option Discovered: Warrior Maid');
            expect(calls[2].msg).toContain('Class Option Ready: Shadow Dancer');
        } finally {
            globalThis.toastr = prevToastr;
        }

        // Fail-safe when globalThis.toastr is absent
        delete globalThis.toastr;
        try {
            chat.push({
                is_user: false,
                swipe_id: 0,
                mes: 'Aria drills quietly. *(Class mastery progress: Maid +15 — Secret midnight drills)*',
            });
            const res2 = processClassSystemForAssistantMessage(chat, settings, 'chat-toast-1');
            expect(res2.changed).toBe(true);
            expect(res2.applied).toBe(1);
            expect(settings.classSystemByChat['chat-toast-1'].mastery).toBe(25);
        } finally {
            globalThis.toastr = prevToastr;
        }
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

    it('renders Class Codex multi-select lorebook injection bar and exposes matching controls in settings.html', async () => {
        const { readFileSync } = await import('node:fs');
        const settingsHtml = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
        expect(settingsHtml).toContain('id="rpg_class_system_inject_lorebooks"');
        expect(settingsHtml).toContain('id="rpg_class_system_lorebook_refresh"');
        expect(settingsHtml).toContain('id="rpg_class_system_lorebook_filter_group"');
        expect(settingsHtml).toContain('id="rpg_class_system_lorebook_list"');

        // Settings normalization deduplicates and trims classSystemLorebookFilter
        testExtensionSettings.rpg_tracker = {
            classSystemEnabled: true,
            classSystemInjectLorebooks: true,
            classSystemLorebookFilter: [' Classes_Lore ', 'Magic_Orders', 'Classes_Lore', ''],
        };
        const normalized = getSettings();
        expect(normalized.classSystemInjectLorebooks).toBe(true);
        expect(normalized.classSystemLorebookFilter).toEqual(['Classes_Lore', 'Magic_Orders']);

        // Codex markup renders summary pill + expanded multi-select checkboxes including missing saved books
        const state = createEmptyClassSystemState('chat-lore', 'Warrior');
        const registry = createEmptySkillRegistry();
        const collapsedHtml = buildClassCodexMarkup(state, registry, normalized);
        expect(collapsedHtml).toContain('Lorebook Injection:');
        expect(collapsedHtml).toContain('2 selected');
        expect(collapsedHtml).toContain('Classes_Lore, Magic_Orders');
        expect(collapsedHtml).toContain('data-cs-action="toggle-lorebook-panel"');

        const openHtml = buildClassCodexMarkup(state, registry, {
            ...normalized,
            classSystemLorebookFilter: ['Classes_Lore', 'Archived_Book'],
        }, {
            lorebooksOpen: true,
            availableLorebooks: ['Classes_Lore', 'Magic_Orders', 'World_Atlas'],
        });
        expect(openHtml).toContain('data-cs-change="toggle-inject-lorebooks" checked');
        expect(openHtml).toContain('data-cs-change="toggle-lorebook-book" data-book="Classes_Lore" checked');
        expect(openHtml).toContain('data-cs-change="toggle-lorebook-book" data-book="Magic_Orders"');
        expect(openHtml).not.toContain('data-book="Magic_Orders" checked');
        expect(openHtml).toContain('data-book="Archived_Book" checked');
        expect(openHtml).toContain('(not found)');
        expect(openHtml).toContain('data-cs-action="clear-lorebook-filter"');
        expect(openHtml).toContain('data-cs-action="refresh-lorebooks"');
    });
});
