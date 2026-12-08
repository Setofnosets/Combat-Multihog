import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testExtensionSettings } from './setup.js';

vi.mock('../../../../script.js', () => ({
    getRequestHeaders: () => ({}),
}));

import { getSettings, CHAT_STATE_GLOBAL_UI_KEYS } from '../src/state/settings.js';
import { hydrateEncounterState } from '../src/features/tactical-combat/tactical-combat-engine.js';
import { buildDefaultSettings } from '../src/state/defaults.js';
import {
    buildClassCodexMarkup,
    buildFloatingClassWidgetMarkup,
} from '../src/features/class-system/class-system-ui.js';
import {
    captureClassSystemSnapshot,
    createEmptyClassSystemState,
} from '../src/features/class-system/class-system-store.js';
import { applyLevelUpMasteryTick } from '../src/features/class-system/class-system-engine.js';
import { buildClassSystemGmSection } from '../src/features/class-system/class-system-prompts.js';
import { buildFallbackClassCard } from '../src/features/class-system/class-system-compiler.js';
import { buildFallbackRaceCard, buildFallbackTransformationForm } from '../src/features/class-system/class-system-races.js';
import {
    createEmptySkillRegistry,
    findSkillRegistryEntry,
    upsertSkillClass,
    upsertSkillRace,
    upsertSkillForm,
} from '../src/features/skill-registry/skill-registry.js';
import {
    isClassesOocCommand,
    extractPcClassAndLevelFromMemo,
    processClassSystemForAssistantMessage,
    handleClassSystemSwipeRollback,
    recordClassSystemSwipeMutation,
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
        expect(defaults.classSystemInjectCharacterCards).toBe(false);
        expect(defaults.classSystemCharacterCardFilter).toEqual([]);
        expect(defaults.blockOrder).not.toContain('CLASS_SYSTEM');
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemSandboxBypass');
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemInjectLorebooks');
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemLorebookFilter');
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemInjectCharacterCards');
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemCharacterCardFilter');

        const fresh = getSettings();
        expect(fresh.tacticalCombatTurnStyle).toBe('initiative');
        expect(fresh.combatPacingPreset).toBe('standard');
        expect(fresh.classSystemEnabled).toBe(false);
        expect(fresh.classSystemSandboxBypass).toBe(false);
        expect(fresh.classSystemInjectLorebooks).toBe(false);
        expect(fresh.classSystemLorebookFilter).toEqual([]);
        expect(fresh.classSystemInjectCharacterCards).toBe(false);
        expect(fresh.classSystemCharacterCardFilter).toEqual([]);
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

    it('rolls back and restores Class System mastery, level-up ticks, and forced changes accurately across swipes, regenerations, and edits', () => {
        const chatId = 'chat-swipe-1';
        const initialState = createEmptyClassSystemState(chatId, 'Warrior');
        initialState.mastery = 10;
        initialState.history.warrior.mastery = 10;

        const settings = {
            classSystemEnabled: true,
            classSystemRequireCapstone: false,
            classSystemAllowLewdClasses: true,
            classSystemByChat: { [chatId]: initialState },
            skillRegistry: createEmptySkillRegistry(),
            currentMemo: '[CHARACTER]\nAria (Warrior): 28/28 HP\n[/CHARACTER]',
            modules: { abilities: true },
        };

        const aiMsg = {
            is_user: false,
            swipe_id: 0,
            mes: 'Aria trains relentlessly. *(Class mastery progress: Warrior +15 — Sparred with the captain)*',
        };
        const chat = [
            { is_user: true, mes: 'I spar with the captain.' },
            aiMsg,
        ];

        // 1. Swipe 0: +15 prose mastery (10 -> 25), then State Tracker awards a +15 level-up tick (25 -> 40)
        const r0 = processClassSystemForAssistantMessage(chat, settings, chatId);
        expect(r0.changed).toBe(true);
        expect(settings.classSystemByChat[chatId].mastery).toBe(25);
        expect(settings.currentMemo).toContain('25/100');

        const beforeLvl = captureClassSystemSnapshot(settings.classSystemByChat[chatId]);
        applyLevelUpMasteryTick(settings.classSystemByChat[chatId], 2, { registry: settings.skillRegistry });
        recordClassSystemSwipeMutation(chat, settings, chatId, beforeLvl, settings.classSystemByChat[chatId]);
        expect(settings.classSystemByChat[chatId].mastery).toBe(40);
        // Immutable pre-turn baseline stays at 10 while Result[0] captures 40!
        expect(aiMsg.extra.rpgClassSystemBase.mastery).toBe(10);
        expect(aiMsg.extra.rpgClassSystemResult['0'].mastery).toBe(40);

        // 2. User clicks Swipe Right to generate Swipe 1 (pre-gen interceptor rolls back to Base 10!)
        const pregenRb = handleClassSystemSwipeRollback(chat, settings, chatId, {
            mode: 'pregen',
            forceRollbackToBase: true,
            markPending: true,
        });
        expect(pregenRb).toBe(true);
        expect(settings.classSystemByChat[chatId].mastery).toBe(10);
        expect(settings.currentMemo).toContain('10/100');

        // Swipe 1 finishes with ZERO annotations -> must stay at 10 (NOT 40!)
        aiMsg.swipe_id = 1;
        aiMsg.mes = 'Aria rests quietly by the campfire.';
        const r1 = processClassSystemForAssistantMessage(chat, settings, chatId);
        expect(r1.applied).toBe(0);
        expect(settings.classSystemByChat[chatId].mastery).toBe(10);
        expect(aiMsg.extra.rpgClassSystemResult['1'].mastery).toBe(10);

        // 3. Swipe Left back to Swipe 0 -> restores exact 40/100 (including level-up tick!)
        aiMsg.swipe_id = 0;
        aiMsg.mes = 'Aria trains relentlessly. *(Class mastery progress: Warrior +15 — Sparred with the captain)*';
        expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
        expect(settings.classSystemByChat[chatId].mastery).toBe(40);
        expect(settings.currentMemo).toContain('40/100');

        // 4. Swipe Right back to Swipe 1 -> restores 10/100 cleanly
        aiMsg.swipe_id = 1;
        aiMsg.mes = 'Aria rests quietly by the campfire.';
        expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
        expect(settings.classSystemByChat[chatId].mastery).toBe(10);
        expect(settings.currentMemo).toContain('10/100');

        // 5. Direct generation of Swipe 2 WITHOUT pre-gen rollback first (defensive guard):
        //    Switch active swipe to 0 (40/100), then process Swipe 2 (+5) directly -> must be 15/100, NOT 45/100!
        aiMsg.swipe_id = 0;
        handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' });
        expect(settings.classSystemByChat[chatId].mastery).toBe(40);

        aiMsg.swipe_id = 2;
        aiMsg.mes = 'A brief drill. *(Class mastery progress: Warrior +5 — Light footwork)*';
        const r2 = processClassSystemForAssistantMessage(chat, settings, chatId);
        expect(r2.applied).toBe(1);
        expect(settings.classSystemByChat[chatId].mastery).toBe(15);
        expect(settings.currentMemo).toContain('15/100');

        // 6. Forced class change on Swipe 3 rolls back cleanly when swiping back to Swipe 1
        aiMsg.swipe_id = 3;
        aiMsg.mes = 'A cursed collar snaps shut. *(Forced class change: Warrior → Maid. Cause: Cursed collar)*';
        processClassSystemForAssistantMessage(chat, settings, chatId);
        expect(settings.classSystemByChat[chatId].activeClassName).toBe('Maid');
        expect(settings.classSystemByChat[chatId].forcedArc?.className).toBe('Maid');

        aiMsg.swipe_id = 1;
        aiMsg.mes = 'Aria rests quietly by the campfire.';
        expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
        expect(settings.classSystemByChat[chatId].activeClassName).toBe('Warrior');
        expect(settings.classSystemByChat[chatId].forcedArc).toBeNull();
        expect(settings.classSystemByChat[chatId].mastery).toBe(10);

        // Swiping back to Swipe 3 restores Maid + forcedArc!
        aiMsg.swipe_id = 3;
        expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
        expect(settings.classSystemByChat[chatId].activeClassName).toBe('Maid');
        expect(settings.classSystemByChat[chatId].forcedArc?.className).toBe('Maid');

        // 7. Editing Swipe 2 re-evaluates from Base (10) -> 30, while editing an older message index is ignored
        aiMsg.swipe_id = 2;
        aiMsg.mes = 'An intense duel. *(Class mastery progress: Warrior +20 — Masterful spar)*';
        expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'edit', messageIndex: 1 })).toBe(true);
        expect(settings.classSystemByChat[chatId].mastery).toBe(30);
        expect(aiMsg.extra.rpgClassSystemResult['2'].mastery).toBe(30);

        expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'edit', messageIndex: 0 })).toBe(false);
        expect(settings.classSystemByChat[chatId].mastery).toBe(30);

        // 8. Regenerate on Swipe 2 clears Result[2] and resets cleanly to Base (10)
        expect(handleClassSystemSwipeRollback(chat, settings, chatId, {
            mode: 'pregen',
            forceRollbackToBase: true,
            clearTargetResult: true,
            markPending: true,
        })).toBe(true);
        expect(settings.classSystemByChat[chatId].mastery).toBe(10);
        expect(aiMsg.extra.rpgClassSystemResult['2']).toBeUndefined();
    });

    it('ships floating Class mini-widget, tracker header toggle, Discover Classes button, and combatRequirePcInvolvement setting', async () => {
        const defaults = buildDefaultSettings();
        expect(defaults.classSystemFloatingWidget).toBe(false);
        expect(defaults.combatRequirePcInvolvement).toBe(false);
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemFloatingWidget');
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('combatRequirePcInvolvement');

        const { readFileSync } = await import('node:fs');
        const settingsHtml = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
        expect(settingsHtml).toContain('id="rpg_class_system_floating_widget"');
        expect(settingsHtml).toContain('id="rpg_combat_require_pc_involvement"');

        const { buildPanelMarkup } = await import('../src/ui/panel/panel-markup.js');
        const panelHtml = buildPanelMarkup({ settings: defaults, agentPanelCollapsedClass: '' });
        expect(panelHtml).toContain('id="rt-class-widget-btn"');
        expect(panelHtml).toContain('data-class-widget-toggle');

        const state = createEmptyClassSystemState('chat-widget', 'Spellblade');
        state.mastery = 75;
        state.tier = 'expert';
        state.ambition = {
            targetName: 'Arcane Sovereign',
            targetClassId: 'arcane-sovereign',
            kind: 'promotion',
            status: 'ready',
            steps: [
                { id: 's1', label: 'Master Spellblade', type: 'mechanical', done: true },
                { id: 's2', label: 'Forge bonded blade', type: 'narrative', done: true },
            ],
        };

        const expandedWidget = buildFloatingClassWidgetMarkup(state, { classSystemEnabled: true, classSystemFloatingWidget: true }, { collapsed: false });
        expect(expandedWidget).toContain('Spellblade');
        expect(expandedWidget).toContain('75/100');
        expect(expandedWidget).toContain('Arcane Sovereign');
        expect(expandedWidget).toContain('data-cs-widget-drag="1"');
        expect(expandedWidget).toContain('data-cs-widget-action="open-codex"');
        expect(expandedWidget).toContain('data-cs-widget-action="toggle-collapse"');
        expect(expandedWidget).toContain('data-cs-widget-action="close-widget"');
        expect(expandedWidget).toContain('rt-cfw-ready-dot');

        const collapsedWidget = buildFloatingClassWidgetMarkup(state, { classSystemEnabled: true, classSystemFloatingWidget: true }, { collapsed: true });
        expect(collapsedWidget).toContain('is-collapsed');

        const codexHtml = buildClassCodexMarkup(state, createEmptySkillRegistry(), { classSystemEnabled: true });
        expect(codexHtml).toContain('data-cs-action="discover-classes"');
        expect(codexHtml).toContain('Discover Classes');
    });

    it('defaults classSystemTrackCompanions to false, normalizes non-boolean values, and exposes rpg_class_system_track_companions in settings.html', async () => {
        const defaults = buildDefaultSettings();
        expect(defaults.classSystemTrackCompanions).toBe(false);
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemTrackCompanions');
        expect(getSettings().classSystemTrackCompanions).toBe(false);

        for (const badVal of ['yes', 1, null, {}]) {
            testExtensionSettings.rpg_tracker = { classSystemTrackCompanions: badVal };
            expect(getSettings().classSystemTrackCompanions).toBe(false);
        }

        testExtensionSettings.rpg_tracker = { classSystemTrackCompanions: true };
        expect(getSettings().classSystemTrackCompanions).toBe(true);

        const { readFileSync } = await import('node:fs');
        const settingsHtml = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
        expect(settingsHtml).toContain('id="rpg_class_system_track_companions"');
        expect(settingsHtml).toContain('for="rpg_class_system_track_companions"');
    });

    it('preserves and rolls back hidden ambition hooks across swipes without firing toastr notifications', () => {
        const chatId = 'chat-swipe-hooks';
        const initialState = createEmptyClassSystemState(chatId, 'Warrior');
        initialState.ambition = {
            targetName: 'Dawnblade',
            targetClassId: 'dawnblade',
            kind: 'promotion',
            status: 'active',
            steps: [
                { id: 's1', label: 'Master Warrior (100/100)', type: 'mechanical', done: false, rule: { kind: 'mastery', min: 100 } },
                { id: 's2', label: 'Win a duel at sunrise', type: 'narrative', done: false, rule: null, hooks: [] },
            ],
            hooks: [],
        };

        const settings = {
            classSystemEnabled: true,
            classSystemRequireCapstone: false,
            classSystemAllowLewdClasses: false,
            classSystemByChat: { [chatId]: initialState },
            skillRegistry: createEmptySkillRegistry(),
            currentMemo: '[CHARACTER]\nAria (Warrior): 28/28 HP\n[/CHARACTER]',
            modules: { abilities: true },
        };

        const aiMsg = {
            is_user: false,
            swipe_id: 0,
            mes: [
                'A courier whispers of a dawn tournament at the eastern gate.',
                '<!-- Ambition hook: Dawnblade [s2] — Tournament at the Sun Gate at dawn -->',
            ].join('\n'),
        };
        const chat = [
            { is_user: true, mes: 'I ask about local rumors.' },
            aiMsg,
        ];

        const prevToastr = globalThis.toastr;
        const calls = [];
        globalThis.toastr = {
            info: (msg, title) => calls.push({ level: 'info', msg, title }),
            success: (msg, title) => calls.push({ level: 'success', msg, title }),
            warning: (msg, title) => calls.push({ level: 'warning', msg, title }),
        };
        try {
            // Swipe 0 plants hidden hook cleanly, renders [CLASS_SYSTEM] without leaking spoiler, and fires 0 toasts
            const res0 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(res0.changed).toBe(true);
            expect(res0.applied).toBe(1);
            expect(calls).toHaveLength(0);
            expect(settings.classSystemByChat[chatId].ambition.steps[1].hooks).toHaveLength(1);
            expect(settings.classSystemByChat[chatId].ambition.steps[1].hooks[0]).toMatchObject({
                status: 'active',
                summary: 'Tournament at the Sun Gate at dawn',
            });
            expect(settings.currentMemo).toContain('[CLASS_SYSTEM]');
            expect(settings.currentMemo).not.toContain('Tournament at the Sun Gate at dawn');
            expect(settings.currentMemo).not.toContain('<!--');

            // Pre-gen rollback to Base clears the hook before Swipe 1
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, {
                mode: 'pregen',
                forceRollbackToBase: true,
                markPending: true,
            })).toBe(true);
            expect(settings.classSystemByChat[chatId].ambition.steps[1].hooks).toHaveLength(0);

            // Swipe 1 has no hook -> stays empty and silent
            aiMsg.swipe_id = 1;
            aiMsg.mes = 'The tavern settles into quiet evening chatter.';
            const res1 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(res1.applied).toBe(0);
            expect(settings.classSystemByChat[chatId].ambition.steps[1].hooks).toHaveLength(0);
            expect(calls).toHaveLength(0);

            // Swipe Left back to Swipe 0 -> restores the planted hook without firing toasts
            aiMsg.swipe_id = 0;
            aiMsg.mes = [
                'A courier whispers of a dawn tournament at the eastern gate.',
                '<!-- Ambition hook: Dawnblade [s2] — Tournament at the Sun Gate at dawn -->',
            ].join('\n');
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
            expect(settings.classSystemByChat[chatId].ambition.steps[1].hooks).toHaveLength(1);
            expect(settings.classSystemByChat[chatId].ambition.steps[1].hooks[0].summary).toBe('Tournament at the Sun Gate at dawn');
            expect(calls).toHaveLength(0);

            // Swipe Right back to Swipe 1 -> rolls the hook back cleanly
            aiMsg.swipe_id = 1;
            aiMsg.mes = 'The tavern settles into quiet evening chatter.';
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
            expect(settings.classSystemByChat[chatId].ambition.steps[1].hooks).toHaveLength(0);
            expect(calls).toHaveLength(0);
        } finally {
            globalThis.toastr = prevToastr;
        }
    });

    it('handles duplicate already-completed Ambition progress annotations without state corruption, fall-through, or duplicate toasts', () => {
        const chatId = 'chat-dup-ambition';
        const initialState = createEmptyClassSystemState(chatId, 'Warrior');
        initialState.ambition = {
            targetName: 'Dawnblade',
            targetClassId: 'dawnblade',
            kind: 'promotion',
            status: 'active',
            steps: [
                { id: 's1', label: 'Master Warrior (100/100)', type: 'mechanical', done: false, rule: { kind: 'mastery', min: 100 } },
                { id: 's2', label: 'Earn the sun-forged blade', type: 'narrative', done: false, rule: null },
                { id: 's3', label: 'Defeat the Shade Knight', type: 'narrative', done: false, rule: null },
            ],
        };

        const settings = {
            classSystemEnabled: true,
            classSystemRequireCapstone: false,
            classSystemAllowLewdClasses: false,
            classSystemByChat: { [chatId]: initialState },
            skillRegistry: createEmptySkillRegistry(),
            currentMemo: '[CHARACTER]\nAria (Warrior): 28/28 HP\n[/CHARACTER]',
            modules: { abilities: true },
        };

        const msg1 = {
            is_user: false,
            swipe_id: 0,
            mes: 'Aria draws the relic from the crypt altar. *(Ambition progress: Dawnblade. Milestone: Earn the sun-forged blade)*',
        };
        const chat = [
            { is_user: true, mes: 'I claim the relic from the altar.' },
            msg1,
        ];

        const prevToastr = globalThis.toastr;
        const calls = [];
        globalThis.toastr = {
            info: (msg, title) => calls.push({ level: 'info', msg, title }),
            success: (msg, title) => calls.push({ level: 'success', msg, title }),
            warning: (msg, title) => calls.push({ level: 'warning', msg, title }),
        };
        try {
            // Turn 1 completes s2 and fires exactly 1 toast; s3 remains incomplete
            const res1 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(res1.changed).toBe(true);
            expect(res1.applied).toBe(1);
            expect(calls).toHaveLength(1);
            expect(calls[0]).toMatchObject({ level: 'info', title: 'Class System', msg: 'Ambition Progress: Dawnblade' });
            expect(settings.classSystemByChat[chatId].ambition.steps.find(s => s.id === 's2').done).toBe(true);
            expect(settings.classSystemByChat[chatId].ambition.steps.find(s => s.id === 's3').done).toBe(false);
            expect(settings.classSystemByChat[chatId].ambition.status).toBe('active');

            // Turn 2 repeats the already-completed milestone (both by milestone text and explicit [s2]):
            // must be treated as a no-op with zero fall-through to s3 and zero duplicate toasts
            chat.push(
                { is_user: true, mes: 'I examine the blade again.' },
                {
                    is_user: false,
                    swipe_id: 0,
                    mes: [
                        'The sun-forged blade hums softly in Aria\'s grip.',
                        '*(Ambition progress: Dawnblade. Milestone: Earn the sun-forged blade)*',
                        '*(Ambition progress: Dawnblade [s2]. Milestone: Earn the sun-forged blade)*',
                    ].join('\n'),
                },
            );
            const resDup = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(resDup.changed).toBe(false);
            expect(resDup.applied).toBe(0);
            expect(resDup.result.applied.every(entry => entry.result?.alreadyDone === true)).toBe(true);
            expect(settings.classSystemByChat[chatId].ambition.steps.find(s => s.id === 's2')).toMatchObject({
                done: true,
                completedNote: 'Earn the sun-forged blade',
            });
            expect(settings.classSystemByChat[chatId].ambition.steps.find(s => s.id === 's3').done).toBe(false);
            expect(settings.classSystemByChat[chatId].ambition.status).toBe('active');
            expect(calls).toHaveLength(1);

            // Pre-gen rollback on Turn 1 resets s2 to incomplete before Swipe 1 generates
            chat.splice(2, 2);
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, {
                mode: 'pregen',
                forceRollbackToBase: true,
                markPending: true,
            })).toBe(true);
            expect(settings.classSystemByChat[chatId].ambition.steps.find(s => s.id === 's2').done).toBe(false);
            expect(settings.classSystemByChat[chatId].ambition.steps.find(s => s.id === 's3').done).toBe(false);

            // Swipe 1 has no milestone -> s2 stays incomplete
            msg1.swipe_id = 1;
            msg1.mes = 'Aria rests beside the crypt entrance.';
            const resSwipe1 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(resSwipe1.applied).toBe(0);
            expect(settings.classSystemByChat[chatId].ambition.steps.find(s => s.id === 's2').done).toBe(false);

            // Swipe Left back to Swipe 0 -> restores s2 completion cleanly without firing extra toasts
            msg1.swipe_id = 0;
            msg1.mes = 'Aria draws the relic from the crypt altar. *(Ambition progress: Dawnblade. Milestone: Earn the sun-forged blade)*';
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
            expect(settings.classSystemByChat[chatId].ambition.steps.find(s => s.id === 's2').done).toBe(true);
            expect(settings.classSystemByChat[chatId].ambition.steps.find(s => s.id === 's3').done).toBe(false);
            expect(calls).toHaveLength(1);
        } finally {
            globalThis.toastr = prevToastr;
        }
    });

    it('processes companion and NPC class transitions with [PARTY] sync, skillRegistry sync, prefixed toasts, and clean swipe rollback', () => {
        const chatId = 'chat-companions-swipe';
        const registry = createEmptySkillRegistry();
        upsertSkillClass(registry, buildFallbackClassCard('Warrior'));
        upsertSkillClass(registry, buildFallbackClassCard('Cleric'));
        upsertSkillClass(registry, buildFallbackClassCard('Paladin'));
        upsertSkillClass(registry, buildFallbackClassCard('Mage'));
        upsertSkillClass(registry, buildFallbackClassCard('Thrall', { allowLewdClasses: true }));

        const initialMemo = [
            '[CHARACTER]',
            'Aria (Warrior): 28/28 HP',
            '[/CHARACTER]',
            '',
            '[PARTY]',
            'Lyra (Cleric): 24/24 HP | AC 16',
            '[/PARTY]',
        ].join('\n');

        const settings = {
            classSystemEnabled: true,
            classSystemTrackCompanions: true,
            classSystemRequireCapstone: false,
            classSystemAllowLewdClasses: true,
            classSystemByChat: {},
            skillRegistry: registry,
            currentMemo: initialMemo,
            modules: { abilities: true },
        };

        const aiMsg = {
            is_user: false,
            swipe_id: 0,
            mes: 'Lyra tends the camp lanterns in silence.',
        };
        const chat = [
            { is_user: true, mes: 'We make camp near the shrine.' },
            aiMsg,
        ];

        const prevToastr = globalThis.toastr;
        const calls = [];
        globalThis.toastr = {
            info: (msg, title) => calls.push({ level: 'info', msg, title }),
            success: (msg, title) => calls.push({ level: 'success', msg, title }),
            warning: (msg, title) => calls.push({ level: 'warning', msg, title }),
        };
        try {
            // Swipe 0 enrolls Lyra as a party Cleric and syncs Cleric skills to Lyra
            const res0 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(res0.applied).toBe(0);
            expect(settings.classSystemByChat[chatId].companions.lyra).toMatchObject({
                name: 'Lyra',
                role: 'party',
                activeClassName: 'Cleric',
            });
            expect(settings.currentMemo).toContain('Companions: Lyra — Cleric (Novice, 0/100)');
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Cleric Grace')?.owners).toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'character', name: 'Lyra' })]),
            );
            expect(calls).toHaveLength(0);

            // Pre-gen rollback before generating Swipe 1
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, {
                mode: 'pregen',
                forceRollbackToBase: true,
                markPending: true,
            })).toBe(true);

            // Swipe 1 applies companion Class change (Lyra) and NPC Forced class change (Lady Vespera)
            aiMsg.swipe_id = 1;
            aiMsg.mes = [
                'Lyra swears the sacred oath as a cursed collar snaps onto Lady Vespera.',
                '*(Class change [Lyra]: Cleric → Paladin. Reason: Took the vow)*',
                '*(Forced class change [Lady Vespera]: Mage → Thrall. Cause: Cursed collar)*',
            ].join('\n');

            const res1 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(res1.changed).toBe(true);
            expect(res1.applied).toBe(2);

            const stateAfter1 = settings.classSystemByChat[chatId];
            expect(stateAfter1.companions.lyra).toMatchObject({
                name: 'Lyra',
                role: 'party',
                activeClassName: 'Paladin',
            });
            expect(stateAfter1.companions['lady-vespera']).toMatchObject({
                name: 'Lady Vespera',
                role: 'npc',
                activeClassName: 'Thrall',
            });
            expect(stateAfter1.companions['lady-vespera'].forcedArc).toMatchObject({
                className: 'Thrall',
                priorClassName: 'Mage',
                cause: 'Cursed collar',
            });

            // [PARTY] header updates to Lyra (Paladin) and [CLASS_SYSTEM] reflects Paladin
            expect(settings.currentMemo).toContain('Lyra (Paladin): 24/24 HP | AC 16');
            expect(settings.currentMemo).not.toContain('Lyra (Cleric): 24/24 HP');
            expect(settings.currentMemo).toContain('Companions: Lyra — Paladin (Novice, 0/100)');
            expect(settings.currentMemo).not.toContain('Lady Vespera');

            // Companion Paladin skills are synced to Lyra and prior unmastered Cleric skills are shelved
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Paladin Stance')?.owners).toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'character', name: 'Lyra' })]),
            );
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Cleric Grace')?.owners.some(
                owner => owner.type === 'character' && owner.name === 'Lyra',
            )).toBe(false);

            // Toasts are prefixed with companion/NPC names
            expect(calls).toHaveLength(2);
            expect(calls[0]).toMatchObject({
                level: 'success',
                title: 'Class System',
                msg: 'Lyra — Class Changed: Cleric → Paladin',
            });
            expect(calls[1]).toMatchObject({
                level: 'warning',
                title: 'Class System',
                msg: 'Lady Vespera — Forced Class Change: Mage → Thrall',
            });

            // Swipe Left back to Swipe 0 -> rolls back companion class, removes NPC entry, and re-syncs Cleric skill
            aiMsg.swipe_id = 0;
            aiMsg.mes = 'Lyra tends the camp lanterns in silence.';
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);

            const rolledState = settings.classSystemByChat[chatId];
            expect(rolledState.companions.lyra.activeClassName).toBe('Cleric');
            expect(rolledState.companions['lady-vespera']).toBeUndefined();
            expect(settings.currentMemo).toContain('Companions: Lyra — Cleric (Novice, 0/100)');
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Cleric Grace')?.owners).toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'character', name: 'Lyra' })]),
            );

            // Swipe Right back to Swipe 1 -> cleanly restores Lyra (Paladin) and Lady Vespera (Thrall forcedArc)
            aiMsg.swipe_id = 1;
            aiMsg.mes = [
                'Lyra swears the sacred oath as a cursed collar snaps onto Lady Vespera.',
                '*(Class change [Lyra]: Cleric → Paladin. Reason: Took the vow)*',
                '*(Forced class change [Lady Vespera]: Mage → Thrall. Cause: Cursed collar)*',
            ].join('\n');
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
            expect(settings.classSystemByChat[chatId].companions.lyra.activeClassName).toBe('Paladin');
            expect(settings.classSystemByChat[chatId].companions['lady-vespera']?.forcedArc?.className).toBe('Thrall');
            expect(settings.currentMemo).toContain('Companions: Lyra — Paladin (Novice, 0/100)');
        } finally {
            globalThis.toastr = prevToastr;
        }
    });

    it('defaults Race System opt-in settings to false, normalizes non-booleans, registers CHAT_STATE_GLOBAL_UI_KEYS, and exposes checkboxes in settings.html', async () => {
        const defaults = buildDefaultSettings();
        expect(defaults.classSystemRacesEnabled).toBe(false);
        expect(defaults.classSystemRaceEvolutionsEnabled).toBe(false);
        expect(defaults.classSystemTransformationsEnabled).toBe(false);

        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemRacesEnabled');
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemRaceEvolutionsEnabled');
        expect(CHAT_STATE_GLOBAL_UI_KEYS).toContain('classSystemTransformationsEnabled');

        const fresh = getSettings();
        expect(fresh.classSystemRacesEnabled).toBe(false);
        expect(fresh.classSystemRaceEvolutionsEnabled).toBe(false);
        expect(fresh.classSystemTransformationsEnabled).toBe(false);

        for (const badVal of ['yes', 1, null, {}]) {
            testExtensionSettings.rpg_tracker = {
                classSystemRacesEnabled: badVal,
                classSystemRaceEvolutionsEnabled: badVal,
                classSystemTransformationsEnabled: badVal,
            };
            const normalized = getSettings();
            expect(normalized.classSystemRacesEnabled).toBe(false);
            expect(normalized.classSystemRaceEvolutionsEnabled).toBe(false);
            expect(normalized.classSystemTransformationsEnabled).toBe(false);
        }

        testExtensionSettings.rpg_tracker = {
            classSystemRacesEnabled: true,
            classSystemRaceEvolutionsEnabled: true,
            classSystemTransformationsEnabled: true,
        };
        const enabled = getSettings();
        expect(enabled.classSystemRacesEnabled).toBe(true);
        expect(enabled.classSystemRaceEvolutionsEnabled).toBe(true);
        expect(enabled.classSystemTransformationsEnabled).toBe(true);

        const { readFileSync } = await import('node:fs');
        const settingsHtml = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
        expect(settingsHtml).toContain('id="rpg_class_system_races_enabled"');
        expect(settingsHtml).toContain('for="rpg_class_system_races_enabled"');
        expect(settingsHtml).toContain('id="rpg_class_system_race_evolutions_enabled"');
        expect(settingsHtml).toContain('for="rpg_class_system_race_evolutions_enabled"');
        expect(settingsHtml).toContain('id="rpg_class_system_transformations_enabled"');
        expect(settingsHtml).toContain('for="rpg_class_system_transformations_enabled"');
    });

    it('preserves and rolls back hidden lineage hooks on state.raceAmbition across swipes without leaking into [CLASS_SYSTEM] or firing toasts', () => {
        const chatId = 'chat-swipe-lineage-hooks';
        const initialState = createEmptyClassSystemState(chatId, 'Warrior');
        initialState.raceId = 'goblin';
        initialState.raceName = 'Goblin';
        initialState.raceHistory = {
            goblin: {
                raceId: 'goblin',
                name: 'Goblin',
                kind: 'base',
                awakened: false,
                lastActiveAt: Date.now(),
            },
        };
        initialState.raceAmbition = {
            targetName: 'Hobgoblin',
            targetRaceId: 'hobgoblin',
            kind: 'evolution',
            status: 'active',
            steps: [
                { id: 's1', label: 'Survive the blood crucible', type: 'narrative', done: false, rule: null, hooks: [] },
            ],
            hooks: [],
        };

        const settings = {
            classSystemEnabled: true,
            classSystemRacesEnabled: true,
            classSystemRaceEvolutionsEnabled: true,
            classSystemTransformationsEnabled: true,
            classSystemRequireCapstone: false,
            classSystemAllowLewdClasses: false,
            classSystemByChat: { [chatId]: initialState },
            skillRegistry: createEmptySkillRegistry(),
            currentMemo: '[CHARACTER]\nAria (Warrior): 28/28 HP\nSpecies: Goblin\n[/CHARACTER]',
            modules: { abilities: true },
        };

        const aiMsg = {
            is_user: false,
            swipe_id: 0,
            mes: [
                'A scarred war-chief mutters about the red trial beneath the citadel.',
                '<!-- Lineage hook: Hobgoblin [s1] — Rumors of an underground blood crucible beneath the citadel -->',
            ].join('\n'),
        };
        const chat = [
            { is_user: true, mes: 'I ask the war-chief about the trials.' },
            aiMsg,
        ];

        const prevToastr = globalThis.toastr;
        const calls = [];
        globalThis.toastr = {
            info: (msg, title) => calls.push({ level: 'info', msg, title }),
            success: (msg, title) => calls.push({ level: 'success', msg, title }),
            warning: (msg, title) => calls.push({ level: 'warning', msg, title }),
        };
        try {
            // Swipe 0 plants hidden lineage hook on state.raceAmbition, keeps it out of [CLASS_SYSTEM], and fires 0 toasts
            const res0 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(res0.changed).toBe(true);
            expect(res0.applied).toBe(1);
            expect(calls).toHaveLength(0);
            expect(settings.classSystemByChat[chatId].raceAmbition.steps[0].hooks).toHaveLength(1);
            expect(settings.classSystemByChat[chatId].raceAmbition.steps[0].hooks[0]).toMatchObject({
                status: 'active',
                summary: 'Rumors of an underground blood crucible beneath the citadel',
            });
            expect(settings.currentMemo).toContain('[CLASS_SYSTEM]');
            expect(settings.currentMemo).toContain('Lineage Goal: Hobgoblin');
            expect(settings.currentMemo).not.toContain('Rumors of an underground blood crucible beneath the citadel');
            expect(settings.currentMemo).not.toContain('<!--');

            // Pre-gen rollback clears the lineage hook before Swipe 1
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, {
                mode: 'pregen',
                forceRollbackToBase: true,
                markPending: true,
            })).toBe(true);
            expect(settings.classSystemByChat[chatId].raceAmbition.steps[0].hooks).toHaveLength(0);

            // Swipe 1 has no lineage hook -> remains empty and silent
            aiMsg.swipe_id = 1;
            aiMsg.mes = 'The war-chief drinks in silence.';
            const res1 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(res1.applied).toBe(0);
            expect(settings.classSystemByChat[chatId].raceAmbition.steps[0].hooks).toHaveLength(0);
            expect(calls).toHaveLength(0);

            // Swipe Left back to Swipe 0 -> restores the planted lineage hook without firing toasts
            aiMsg.swipe_id = 0;
            aiMsg.mes = [
                'A scarred war-chief mutters about the red trial beneath the citadel.',
                '<!-- Lineage hook: Hobgoblin [s1] — Rumors of an underground blood crucible beneath the citadel -->',
            ].join('\n');
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
            expect(settings.classSystemByChat[chatId].raceAmbition.steps[0].hooks).toHaveLength(1);
            expect(settings.classSystemByChat[chatId].raceAmbition.steps[0].hooks[0].summary).toBe(
                'Rumors of an underground blood crucible beneath the citadel',
            );
            expect(calls).toHaveLength(0);

            // Swipe Right back to Swipe 1 -> rolls back the lineage hook cleanly
            aiMsg.swipe_id = 1;
            aiMsg.mes = 'The war-chief drinks in silence.';
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
            expect(settings.classSystemByChat[chatId].raceAmbition.steps[0].hooks).toHaveLength(0);
            expect(calls).toHaveLength(0);
        } finally {
            globalThis.toastr = prevToastr;
        }
    });

    it('processes Race evolution with [CHARACTER] Species sync, [CLASS_SYSTEM] Race update, skillRegistry swap, toast, and clean swipe rollback', () => {
        const chatId = 'chat-swipe-race-evo';
        const registry = createEmptySkillRegistry();
        upsertSkillClass(registry, buildFallbackClassCard('Warrior'));
        upsertSkillRace(registry, buildFallbackRaceCard('Goblin'));
        upsertSkillRace(registry, buildFallbackRaceCard('Hobgoblin'));

        const settings = {
            classSystemEnabled: true,
            classSystemRacesEnabled: true,
            classSystemRaceEvolutionsEnabled: true,
            classSystemTransformationsEnabled: true,
            classSystemRequireCapstone: false,
            classSystemAllowLewdClasses: false,
            classSystemByChat: {},
            skillRegistry: registry,
            currentMemo: '[CHARACTER]\nAria (Warrior): 28/28 HP\nSpecies: Goblin\n[/CHARACTER]',
            modules: { abilities: true },
        };

        const aiMsg = {
            is_user: false,
            swipe_id: 0,
            mes: 'Aria inspects the glowing brazier in the crucible chamber.',
        };
        const chat = [
            { is_user: true, mes: 'I step toward the brazier.' },
            aiMsg,
        ];

        const prevToastr = globalThis.toastr;
        const calls = [];
        globalThis.toastr = {
            info: (msg, title) => calls.push({ level: 'info', msg, title }),
            success: (msg, title) => calls.push({ level: 'success', msg, title }),
            warning: (msg, title) => calls.push({ level: 'warning', msg, title }),
        };
        try {
            // Swipe 0 seeds Goblin race state and Goblin innate skills
            const res0 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(res0.applied).toBe(0);
            expect(settings.classSystemByChat[chatId].raceName).toBe('Goblin');
            expect(settings.currentMemo).toContain('Race: ((BADGE)) Goblin');
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Mutable Anatomy')?.owners).toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'character', name: 'Aria' })]),
            );
            expect(calls).toHaveLength(0);

            // Pre-gen rollback before generating Swipe 1
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, {
                mode: 'pregen',
                forceRollbackToBase: true,
                markPending: true,
            })).toBe(true);

            // Swipe 1 evolves Goblin -> Hobgoblin
            aiMsg.swipe_id = 1;
            aiMsg.mes = [
                'Crimson fire reshapes Aria\'s frame into towering martial poise.',
                '*(Race evolution: Goblin → Hobgoblin. Reason: Survived the blood crucible)*',
            ].join('\n');

            const res1 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(res1.changed).toBe(true);
            expect(res1.applied).toBe(1);

            const evolvedState = settings.classSystemByChat[chatId];
            expect(evolvedState.raceName).toBe('Hobgoblin');
            expect(evolvedState.raceId).toBe('hobgoblin');

            // [CHARACTER] Species: synced via syncSpeciesInMemo and [CLASS_SYSTEM] Race: updated
            expect(settings.currentMemo).toContain('Species: Hobgoblin');
            expect(settings.currentMemo).not.toContain('Species: Goblin');
            expect(settings.currentMemo).toContain('Race: ((BADGE)) Hobgoblin');

            // Racial skills swapped in skillRegistry (Hobgoblin gained, Goblin shelved)
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Adaptive Grit')?.owners).toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'character', name: 'Aria' })]),
            );
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Mutable Anatomy')?.owners.some(
                owner => owner.type === 'character' && owner.name === 'Aria',
            )).toBe(false);

            // Toast fired for race evolution
            expect(calls).toHaveLength(1);
            expect(calls[0]).toMatchObject({
                level: 'success',
                title: 'Class System',
                msg: 'Race Evolved: Goblin → Hobgoblin',
            });

            // Swipe Left back to Swipe 0 -> rolls back race, [CLASS_SYSTEM] Race:, and restores Goblin skills
            aiMsg.swipe_id = 0;
            aiMsg.mes = 'Aria inspects the glowing brazier in the crucible chamber.';
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
            expect(settings.classSystemByChat[chatId].raceName).toBe('Goblin');
            expect(settings.classSystemByChat[chatId].raceId).toBe('goblin');
            expect(settings.currentMemo).toContain('Race: ((BADGE)) Goblin');
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Mutable Anatomy')?.owners).toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'character', name: 'Aria' })]),
            );

            // Swipe Right back to Swipe 1 -> restores Hobgoblin cleanly
            aiMsg.swipe_id = 1;
            aiMsg.mes = [
                'Crimson fire reshapes Aria\'s frame into towering martial poise.',
                '*(Race evolution: Goblin → Hobgoblin. Reason: Survived the blood crucible)*',
            ].join('\n');
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
            expect(settings.classSystemByChat[chatId].raceName).toBe('Hobgoblin');
            expect(settings.currentMemo).toContain('Race: ((BADGE)) Hobgoblin');
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Adaptive Grit')?.owners).toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'character', name: 'Aria' })]),
            );
        } finally {
            globalThis.toastr = prevToastr;
        }
    });

    it('processes companion Forced race change and PC Transformation active with [PARTY] species sync, Active Form update, companion-prefixed toast, and clean swipe rollback', () => {
        const chatId = 'chat-swipe-forced-race-transform';
        const registry = createEmptySkillRegistry();
        upsertSkillClass(registry, buildFallbackClassCard('Warrior'));
        upsertSkillClass(registry, buildFallbackClassCard('Cleric'));
        upsertSkillRace(registry, buildFallbackRaceCard('Human'));
        upsertSkillRace(registry, buildFallbackRaceCard('High Elf'));
        upsertSkillRace(registry, buildFallbackRaceCard('Vampire', { allowLewdClasses: true }));
        upsertSkillForm(registry, buildFallbackTransformationForm('Dragon Aspect'));

        const initialMemo = [
            '[CHARACTER]',
            'Aria (Warrior): 28/28 HP',
            'Species: Human',
            '[/CHARACTER]',
            '',
            '[PARTY]',
            'Lyra (High Elf, Cleric): 24/24 HP | AC 16',
            '[/PARTY]',
        ].join('\n');

        const settings = {
            classSystemEnabled: true,
            classSystemTrackCompanions: true,
            classSystemRacesEnabled: true,
            classSystemRaceEvolutionsEnabled: true,
            classSystemTransformationsEnabled: true,
            classSystemRequireCapstone: false,
            classSystemAllowLewdClasses: true,
            classSystemByChat: {},
            skillRegistry: registry,
            currentMemo: initialMemo,
            modules: { abilities: true },
        };

        const aiMsg = {
            is_user: false,
            swipe_id: 0,
            mes: 'Lyra wards the chapel doorway while Aria watches the shadows.',
        };
        const chat = [
            { is_user: true, mes: 'We hold the chapel entrance.' },
            aiMsg,
        ];

        const prevToastr = globalThis.toastr;
        const calls = [];
        globalThis.toastr = {
            info: (msg, title) => calls.push({ level: 'info', msg, title }),
            success: (msg, title) => calls.push({ level: 'success', msg, title }),
            warning: (msg, title) => calls.push({ level: 'warning', msg, title }),
        };
        try {
            // Swipe 0 enrolls Lyra as High Elf Cleric and Aria as Human Warrior
            const res0 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(res0.applied).toBe(0);
            expect(settings.classSystemByChat[chatId].raceName).toBe('Human');
            expect(settings.classSystemByChat[chatId].companions.lyra).toMatchObject({
                name: 'Lyra',
                role: 'party',
                raceName: 'High Elf',
                activeClassName: 'Cleric',
            });
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Fey Ancestry')?.owners).toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'character', name: 'Lyra' })]),
            );
            expect(calls).toHaveLength(0);

            // Pre-gen rollback before generating Swipe 1
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, {
                mode: 'pregen',
                forceRollbackToBase: true,
                markPending: true,
            })).toBe(true);

            // Swipe 1 applies Forced race change on Lyra and Transformation active on PC Aria
            aiMsg.swipe_id = 1;
            aiMsg.mes = [
                'Fangs sink into Lyra\'s throat as Aria ignites an ancient draconic mantle.',
                '*(Forced race change [Lyra]: High Elf → Vampire. Cause: Crimson bite)*',
                '*(Transformation active: Dragon Aspect)*',
            ].join('\n');

            const res1 = processClassSystemForAssistantMessage(chat, settings, chatId);
            expect(res1.changed).toBe(true);
            expect(res1.applied).toBe(2);

            const stateAfter1 = settings.classSystemByChat[chatId];
            expect(stateAfter1.companions.lyra.raceName).toBe('Vampire');
            expect(stateAfter1.companions.lyra.forcedRaceArc).toMatchObject({
                raceName: 'Vampire',
                priorRaceName: 'High Elf',
                cause: 'Crimson bite',
            });
            expect(stateAfter1.activeFormName).toBe('Dragon Aspect');
            expect(stateAfter1.activeFormId).toBe('dragon-aspect');

            // [PARTY] species updated to Vampire, [CLASS_SYSTEM] reflects Forced Race and Active Form
            expect(settings.currentMemo).toContain('Lyra (Vampire, Cleric): 24/24 HP | AC 16');
            expect(settings.currentMemo).not.toContain('Lyra (High Elf, Cleric): 24/24 HP');
            expect(settings.currentMemo).toContain('Forced Race: Vampire');
            expect(settings.currentMemo).toContain('Active Form: ((BADGE)) Dragon Aspect');

            // Skill registry updates Lyra's racial skills and adds Dragon Aspect form skill for Aria
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Intoxicating Glamour')?.owners).toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'character', name: 'Lyra' })]),
            );
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Fey Ancestry')?.owners.some(
                owner => owner.type === 'character' && owner.name === 'Lyra',
            )).toBe(false);
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Dragon Aspect Resonance')?.owners).toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'character', name: 'Aria' })]),
            );

            // Companion-prefixed forced race change toast + PC transformation toast fired
            expect(calls).toHaveLength(2);
            expect(calls[0]).toMatchObject({
                level: 'warning',
                title: 'Class System',
                msg: 'Lyra — Forced Race Change: High Elf → Vampire',
            });
            expect(calls[1]).toMatchObject({
                level: 'success',
                title: 'Class System',
                msg: 'Transformation Active: Dragon Aspect',
            });

            // Swipe Left back to Swipe 0 -> rolls back Lyra's forced race, PC's active form, [CLASS_SYSTEM] memo, and Lyra's racial skill
            aiMsg.swipe_id = 0;
            aiMsg.mes = 'Lyra wards the chapel doorway while Aria watches the shadows.';
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);

            const rolledState = settings.classSystemByChat[chatId];
            expect(rolledState.companions.lyra.raceName).toBe('High Elf');
            expect(rolledState.companions.lyra.forcedRaceArc).toBeNull();
            expect(rolledState.activeFormName).toBe('');
            expect(settings.currentMemo).not.toContain('Active Form:');
            expect(settings.currentMemo).not.toContain('Forced Race: Vampire');
            expect(findSkillRegistryEntry(settings.skillRegistry, 'Fey Ancestry')?.owners).toEqual(
                expect.arrayContaining([expect.objectContaining({ type: 'character', name: 'Lyra' })]),
            );

            // Swipe Right back to Swipe 1 -> cleanly restores Lyra's Vampire forcedRaceArc and Aria's Dragon Aspect
            aiMsg.swipe_id = 1;
            aiMsg.mes = [
                'Fangs sink into Lyra\'s throat as Aria ignites an ancient draconic mantle.',
                '*(Forced race change [Lyra]: High Elf → Vampire. Cause: Crimson bite)*',
                '*(Transformation active: Dragon Aspect)*',
            ].join('\n');
            expect(handleClassSystemSwipeRollback(chat, settings, chatId, { mode: 'swipe' })).toBe(true);
            expect(settings.classSystemByChat[chatId].companions.lyra.raceName).toBe('Vampire');
            expect(settings.classSystemByChat[chatId].companions.lyra.forcedRaceArc?.cause).toBe('Crimson bite');
            expect(settings.classSystemByChat[chatId].activeFormName).toBe('Dragon Aspect');
            expect(settings.currentMemo).toContain('Active Form: ((BADGE)) Dragon Aspect');
            expect(settings.currentMemo).toContain('Forced Race: Vampire');
        } finally {
            globalThis.toastr = prevToastr;
        }
    });
});
