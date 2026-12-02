import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testExtensionSettings } from './setup.js';

vi.mock('../portrait-storage.js', () => ({
    lookupCustomPortraitSrc: () => '',
}));
vi.mock('../../../../script.js', () => ({
    getRequestHeaders: () => ({}),
}));

import {
    clampCombatBlockState,
    getCombatMemoState,
    hasFightingPlayerInMemo,
} from '../src/state/combat-persistence.js';
import { mergeMemo } from '../memo-processor.js';
import {
    buildCombatTrackerReport,
    syncCombatResultToMemo,
} from '../src/features/tactical-combat/tactical-combat-memo.js';
import {
    buildNarrationBlock,
    buildPostAftermathTrackerContext,
} from '../src/features/tactical-combat/tactical-combat-outcome.js';
import { DEFAULT_TACTICAL_OUTCOME_PROMPT } from '../src/features/tactical-combat/tactical-combat-prompts.js';
import { DEFAULT_TRADITIONAL_OUTCOME_PROMPT } from '../src/features/traditional-combat/traditional-combat-prompts.js';
import { setPendingNarration } from '../src/features/tactical-combat/tactical-combat-store.js';
import { getSettings } from '../src/state/settings.js';
import { MODULE_NAME } from '../src/state/schema-sections.js';
import { FACTORY_SETTINGS_VERSION } from '../src/state/defaults.js';
import {
    buildTacticalCombatRuntimeOverride,
    buildTraditionalCombatRuntimeOverride,
    syncTacticalCombatToolRegistration,
    syncTraditionalCombatToolRegistration,
} from '../narrative-hooks.js';

describe('combat defeat aftermath guards', () => {
    let registerFunctionTool;
    let unregisterFunctionTool;

    beforeEach(() => {
        for (const key of Object.keys(testExtensionSettings)) delete testExtensionSettings[key];
        registerFunctionTool = vi.fn();
        unregisterFunctionTool = vi.fn();
        testExtensionSettings.rpg_tracker = {
            combatStyle: 'tactical',
            tacticalCombatEnabled: true,
            traditionalCombatEnabled: true,
            syspromptModules: { tactical_combat: true, traditional_combat: true },
            combatDefeatedUi: [],
            currentMemo: '',
        };
        vi.spyOn(SillyTavern, 'getContext').mockReturnValue({
            extensionSettings: testExtensionSettings,
            chatId: 'vitest-defeat-chat',
            registerFunctionTool,
            unregisterFunctionTool,
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('hasFightingPlayerInMemo', () => {
        it('returns false when the solo PC is at 0 HP or marked defeated/unconscious', () => {
            expect(hasFightingPlayerInMemo('[CHARACTER]\nAria: 0/20 HP\nStatus: Healthy\n[/CHARACTER]')).toBe(false);
            expect(hasFightingPlayerInMemo('[CHARACTER]\nAria: 0/20 HP\nStatus: Defeated\n[/CHARACTER]')).toBe(false);
            expect(hasFightingPlayerInMemo('[CHARACTER]\nAria: 12/20 HP\nStatus: Unconscious (Dying)\n[/CHARACTER]')).toBe(false);
            expect(hasFightingPlayerInMemo('[CHARACTER]\nAria\nHP: 0/20\nStatus: Healthy\n[/CHARACTER]')).toBe(false);
        });

        it('returns false when both PC and all party companions are defeated or at 0 HP', () => {
            const memo = `[CHARACTER]
Aria: 0/20 HP
Status: Defeated
[/CHARACTER]

[PARTY]
- Lyra: 0/18 HP
  Status: Unconscious (Dying)
- Garrick: 10/25 HP
  Status: Willpower broken
[/PARTY]`;
            expect(hasFightingPlayerInMemo(memo)).toBe(false);
        });

        it('returns true when at least one party member can still fight or when PC recovers', () => {
            const companionAlive = `[CHARACTER]
Aria: 0/20 HP
Status: Defeated
[/CHARACTER]

[PARTY]
- Lyra: 14/18 HP
  Status: Healthy
[/PARTY]`;
            expect(hasFightingPlayerInMemo(companionAlive)).toBe(true);
            expect(hasFightingPlayerInMemo('[CHARACTER]\nAria: 6/20 HP\nStatus: Injured\n[/CHARACTER]')).toBe(true);
            expect(hasFightingPlayerInMemo('[EVENT]\nWalking down the road.\n[/EVENT]')).toBe(true);
            expect(hasFightingPlayerInMemo('[CHARACTER]\nAria: ?/? HP\nStatus: Healthy\n[/CHARACTER]')).toBe(true);
        });
    });

    describe('clampCombatBlockState & mergeMemo enforcement', () => {
        it('downgrades LLM-authored COMBAT STATE: ACTIVE to DORMANT whenever no board is active', () => {
            const incoming = `[COMBAT]
COMBAT STATE: ACTIVE
COMBAT ROUND 3
ENEMIES:
Bandit Captain: 14/24 HP
Status: Healthy
[/COMBAT]`;
            const merged = mergeMemo('[CHARACTER]\nAria: 0/20 HP\nStatus: Defeated\n[/CHARACTER]', incoming);
            expect(merged).toContain('COMBAT STATE: DORMANT');
            expect(merged).not.toContain('COMBAT STATE: ACTIVE');
            expect(merged).not.toContain('COMBAT ROUND 3');
            expect(getCombatMemoState(merged)).toBe('dormant');
        });

        it('preserves COMBAT STATE: HOSTILE on normal turns when no aftermath clamp is active', () => {
            const incoming = `[COMBAT]
COMBAT STATE: HOSTILE
COMBAT ROUND 1
ENEMIES:
Bandit Captain: 24/24 HP
Status: Healthy
[/COMBAT]`;
            const merged = mergeMemo('[CHARACTER]\nAria: 20/20 HP\nStatus: Healthy\n[/CHARACTER]', incoming);
            expect(merged).toContain('COMBAT STATE: HOSTILE');
            expect(getCombatMemoState(merged)).toBe('engaged');
        });

        it('clamps HOSTILE/ACTIVE to DORMANT and strips already-defeated enemies on the post-aftermath pass', () => {
            const incoming = `[COMBAT]
COMBAT STATE: HOSTILE
COMBAT ROUND 4
ENEMIES:
Bandit Grunt: 10/10 HP
Status: Healthy
Bandit Captain: 14/24 HP
Status: Healthy
[/COMBAT]`;
            const merged = mergeMemo(
                '[CHARACTER]\nAria: 0/20 HP\nStatus: Defeated\n[/CHARACTER]',
                incoming,
                {
                    clampCombatToDormant: true,
                    excludedCombatEnemies: ['Bandit Grunt'],
                },
            );
            expect(merged).toContain('COMBAT STATE: DORMANT');
            expect(merged).not.toContain('COMBAT STATE: HOSTILE');
            expect(merged).not.toContain('COMBAT ROUND');
            expect(merged).not.toContain('Bandit Grunt');
            expect(merged).toContain('Bandit Captain');
            expect(getCombatMemoState(merged)).toBe('dormant');
        });

        it('closes [COMBAT] completely if post-aftermath output only resurrects already-defeated enemies', () => {
            const incoming = `[COMBAT]
COMBAT STATE: ACTIVE
COMBAT ROUND 4
ENEMIES:
Bandit Grunt: 10/10 HP
Status: Healthy
[/COMBAT]`;
            const merged = mergeMemo(
                '[CHARACTER]\nAria: 0/20 HP\nStatus: Defeated\n[/CHARACTER]',
                incoming,
                {
                    clampCombatToDormant: true,
                    excludedCombatEnemies: ['Bandit Grunt'],
                },
            );
            expect(merged).not.toContain('[COMBAT]');
            expect(getCombatMemoState(merged)).toBe('absent');
        });

        it('allows COMBAT STATE: ACTIVE only when an active board owns the fight', () => {
            const clamped = clampCombatBlockState(
                'COMBAT STATE: ACTIVE\nCOMBAT ROUND 2\nENEMIES:\nWolf: 12/12 HP\nStatus: Healthy',
                { allowActiveState: true },
            );
            expect(clamped).toContain('COMBAT STATE: ACTIVE');
            expect(clamped).toContain('COMBAT ROUND 2');
        });
    });

    describe('downed 0 HP status sync in syncCombatResultToMemo', () => {
        it('writes Status: Defeated on defeat when the PC is downed at 0 HP and closes [COMBAT]', () => {
            const settings = {
                currentMemo: `[CHARACTER]
Aria: 18/20 HP
Status: Healthy
[/CHARACTER]

[COMBAT]
COMBAT STATE: ACTIVE
COMBAT ROUND 3
ENEMIES:
Bandit Captain: 14/24 HP
Status: Healthy
[/COMBAT]`,
                combatDefeatedUi: [],
            };
            const state = {
                status: 'defeat',
                round: 3,
                units: [
                    {
                        id: 'pc-1',
                        name: 'Aria',
                        side: 'player',
                        originalSide: 'player',
                        isPlayerCharacter: true,
                        hp: 0,
                        maxHp: 20,
                        willpower: 6,
                        maxWillpower: 8,
                        downed: true,
                        defeated: false,
                        stabilized: false,
                        statuses: [],
                    },
                    {
                        id: 'enemy-1',
                        name: 'Bandit Captain',
                        side: 'enemy',
                        hp: 14,
                        maxHp: 24,
                        willpower: 8,
                        maxWillpower: 8,
                        defeated: false,
                    },
                ],
            };
            syncCombatResultToMemo(state, settings);
            expect(settings.currentMemo).toContain('Aria: 0/20 HP');
            expect(settings.currentMemo).toContain('Status: Defeated');
            expect(settings.currentMemo).not.toContain('Status: Healthy');
            expect(settings.currentMemo).toContain('[COMBAT]END_COMBAT[/COMBAT]');
            expect(hasFightingPlayerInMemo(settings.currentMemo)).toBe(false);
        });

        it('writes Unconscious (Dying) / Unconscious (Stabilized) when downed on victory', () => {
            const makeSettings = () => ({
                currentMemo: '[CHARACTER]\nAria: 10/20 HP\nStatus: Healthy\n[/CHARACTER]',
                combatDefeatedUi: [],
            });
            const dyingSettings = makeSettings();
            syncCombatResultToMemo({
                status: 'victory',
                round: 2,
                units: [{
                    id: 'pc-1',
                    name: 'Aria',
                    side: 'player',
                    originalSide: 'player',
                    isPlayerCharacter: true,
                    hp: 0,
                    maxHp: 20,
                    downed: true,
                    defeated: false,
                    stabilized: false,
                }],
            }, dyingSettings);
            expect(dyingSettings.currentMemo).toContain('Status: Unconscious (Dying)');

            const stabilizedSettings = makeSettings();
            syncCombatResultToMemo({
                status: 'victory',
                round: 2,
                units: [{
                    id: 'pc-1',
                    name: 'Aria',
                    side: 'player',
                    originalSide: 'player',
                    isPlayerCharacter: true,
                    hp: 0,
                    maxHp: 20,
                    downed: true,
                    defeated: false,
                    stabilized: true,
                }],
            }, stabilizedSettings);
            expect(stabilizedSettings.currentMemo).toContain('Status: Unconscious (Stabilized)');
        });
    });

    describe('aftermath prompts & post-aftermath tracker context on defeat with surviving enemies', () => {
        const defeatPayload = (kind) => ({
            chatId: 'vitest-defeat-chat',
            stateId: `${kind}-defeat-1`,
            kind,
            title: 'Alley Ambush',
            location: 'Back Alley',
            outcome: {
                status: 'defeat',
                label: 'Defeat',
                mode: kind,
                rounds: 3,
                survivors: [],
                fallen: [{ id: 'pc-1', name: 'Aria' }],
                fled: [],
                defeatedEnemies: [{ id: 'enemy-1', name: 'Bandit Grunt' }],
                enemySurvivors: [{ id: 'enemy-2', name: 'Bandit Captain', hp: 14, maxHp: 24 }],
                enemyFled: [],
                finalUnits: [
                    { name: 'Aria', side: 'player', hp: 0, maxHp: 20, defeated: true },
                    { name: 'Bandit Captain', side: 'enemy', hp: 14, maxHp: 24, defeated: false },
                ],
                highlights: ['Bandit Captain dropped Aria to 0 HP.'],
                details: ['The party has fallen. Aria can fight no longer.'],
            },
        });

        it('never tells tactical or traditional narrators that surviving enemies keep combat active', () => {
            for (const kind of ['tactical', 'traditional']) {
                const settings = {
                    tacticalCombatOutcomePrompt: DEFAULT_TACTICAL_OUTCOME_PROMPT,
                    traditionalCombatOutcomePrompt: DEFAULT_TRADITIONAL_OUTCOME_PROMPT,
                };
                setPendingNarration(settings, defeatPayload(kind), { persist: false });
                const block = buildNarrationBlock(settings, 'vitest-defeat-chat');
                expect(block).toContain('Combat is OVER — even if enemies remain standing');
                expect(block).toContain('The party was defeated');
                expect(block).toContain('COMBAT STATE: DORMANT');
                expect(block).not.toContain('unless remaining enemies are listed above');
                expect(block).not.toContain('unless the result explicitly leaves enemies standing');
            }
        });

        it('builds post-aftermath tracker guard options with DORMANT clamp and excluded resolved foes', () => {
            const opts = buildPostAftermathTrackerContext(defeatPayload('tactical'));
            expect(opts).toBeTruthy();
            expect(opts.clampCombatToDormant).toBe(true);
            expect(opts.excludedCombatEnemies).toEqual(['Bandit Grunt']);
            expect(opts.extraContext).toContain('Bandit Captain');
            expect(opts.extraContext).toContain('COMBAT STATE: DORMANT');
            expect(opts.extraContext).toContain('Do NOT write COMBAT STATE: ACTIVE or COMBAT STATE: HOSTILE');
        });

        it('tells the finalization tracker report not to reopen combat even when enemies remain standing', () => {
            const report = buildCombatTrackerReport({
                status: 'defeat',
                round: 3,
                units: [
                    { id: 'pc-1', name: 'Aria', side: 'player', hp: 0, maxHp: 20, downed: true },
                    { id: 'enemy-2', name: 'Bandit Captain', side: 'enemy', hp: 14, maxHp: 24 },
                ],
            });
            expect(report).toContain('Combat is OVER — even if enemies remain standing');
            expect(report).toContain('Never output COMBAT STATE: ACTIVE or HOSTILE');
            expect(report).toContain('; defeated');
        });
    });

    describe('0 HP narrator runtime override & tool registration guards', () => {
        it('suppresses tactical/traditional overrides and unregisters tools while every player unit is at 0 HP', () => {
            const settings = testExtensionSettings.rpg_tracker;
            settings.currentMemo = `[CHARACTER]
Aria: 0/20 HP
Status: Defeated
[/CHARACTER]

[COMBAT]
COMBAT STATE: HOSTILE
COMBAT ROUND 3
ENEMIES:
Bandit Captain: 14/24 HP
Status: Healthy
[/COMBAT]`;

            expect(buildTacticalCombatRuntimeOverride(settings)).toBe('');
            syncTacticalCombatToolRegistration();
            expect(registerFunctionTool).not.toHaveBeenCalled();
            expect(unregisterFunctionTool).toHaveBeenCalledWith('StartTacticalCombat');

            settings.combatStyle = 'traditional';
            expect(buildTraditionalCombatRuntimeOverride(settings)).toBe('');
            syncTraditionalCombatToolRegistration();
            expect(registerFunctionTool).not.toHaveBeenCalled();
            expect(unregisterFunctionTool).toHaveBeenCalledWith('StartTraditionalCombat');

            // Once Aria recovers above 0 HP, tools and overrides re-enable cleanly.
            settings.currentMemo = `[CHARACTER]
Aria: 12/20 HP
Status: Healthy
[/CHARACTER]

[COMBAT]
COMBAT STATE: HOSTILE
COMBAT ROUND 1
ENEMIES:
Bandit Captain: 14/24 HP
Status: Healthy
[/COMBAT]`;
            settings.combatStyle = 'tactical';
            expect(buildTacticalCombatRuntimeOverride(settings)).toContain('TACTICAL_COMBAT_OVERRIDE');
            syncTacticalCombatToolRegistration();
            expect(registerFunctionTool).toHaveBeenCalledWith(expect.objectContaining({ name: 'StartTacticalCombat' }));

            settings.combatStyle = 'traditional';
            expect(buildTraditionalCombatRuntimeOverride(settings)).toContain('TRADITIONAL_COMBAT_OVERRIDE');
            syncTraditionalCombatToolRegistration();
            expect(registerFunctionTool).toHaveBeenCalledWith(expect.objectContaining({ name: 'StartTraditionalCombat' }));
        });
    });

    describe('legacy saved outcome prompt migration', () => {
        it('migrates untouched saved default outcome prompts while keeping custom prompts intact', () => {
            const legacyTactical = `[TACTICAL COMBAT RESULT — AUTHORITATIVE]\nOutcome: {{outcome}}\nContinue the main narrative from this aftermath. The fight is over unless remaining enemies are listed above. This turn is post-combat aftermath, not a new encounter. Do not restart it, resurrect defeated combatants, or contradict the survivors, enemies, and casualties listed. Describe the immediate consequences, reactions, and what the party sees next. The State Tracker must output [COMBAT]END_COMBAT[/COMBAT] (or omit [COMBAT]) and must never re-open [COMBAT] for defeated, fled, surrendered, or withdrawn enemies mentioned in the prose.`;
            const legacyTraditional = `[TRADITIONAL COMBAT RESULT — AUTHORITATIVE]\nOutcome: {{outcome}}\nContinue the main narrative from this aftermath. The fight is over unless remaining enemies are listed above. This turn is post-combat aftermath, not a new encounter. Do not restart it, resurrect defeated combatants, or contradict the survivors, enemies, and casualties listed. Describe the immediate consequences, reactions, and what the party sees next. The State Tracker must output [COMBAT]END_COMBAT[/COMBAT] (or omit [COMBAT]) and must never re-open [COMBAT] for defeated, fled, surrendered, or withdrawn enemies mentioned in the prose.`;
            testExtensionSettings[MODULE_NAME] = {
                settingsVersion: FACTORY_SETTINGS_VERSION,
                tacticalCombatOutcomePrompt: legacyTactical,
                traditionalCombatOutcomePrompt: legacyTraditional,
            };

            const settings = getSettings();
            expect(settings.tacticalCombatOutcomePrompt).toContain('Combat is OVER — even if enemies remain standing');
            expect(settings.tacticalCombatOutcomePrompt).not.toContain('unless remaining enemies are listed above');
            expect(settings.traditionalCombatOutcomePrompt).toContain('Combat is OVER — even if enemies remain standing');
            expect(settings.traditionalCombatOutcomePrompt).not.toContain('unless remaining enemies are listed above');
            expect(settings.combatOutcomePromptDefeatFixApplied).toBe(true);

            // Custom user-authored prompts without the legacy tail remain untouched.
            delete testExtensionSettings[MODULE_NAME];
            testExtensionSettings[MODULE_NAME] = {
                settingsVersion: FACTORY_SETTINGS_VERSION,
                tacticalCombatOutcomePrompt: 'My custom tactical aftermath prompt',
                traditionalCombatOutcomePrompt: 'My custom traditional aftermath prompt',
            };
            const customSettings = getSettings();
            expect(customSettings.tacticalCombatOutcomePrompt).toBe('My custom tactical aftermath prompt');
            expect(customSettings.traditionalCombatOutcomePrompt).toBe('My custom traditional aftermath prompt');
        });
    });
});
