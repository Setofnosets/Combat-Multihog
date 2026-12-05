import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sendStateRequest } = vi.hoisted(() => ({ sendStateRequest: vi.fn() }));
vi.mock('../llm-client.js', () => ({ sendStateRequest }));

import {
    CLASS_MASTERY_TICK_AMOUNTS,
    CLASS_MASTERY_TIERS,
    CLASS_MAX_CUMULATIVE_SAVE_BONUS,
    CLASS_MAX_CUMULATIVE_SKILL_BONUS,
    CLASS_SYSTEM_MAX_SNAPSHOTS,
    CLASS_SYSTEM_VERSION,
    areClassNamesEquivalent,
    clampMastery,
    getMasteryTier,
    sanitizeClassDisplayName,
} from '../src/features/class-system/class-system-constants.js';
import { parseClassSystemAnnotations } from '../src/features/class-system/class-system-annotations.js';
import {
    createEmptyClassSystemState,
    getClassSystemState,
    normalizeClassSystemState,
    removeClassSystemState,
    rollbackClassSystemToMessage,
    saveClassSystemSnapshot,
    setClassSystemState,
} from '../src/features/class-system/class-system-store.js';
import {
    DEFAULT_AMBITION_COMPILER_PROMPT,
    DEFAULT_CLASS_COMPILER_PROMPT,
    DEFAULT_CLASS_DISCOVERY_PROMPT,
    DEFAULT_CLASS_SYSTEM_GM_PROMPT,
    buildClassSystemGmSection,
} from '../src/features/class-system/class-system-prompts.js';
import {
    advanceAmbitionStep,
    applyClassSystemAnnotations,
    applyCombatMasteryTick,
    applyLevelUpMasteryTick,
    applyMasteryDelta,
    clearClassAmbition,
    completeCapstoneTrial,
    computeActiveClassLoadout,
    evaluateAmbitionStatus,
    evaluateClassTransitionEligibility,
    setClassAmbition,
    syncClassLoadoutToRegistry,
    transitionClass,
    unlockReclaimClass,
} from '../src/features/class-system/class-system-engine.js';
import {
    buildFallbackAmbitionSteps,
    buildFallbackClassCard,
    buildFallbackClassDiscoveries,
    compileAmbitionChecklistWithAgent,
    compileClassCardWithAgent,
    compilePartyCompanionClasses,
    discoverClassOptionsWithAgent,
} from '../src/features/class-system/class-system-compiler.js';
import {
    buildClassSystemMemoBlock,
    replaceClassSystemBlock,
    stripClassSystemBlock,
    syncClassSkillsIntoMemo,
} from '../src/features/class-system/class-system-memo.js';
import {
    extractClassLorebookHints,
    formatLorebookEntriesForCompiler,
    getAvailableLorebookNames,
    loadClassCodexLorebooks,
    loadClassLorebookSummaryForGm,
    summarizeClassLorebookSelection,
} from '../src/features/class-system/class-system-lorebooks.js';
import { buildClassCodexMarkup } from '../src/features/class-system/class-system-ui.js';
import {
    createEmptySkillRegistry,
    findSkillClass,
    findSkillRegistryEntry,
    upsertSkillClass,
} from '../src/features/skill-registry/skill-registry.js';

function makeSettings(overrides = {}) {
    return {
        skillRegistry: createEmptySkillRegistry(),
        classSystemEnabled: true,
        classSystemRequireCapstone: false,
        classSystemAllowLewdClasses: false,
        lewdCombatEnabled: false,
        classSystemByChat: {},
        ...overrides,
    };
}

function makeClassCard(name, {
    kind = 'base',
    parents = [],
    lewdCompatible = false,
    noviceSkill = `${name} Stance`,
    apprenticeSkill = `${name} Strike`,
    apprenticeBonus = { type: 'skill', target: 'Athletics', value: 1 },
    adeptSkill = `${name} Guard`,
    expertSkill = `${name} Finisher`,
    expertBonus = { type: 'save', target: 'fort', value: 1 },
    capstoneSkill = `${name} Apex`,
    capstoneTrial = `Complete the ${name} trial.`,
    promotionSeeds = [],
} = {}) {
    return {
        name,
        brief: `${name} archetype.`,
        kind,
        parents,
        lewdCompatible,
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
                skill: { name: noviceSkill, brief: `Passive: ${name} stance.`, passive: true, intent: 'passive' },
            },
            apprentice: {
                skill: { name: apprenticeSkill, brief: `Strike with ${name} form.`, kind: 'attack', damage: '1d8+1', range: 1, maxUses: 2 },
                bonus: apprenticeBonus,
            },
            adept: {
                skill: { name: adeptSkill, brief: `Guard stance for ${name}.`, kind: 'buff', acBonus: 2, rounds: 2, maxUses: 2 },
            },
            expert: {
                skill: { name: expertSkill, brief: `Heavy blow for ${name}.`, kind: 'attack', damage: '2d6+2', range: 1, maxUses: 1 },
                bonus: expertBonus,
            },
            mastered: {
                skill: { name: capstoneSkill, brief: `Passive: permanent ${name} mastery perk.`, passive: true, intent: 'passive' },
                capstoneTrial,
            },
        },
        promotionSeeds,
    };
}

describe('class-system constants & mastery tiers', () => {
    it('maps numeric mastery across all 5 tiers accurately', () => {
        expect(CLASS_SYSTEM_VERSION).toBe(1);
        expect(CLASS_MASTERY_TIERS).toHaveLength(5);
        expect(getMasteryTier(0).id).toBe('novice');
        expect(getMasteryTier(24).id).toBe('novice');
        expect(getMasteryTier(25).id).toBe('apprentice');
        expect(getMasteryTier(49).id).toBe('apprentice');
        expect(getMasteryTier(50).id).toBe('adept');
        expect(getMasteryTier(74).id).toBe('adept');
        expect(getMasteryTier(75).id).toBe('expert');
        expect(getMasteryTier(99).id).toBe('expert');
        expect(getMasteryTier(100).id).toBe('mastered');
    });

    it('auto-masters at 100 by default, or clamps at 99 with capstonePending when requireCapstone is enabled', () => {
        const auto = clampMastery(108, { requireCapstone: false, capstoneCompleted: false });
        expect(auto).toMatchObject({ mastery: 100, capstonePending: false, mastered: true });
        expect(auto.tier.id).toBe('mastered');

        const gated = clampMastery(105, { requireCapstone: true, capstoneCompleted: false });
        expect(gated).toMatchObject({ mastery: 99, capstonePending: true, mastered: false });
        expect(gated.tier.id).toBe('expert');

        const completed = clampMastery(100, { requireCapstone: true, capstoneCompleted: true });
        expect(completed).toMatchObject({ mastery: 100, capstonePending: false, mastered: true });
        expect(completed.tier.id).toBe('mastered');
    });
});

describe('class-system inline annotation parser', () => {
    it('extracts all 12 annotation types in exact order of appearance across punctuation variants', () => {
        const prose = [
            'Aria drilled until dusk. *(Class mastery progress: Warrior +moderate — Held the bridge drills)*',
            '(Class mastery progress: Battle-Maid +14 - Graceful footwork under fire)',
            '*(Class option revealed: Knight — Promotion Path. Condition: Master Warrior and swear fealty to the Crown)*',
            '*(Potential hybrid discovered: Warrior Maid — combines Warrior and Maid. Condition: Endure service without losing steel)*',
            '*(Ambition set: Knight)*',
            '*(Ambition progress: Knight. Milestone: Won the squire tourney)*',
            '*(Class option updated: Knight. New condition: Save the Duke at Blackford)*',
            '*(Class option lost: Paladin. Reason: Refused the temple inquisitor)*',
            '*(Class mastery: Warrior. Mastery achieved)*',
            '*(Class change: Warrior -> Knight. Reason: Knighted on the battlefield)*',
            '*(Forced class change: Knight => Maid. Cause: Cursed collar bound her to the manor)*',
            '*(Hybrid class formed: Warrior Maid — combines Warrior and Maid. Reason: Forged a new path of steel and poise)*',
            '*(Ambition cleared: Knight)*',
        ].join('\n');

        const events = parseClassSystemAnnotations(prose);
        expect(events.map(e => e.type)).toEqual([
            'mastery_progress',
            'mastery_progress',
            'option_revealed',
            'potential_hybrid',
            'ambition_set',
            'ambition_progress',
            'option_updated',
            'option_lost',
            'mastery_achieved',
            'class_change',
            'forced_class_change',
            'hybrid_formed',
            'ambition_cleared',
        ]);

        expect(events[0]).toMatchObject({
            className: 'Warrior',
            amount: CLASS_MASTERY_TICK_AMOUNTS.moderate,
            amountLabel: 'moderate',
            reason: 'Held the bridge drills',
        });
        expect(events[1]).toMatchObject({
            className: 'Battle-Maid',
            amount: 14,
            reason: 'Graceful footwork under fire',
        });
        expect(events[2]).toMatchObject({
            className: 'Knight',
            category: 'promotion',
            condition: 'Master Warrior and swear fealty to the Crown',
        });
        expect(events[3]).toMatchObject({
            className: 'Warrior Maid',
            parents: ['Warrior', 'Maid'],
            condition: 'Endure service without losing steel',
        });
        expect(events[4]).toMatchObject({ className: 'Knight' });
        expect(events[5]).toMatchObject({ className: 'Knight', milestone: 'Won the squire tourney' });
        expect(events[6]).toMatchObject({ className: 'Knight', condition: 'Save the Duke at Blackford' });
        expect(events[7]).toMatchObject({ className: 'Paladin', reason: 'Refused the temple inquisitor' });
        expect(events[8]).toMatchObject({ className: 'Warrior' });
        expect(events[9]).toMatchObject({ oldClass: 'Warrior', newClass: 'Knight', reason: 'Knighted on the battlefield' });
        expect(events[10]).toMatchObject({ oldClass: 'Knight', newClass: 'Maid', cause: 'Cursed collar bound her to the manor' });
        expect(events[11]).toMatchObject({
            className: 'Warrior Maid',
            parents: ['Warrior', 'Maid'],
            reason: 'Forged a new path of steel and poise',
        });
        expect(events[12]).toMatchObject({ className: 'Knight' });
    });
});

describe('class-system store & swipe/edit rollback', () => {
    it('persists per-chat state and rolls back cleanly to earlier message snapshots', () => {
        const settings = makeSettings();
        const state = createEmptyClassSystemState('chat-1', 'Warrior');
        setClassSystemState(settings, 'chat-1', state);
        expect(getClassSystemState(settings, 'chat-1')?.activeClassName).toBe('Warrior');

        // Message 1 snapshot at mastery 0
        saveClassSystemSnapshot(state, 1);

        // Message 2: gain mastery and set ambition
        applyMasteryDelta(state, 35, 'Training');
        setClassAmbition(state, 'Knight');
        saveClassSystemSnapshot(state, 2);

        // Message 3: forced class change that user later swipes away
        transitionClass(state, { type: 'forced', toClassName: 'Maid', cause: 'Cursed dress', suppressPriorTraits: true });
        saveClassSystemSnapshot(state, 3);
        expect(state.activeClassName).toBe('Maid');
        expect(state.forcedArc?.className).toBe('Maid');

        // Swipe/edit rollback back to message 2
        const rolled = rollbackClassSystemToMessage(state, 2);
        expect(rolled.ok).toBe(true);
        expect(rolled.restoredMessageIndex).toBe(2);
        expect(state.activeClassName).toBe('Warrior');
        expect(state.mastery).toBe(35);
        expect(state.ambition?.targetName).toBe('Knight');
        expect(state.forcedArc).toBeNull();
        expect(state.snapshots.map(s => s.messageIndex)).toEqual([1, 2]);

        // Cap snapshots at CLASS_SYSTEM_MAX_SNAPSHOTS (20)
        for (let idx = 3; idx <= 30; idx += 1) {
            saveClassSystemSnapshot(state, idx);
        }
        expect(state.snapshots).toHaveLength(CLASS_SYSTEM_MAX_SNAPSHOTS);
        expect(state.snapshots[0].messageIndex).toBe(11);
        expect(state.snapshots[state.snapshots.length - 1].messageIndex).toBe(30);

        expect(removeClassSystemState(settings, 'chat-1')).toBe(true);
        expect(getClassSystemState(settings, 'chat-1')).toBeNull();
        expect(normalizeClassSystemState(null, 'chat-2').chatId).toBe('chat-2');
    });
});

describe('dual-track mastery progression & optional capstone gate', () => {
    it('awards combat ticks by enemy tier plus capped class-skill uses and level-up ticks', () => {
        const settings = makeSettings();
        upsertSkillClass(settings, makeClassCard('Warrior'));
        const state = createEmptyClassSystemState('chat-combat', 'Warrior');

        // Victory vs Elite (+12) + 5 class-skill uses (5*3=15 -> capped at +9) = +21
        const eliteFight = applyCombatMasteryTick(
            state,
            { outcome: 'victory', highestEnemyTier: 'elite', classSkillUses: 5 },
            { registry: settings.skillRegistry },
        );
        expect(eliteFight.combatTick).toBe(12);
        expect(eliteFight.skillUseTick).toBe(9);
        expect(eliteFight.totalDelta).toBe(21);
        expect(state.mastery).toBe(21);
        expect(state.tier).toBe('novice');

        // Level-up tick (+15) -> 36 (Apprentice!) unlocks Apprentice skill & bonus
        const lvl = applyLevelUpMasteryTick(state, 2, { registry: settings.skillRegistry });
        expect(state.mastery).toBe(36);
        expect(state.tier).toBe('apprentice');
        expect(lvl.newlyUnlockedTiers).toEqual(['apprentice']);
        expect(lvl.newlyUnlockedSkills.map(s => s.name)).toContain('Warrior Strike');
        expect(lvl.newlyUnlockedBonuses[0]).toEqual({ type: 'skill', target: 'Athletics', value: 1 });

        // Defeat vs Boss (+9 half credit) + 1 skill use (+3) = +12 -> 48
        const defeatBoss = applyCombatMasteryTick(
            state,
            { outcome: 'defeat', enemies: [{ name: 'Ogre Lord', tier: 'boss' }], classSkillUses: 1 },
            { registry: settings.skillRegistry },
        );
        expect(defeatBoss.combatTick).toBe(9);
        expect(defeatBoss.skillUseTick).toBe(3);
        expect(state.mastery).toBe(48);
    });

    it('holds mastery at 99/100 when requireCapstone is true until the Capstone Trial completes', () => {
        const settings = makeSettings({ classSystemRequireCapstone: true });
        upsertSkillClass(settings, makeClassCard('Warrior'));
        const state = createEmptyClassSystemState('chat-cap', 'Warrior');

        applyMasteryDelta(state, 90, 'Campaign battles', { requireCapstone: true, registry: settings.skillRegistry });
        expect(state.mastery).toBe(90);
        expect(state.capstonePending).toBe(false);

        // Normal +25 tick hits the Capstone Gate at 99/100 instead of auto-mastering
        const gated = applyMasteryDelta(state, 'major', 'Intensive training', {
            requireCapstone: true,
            registry: settings.skillRegistry,
        });
        expect(gated.mastery).toBe(99);
        expect(gated.capstonePending).toBe(true);
        expect(gated.newlyMastered).toBe(false);
        expect(state.tier).toBe('expert');

        // Capstone skill must NOT be unlocked yet while held at 99
        const beforeLoadout = computeActiveClassLoadout(state, settings.skillRegistry);
        expect(beforeLoadout.allSkills.map(s => s.name)).not.toContain('Warrior Apex');

        // Completing Capstone Trial via annotation or helper unlocks 100/100 Mastery!
        const res = applyClassSystemAnnotations(
            state,
            'Aria bested the arena champion! *(Class mastery: Warrior. Mastery achieved)*',
            settings.skillRegistry,
            { requireCapstone: true, messageKey: 'msg-capstone-1' },
        );
        expect(res.applied).toHaveLength(1);
        expect(state.mastery).toBe(100);
        expect(state.tier).toBe('mastered');
        expect(state.capstonePending).toBe(false);
        expect(state.history.warrior.mastered).toBe(true);

        const afterLoadout = computeActiveClassLoadout(state, settings.skillRegistry);
        expect(afterLoadout.capstoneSkills.map(s => s.name)).toContain('Warrior Apex');

        // Duplicate messageKey is ignored (idempotency)
        const dup = applyClassSystemAnnotations(
            state,
            '*(Class mastery progress: Warrior +10 — repeated)*',
            settings.skillRegistry,
            { messageKey: 'msg-capstone-1' },
        );
        expect(dup.skippedDuplicate).toBe(true);
        expect(dup.applied).toHaveLength(0);
    });
});

describe('ambition X/N checklist auto-evaluation, ready & blocked states', () => {
    it('evaluates mechanical rules automatically, transitions active -> ready, and flags blocked when lost', () => {
        const settings = makeSettings();
        const state = createEmptyClassSystemState('chat-amb', 'Warrior');
        applyClassSystemAnnotations(
            state,
            '*(Class option revealed: Knight — Promotion Path. Condition: Earn a noble sponsor)*',
            settings.skillRegistry,
        );

        setClassAmbition(state, 'Knight', {
            steps: [
                { id: 'master-warrior', label: 'Master Warrior (100/100)', type: 'mechanical', rule: { kind: 'mastery', classId: 'warrior', min: 100 } },
                { id: 'level-3', label: 'Reach Level 3+', type: 'mechanical', rule: { kind: 'level', min: 3 } },
                { id: 'sponsor', label: 'Earn a noble sponsor', type: 'narrative', rule: null },
            ],
            level: 2,
        });
        expect(state.ambition.status).toBe('active');
        expect(state.ambition.steps.filter(s => s.done)).toHaveLength(0);

        // Level up to 3 checks off level-3 automatically!
        applyLevelUpMasteryTick(state, 3);
        expect(state.ambition.steps.find(s => s.id === 'level-3').done).toBe(true);
        expect(state.ambition.status).toBe('active');

        // Reach 100 mastery checks off master-warrior automatically!
        applyMasteryDelta(state, 100, 'Mastered');
        expect(state.ambition.steps.find(s => s.id === 'master-warrior').done).toBe(true);
        expect(state.ambition.status).toBe('active');

        // Narrative milestone completes the 3rd step -> Ready!
        const adv = advanceAmbitionStep(state, 'Won Duke Valen as her noble sponsor');
        expect(adv.ok).toBe(true);
        expect(state.ambition.status).toBe('ready');
        expect(state.roster.promotions[0].status).toBe('ready');

        // Losing the Knight option flips Ambition to Blocked!
        applyClassSystemAnnotations(
            state,
            '*(Class option lost: Knight. Reason: Accused of treason by the court)*',
            settings.skillRegistry,
        );
        expect(state.ambition.status).toBe('blocked');
        expect(state.ambition.blockedReason).toContain('treason');

        // Updating the condition restores the option and unblocks back to Ready!
        applyClassSystemAnnotations(
            state,
            '*(Class option updated: Knight. New condition: Clear your name before the border barons)*',
            settings.skillRegistry,
        );
        expect(state.ambition.status).toBe('ready');

        // Clearing Ambition works cleanly
        const cleared = clearClassAmbition(state);
        expect(cleared.cleared).toBe(true);
        expect(state.ambition).toBeNull();
        expect(evaluateAmbitionStatus(state)).toBeNull();
    });
});

describe('class transitions, living roster, permanent retention & bounded accuracy caps', () => {
    it('preserves saved mastery on swap, shelves unmastered skills, handles forced suppression & hybrid restoration, and caps permanent bonuses', () => {
        const settings = makeSettings();
        // Register 4 distinct classes with overlapping Fort save (+1 each) and Athletics skill (+1 each) bonuses
        upsertSkillClass(settings, makeClassCard('Warrior', {
            apprenticeBonus: { type: 'skill', target: 'Athletics', value: 1 },
            expertBonus: { type: 'save', target: 'fort', value: 1 },
            promotionSeeds: [
                { name: 'Knight', condition: 'Swear a knightly oath.' },
                { name: 'Berserker', condition: 'Unleash unchecked fury.' },
            ],
        }));
        upsertSkillClass(settings, makeClassCard('Barbarian', {
            apprenticeBonus: { type: 'skill', target: 'Athletics', value: 1 },
            expertBonus: { type: 'save', target: 'fort', value: 1 },
        }));
        upsertSkillClass(settings, makeClassCard('Paladin', {
            apprenticeBonus: { type: 'skill', target: 'Athletics', value: 1 },
            expertBonus: { type: 'save', target: 'fort', value: 1 },
        }));
        upsertSkillClass(settings, makeClassCard('Knight', {
            kind: 'promotion',
            parents: ['Warrior'],
            apprenticeBonus: { type: 'skill', target: 'Athletics', value: 1 },
            expertBonus: { type: 'save', target: 'fort', value: 1 },
            promotionSeeds: [{ name: 'Lord Commander', condition: 'Lead an army.' }],
        }));
        upsertSkillClass(settings, makeClassCard('Maid', {
            kind: 'forced',
            lewdCompatible: true,
            apprenticeBonus: { type: 'skill', target: 'Grace', value: 1 },
            expertBonus: { type: 'save', target: 'will', value: 1 },
        }));
        upsertSkillClass(settings, makeClassCard('Warrior Maid', {
            kind: 'hybrid',
            parents: ['Warrior', 'Maid'],
            lewdCompatible: true,
            apprenticeBonus: { type: 'skill', target: 'Athletics', value: 1 },
            expertBonus: { type: 'save', target: 'ref', value: 1 },
        }));

        const state = createEmptyClassSystemState('chat-trans', 'Warrior');

        // Master Warrior (100), then Barbarian (100), then Paladin (100)
        completeCapstoneTrial(state, 'Mastered Warrior', { registry: settings.skillRegistry });
        transitionClass(state, { type: 'change', toClassName: 'Barbarian' }, settings.skillRegistry);
        completeCapstoneTrial(state, 'Mastered Barbarian', { registry: settings.skillRegistry });
        transitionClass(state, { type: 'change', toClassName: 'Paladin' }, settings.skillRegistry);
        completeCapstoneTrial(state, 'Mastered Paladin', { registry: settings.skillRegistry });

        // Switch to Knight at mastery 40 (Apprentice -> grants +1 Athletics, NOT yet Expert)
        transitionClass(state, { type: 'promotion', toClassName: 'Knight' }, settings.skillRegistry);
        applyMasteryDelta(state, 40, 'Knight drills', { registry: settings.skillRegistry });

        // Knight seeded its own promotion (Lord Commander) and dropped stale Warrior promotions
        expect(state.roster.promotions.map(p => p.name)).toContain('Lord Commander');
        expect(state.roster.promotions.map(p => p.name)).not.toContain('Berserker');

        // Compute loadout: 3 mastered capstones active (NO slot cap!), unmastered skills from prior classes shelved,
        // and cumulative bonuses strictly bounded: Fort save raw = 3 -> capped at +2; Athletics raw = 4 -> capped at +3!
        const loadout = computeActiveClassLoadout(state, settings.skillRegistry);
        expect(loadout.capstoneSkills.map(s => s.name)).toEqual(
            expect.arrayContaining(['Warrior Apex', 'Barbarian Apex', 'Paladin Apex']),
        );
        expect(loadout.allSkills.map(s => s.name)).toContain('Knight Stance');
        expect(loadout.allSkills.map(s => s.name)).toContain('Knight Strike');
        expect(loadout.allSkills.map(s => s.name)).not.toContain('Warrior Strike');
        expect(loadout.shelvedSkills).toContain('Warrior Strike');

        expect(loadout.rawBonuses.saves.fort).toBe(3);
        expect(loadout.bonuses.saves.fort).toBe(CLASS_MAX_CUMULATIVE_SAVE_BONUS); // +2
        expect(loadout.rawBonuses.skills.Athletics).toBe(4);
        expect(loadout.bonuses.skills.Athletics).toBe(CLASS_MAX_CUMULATIVE_SKILL_BONUS); // +3

        // Sync to registry registers active & capstone skills and detaches character ownership from shelved skills
        syncClassLoadoutToRegistry(settings, state, 'Aria');
        const knightStrike = findSkillRegistryEntry(settings, 'Knight Strike');
        const warriorApex = findSkillRegistryEntry(settings, 'Warrior Apex');
        expect(knightStrike.owners).toEqual(expect.arrayContaining([
            { type: 'character', name: 'Aria' },
            { type: 'class', name: 'Knight' },
        ]));
        expect(warriorApex.owners).toEqual(expect.arrayContaining([
            { type: 'character', name: 'Aria' },
            { type: 'class', name: 'Warrior' },
        ]));

        // Forced class change with suppressPriorTraits: true suppresses prior capstones and bonuses!
        transitionClass(state, {
            type: 'forced',
            toClassName: 'Maid',
            cause: 'Cursed collar seals prior martial habits',
            suppressPriorTraits: true,
        }, settings.skillRegistry);

        expect(state.history.knight.mastery).toBe(40);
        expect(state.history.warrior.suppressed).toBe(true);
        const forcedLoadout = computeActiveClassLoadout(state, settings.skillRegistry);
        expect(forcedLoadout.capstoneSkills).toHaveLength(0);
        expect(forcedLoadout.bonuses.saves.fort).toBe(0);
        expect(forcedLoadout.suppressedClasses.map(c => c.name)).toContain('Warrior');
        expect(forcedLoadout.shelvedSkills).toContain('Knight Strike');

        // Re-syncing detaches Aria from shelved Knight Strike while keeping class ownership
        syncClassLoadoutToRegistry(settings, state, 'Aria');
        expect(findSkillRegistryEntry(settings, 'Knight Strike').owners.some(o => o.type === 'character' && o.name === 'Aria')).toBe(false);
        expect(findSkillRegistryEntry(settings, 'Knight Strike').owners.some(o => o.type === 'class' && o.name === 'Knight')).toBe(true);

        // Forming a Hybrid class (Warrior Maid) cures the forced arc and restores ALL permanent capstones!
        transitionClass(state, {
            type: 'hybrid',
            toClassName: 'Warrior Maid',
            parents: ['Warrior', 'Maid'],
            reason: 'Reclaimed martial spirit within service',
        }, settings.skillRegistry);

        expect(state.forcedArc).toBeNull();
        expect(state.history.warrior.suppressed).toBe(false);
        const hybridLoadout = computeActiveClassLoadout(state, settings.skillRegistry);
        expect(hybridLoadout.capstoneSkills.map(s => s.name)).toContain('Warrior Apex');

        // Switching back to Knight restores its exact saved mastery (40)!
        const backToKnight = transitionClass(state, { type: 'change', toClassName: 'Knight' }, settings.skillRegistry);
        expect(backToKnight.restoredMastery).toBe(40);
        expect(state.mastery).toBe(40);
        expect(state.tier).toBe('apprentice');
    });
});

describe('class compiler, independent lewd toggle & companion class cards', () => {
    beforeEach(() => {
        sendStateRequest.mockReset();
    });

    it('compiles once, validates/retries malformed output, clamps tier bonuses to +1, and caches in registry.classes', async () => {
        const settings = makeSettings();
        // Attempt 1 returns invalid JSON missing unlocks; Attempt 2 returns valid Class Card with oversized +4 bonus
        sendStateRequest
            .mockResolvedValueOnce('{"name":"Spellblade","brief":"Missing fields"}')
            .mockResolvedValueOnce(JSON.stringify({
                name: 'Spellblade',
                brief: 'Weaves swordplay with quick-cast arcane strikes.',
                kind: 'hybrid',
                parents: ['Warrior', 'Wizard'],
                lewdCompatible: true, // Should be stripped to false because classSystemAllowLewdClasses is false!
                tags: ['gish', 'frontline'],
                progression: { combatTier: 'high', hitDie: 'd8', favoredSaves: ['fort', 'will'], preferredRow: 'front', primaryStats: ['STR', 'INT'] },
                unlocks: {
                    novice: { skill: { name: 'Runed Edge', brief: 'Passive: channel sparks along steel.', passive: true } },
                    apprentice: {
                        skill: { name: 'Frost Slash', brief: 'Chilling blade arc.', kind: 'attack', damage: '1d8+2', range: 1, maxUses: 2 },
                        bonus: { type: 'skill', target: 'Arcana', value: 4 }, // Over-budget -> clamped to 1!
                    },
                    adept: { skill: { name: 'Blink Step', brief: 'Utility: short teleport.', utility: true, bonusAction: true, maxUses: 2 } },
                    expert: {
                        skill: { name: 'Aether Cleave', brief: 'Arcane wave.', kind: 'attack', damage: '2d6+2', range: 2, maxUses: 1 },
                        bonus: { type: 'save', target: 'will', value: 3 }, // Over-budget -> clamped to 1!
                    },
                    mastered: {
                        skill: { name: 'Spellsteel Unity', brief: 'Passive: seamless blade and spell cadence.', passive: true },
                        capstoneTrial: 'Defeat an archmage or warlord in single combat.',
                    },
                },
                promotionSeeds: [
                    { name: 'Arcane Sovereign', condition: 'Master Spellblade and forge a bonded blade.', brief: 'Apex spell-warrior.' },
                ],
            }));

        const first = await compileClassCardWithAgent('Spellblade', { setting: 'High Fantasy' }, settings);
        expect(first.ok).toBe(true);
        expect(first.fallback).toBe(false);
        expect(first.fromCache).toBe(false);
        expect(sendStateRequest).toHaveBeenCalledTimes(2);
        expect(first.classCard.compiled).toBe(true);
        expect(first.classCard.lewdCompatible).toBe(false); // Strictly stripped when toggle is off!
        expect(first.classCard.unlocks.apprentice.bonus.value).toBe(1);
        expect(first.classCard.unlocks.expert.bonus.value).toBe(1);
        expect(findSkillClass(settings, 'Spellblade')?.compiled).toBe(true);

        // Second call hits cache with zero LLM requests!
        sendStateRequest.mockReset();
        const second = await compileClassCardWithAgent('Spellblade', { setting: 'High Fantasy' }, settings);
        expect(second.fromCache).toBe(true);
        expect(sendStateRequest).not.toHaveBeenCalled();
    });

    it('falls back deterministically when offline and honors independent classSystemAllowLewdClasses toggle', async () => {
        sendStateRequest.mockRejectedValue(new Error('model offline'));

        // Case A: lewdCombatEnabled is TRUE, but classSystemAllowLewdClasses is FALSE -> NO lewd class content!
        const restrictedSettings = makeSettings({
            lewdCombatEnabled: true,
            classSystemAllowLewdClasses: false,
        });
        const restricted = await compileClassCardWithAgent('Enchantress', {}, restrictedSettings);
        expect(restricted.ok).toBe(true);
        expect(restricted.fallback).toBe(true);
        expect(restricted.classCard.lewdCompatible).toBe(false);
        const restrictedPrompt = buildClassSystemGmSection(restrictedSettings, createEmptyClassSystemState('c1', 'Enchantress'));
        expect(restrictedPrompt).not.toContain('Adult, Seduction & Transformation Class Archetypes');

        // Case B: lewdCombatEnabled is FALSE, and classSystemAllowLewdClasses is TRUE -> Willpower seduction skills enabled!
        const lewdClassSettings = makeSettings({
            lewdCombatEnabled: false,
            classSystemAllowLewdClasses: true,
        });
        const seductress = await compileClassCardWithAgent('Seductress', {}, lewdClassSettings);
        expect(seductress.ok).toBe(true);
        expect(seductress.fallback).toBe(true);
        expect(seductress.classCard.lewdCompatible).toBe(true);
        expect(seductress.classCard.unlocks.apprentice.skill.mechanics.resource).toBe('willpower');
        expect(seductress.classCard.unlocks.apprentice.skill.mechanics.willpowerOutcome).toBe('surrender');
        expect(seductress.classCard.unlocks.expert.skill.mechanics.willpowerOutcome).toBe('switch_side');

        const lewdPrompt = buildClassSystemGmSection(lewdClassSettings, createEmptyClassSystemState('c2', 'Seductress'));
        expect(lewdPrompt).toContain('Adult, Seduction & Transformation Class Archetypes');
    });

    it('compiles ambition checklists with fallback and compiles shared companion Class Cards', async () => {
        sendStateRequest.mockResolvedValueOnce(JSON.stringify({
            steps: [
                { id: 'm1', label: 'Master Warrior (100/100)', type: 'mechanical', rule: { kind: 'mastery', classId: 'warrior', min: 100 } },
                { id: 'n1', label: 'Swear an oath at the Citadel', type: 'narrative', rule: null },
            ],
        }));
        const settings = makeSettings();
        const compiledAmb = await compileAmbitionChecklistWithAgent('Knight', { currentClass: 'Warrior' }, settings);
        expect(compiledAmb.ok).toBe(true);
        expect(compiledAmb.fallback).toBe(false);
        expect(compiledAmb.steps).toHaveLength(2);
        expect(compiledAmb.steps[0].rule).toEqual({ kind: 'mastery', classId: 'warrior', min: 100 });

        // Offline fallback ambition steps
        sendStateRequest.mockRejectedValueOnce(new Error('offline'));
        const fallbackAmb = await compileAmbitionChecklistWithAgent(
            { name: 'Warrior Maid', kind: 'hybrid', parents: ['Warrior', 'Maid'] },
            { currentClass: 'Maid' },
            settings,
        );
        expect(fallbackAmb.ok).toBe(true);
        expect(fallbackAmb.fallback).toBe(true);
        expect(fallbackAmb.steps.length).toBeGreaterThanOrEqual(2);
        expect(buildFallbackAmbitionSteps('Knight', 'Warrior', { kind: 'promotion' })).toHaveLength(2);
        expect(buildFallbackClassCard('Ranger').progression.preferredRow).toBe('back');

        // Companion shared Class Card compilation
        sendStateRequest.mockRejectedValue(new Error('offline'));
        const companionResult = await compilePartyCompanionClasses(
            [
                { name: 'Lyra', classLabel: 'Cleric' },
                { name: 'Bram', classLabel: 'Cleric' },
                { name: 'Kael', classLabel: 'Rogue' },
            ],
            { setting: 'Frontier' },
            settings,
        );
        expect(companionResult.compiled.map(c => c.name)).toEqual(['Cleric', 'Rogue']);
        expect(findSkillClass(settings, 'Cleric')?.owners.map(o => o.name)).toEqual(expect.arrayContaining(['Lyra', 'Bram']));
        expect(findSkillClass(settings, 'Rogue')?.compiled).toBe(true);
    });
});

describe('GM prompt builder, [CLASS_SYSTEM] memo block & [ABILITIES] sync', () => {
    it('returns empty GM section when disabled, includes OOC/privacy rules and ambition hooks when enabled', () => {
        expect(buildClassSystemGmSection({ classSystemEnabled: false })).toBe('');
        expect(DEFAULT_CLASS_SYSTEM_GM_PROMPT).toContain('CLASSES');
        expect(DEFAULT_CLASS_SYSTEM_GM_PROMPT).toContain('Training Time-Skips');
        expect(DEFAULT_CLASS_COMPILER_PROMPT).toContain('promotionSeeds');
        expect(DEFAULT_AMBITION_COMPILER_PROMPT).toContain('mechanical');

        const state = createEmptyClassSystemState('chat-gm', 'Warrior');
        setClassAmbition(state, 'Knight', {
            steps: [
                { id: 'm1', label: 'Master Warrior (100/100)', type: 'mechanical', rule: { kind: 'mastery', classId: 'warrior', min: 100 } },
                { id: 'n1', label: 'Earn a noble sponsor', type: 'narrative', rule: null },
            ],
        });
        const section = buildClassSystemGmSection({ classSystemEnabled: true }, state);
        expect(section).toContain('[CLASS_AMBITION_HOOK]');
        expect(section).toContain('Earn a noble sponsor');
        expect(section).toContain('NPCs NEVER know');
    });

    it('formats [CLASS_SYSTEM] with native markers and syncs/shelves [ABILITIES] without touching non-class abilities', () => {
        const settings = makeSettings();
        upsertSkillClass(settings, makeClassCard('Warrior'));
        upsertSkillClass(settings, makeClassCard('Knight', {
            kind: 'promotion',
            parents: ['Warrior'],
            promotionSeeds: [{ name: 'Paladin', condition: 'Swear a sacred oath' }],
        }));

        const state = createEmptyClassSystemState('chat-memo', 'Warrior');
        completeCapstoneTrial(state, 'Mastered', { registry: settings.skillRegistry });
        transitionClass(state, { type: 'promotion', toClassName: 'Knight' }, settings.skillRegistry);
        applyMasteryDelta(state, 99, 'Long campaign', { requireCapstone: true, registry: settings.skillRegistry });
        applyMasteryDelta(state, 10, 'Hits 99 gate', { requireCapstone: true, registry: settings.skillRegistry });
        applyClassSystemAnnotations(
            state,
            '*(Potential hybrid discovered: Spellknight — combines Knight and Wizard. Condition: Channel arcane steel)*\n*(Class option revealed: Shadow Vanguard — Discoverable. Condition: Train with the night watch)*',
            settings.skillRegistry,
        );
        setClassAmbition(state, 'Paladin', {
            steps: [
                { id: 's1', label: 'Master Knight (100/100)', type: 'mechanical', rule: { kind: 'mastery', classId: 'knight', min: 100 } },
                { id: 's2', label: 'Swear a sacred oath', type: 'narrative', done: true, rule: null },
                { id: 's3', label: 'Protect a sanctuary', type: 'narrative', done: true, rule: null },
            ],
        });

        const block = buildClassSystemMemoBlock(state, settings.skillRegistry);
        expect(block).toContain('[CLASS_SYSTEM]');
        expect(block).toContain('Active Class: ((BADGE)) Knight (Expert)');
        expect(block).toContain('Mastery: ((XPBAR)) 99/100 (Capstone Ready)');
        expect(block).toContain('Ambition: Paladin — Progress: ((PROGRESS)) 2/3 (Active)');
        expect(block).toContain('((OBJ)) ○ Master Knight (100/100)');
        expect(block).toContain('((OBJ)) ✓ Swear a sacred oath');
        expect(block).toContain('Mastered Capstones: ((INFO)) Warrior: Warrior Apex');
        expect(block).toContain('Promotion Paths: Paladin');
        expect(block).toContain('Hybrid Classes: Spellknight (Knight + Wizard: Channel arcane steel)');
        expect(block).toContain('Discoverable Classes: Shadow Vanguard (Train with the night watch)');
        expect(block).toContain('Past Classes: Warrior (100/100, Mastered)');
        expect(block).toContain('[/CLASS_SYSTEM]');

        const baseMemo = `[CHARACTER]
Aria (Knight): 32/32 HP
[/CHARACTER]

[ABILITIES]
Darkvision (Passive: see in dim light up to 60 ft)
Elven Keen Senses (Passive: advantage on hearing checks)
Warrior Strike (Strike with Warrior form., 1/2 per rest)
[/ABILITIES]`;

        const withClassBlock = replaceClassSystemBlock(baseMemo, block);
        expect(withClassBlock).toContain('[CLASS_SYSTEM]');
        const updatedBlock = replaceClassSystemBlock(withClassBlock, '[CLASS_SYSTEM]\nUpdated\n[/CLASS_SYSTEM]');
        expect(updatedBlock.match(/\[CLASS_SYSTEM\]/g)).toHaveLength(1);
        expect(stripClassSystemBlock(updatedBlock)).not.toContain('[CLASS_SYSTEM]');

        // Sync skills into [ABILITIES]: shelves unmastered Warrior Strike, keeps Darkvision & Elven Keen Senses,
        // adds Knight unlocked skills + permanent Warrior Apex capstone!
        const loadout = computeActiveClassLoadout(state, settings.skillRegistry);
        const syncedMemo = syncClassSkillsIntoMemo(baseMemo, loadout);
        expect(syncedMemo).toContain('Darkvision (Passive: see in dim light up to 60 ft)');
        expect(syncedMemo).toContain('Elven Keen Senses (Passive: advantage on hearing checks)');
        expect(syncedMemo).not.toContain('Warrior Strike');
        expect(syncedMemo).toContain('Knight Stance (Passive:');
        expect(syncedMemo).toContain('Knight Strike (Strike with Knight form., 2/2 per rest)');
        expect(syncedMemo).toContain('Warrior Apex (Passive: permanent Warrior mastery perk. [Capstone])');

        // Re-syncing when an active class skill already has spent uses preserves the existing usage counter without duplicating.
        const spentMemo = syncedMemo.replace('2/2 per rest', '1/2 per rest');
        const resynced = syncClassSkillsIntoMemo(spentMemo, loadout);
        expect(resynced).toContain('Knight Strike (Strike with Knight form., 1/2 per rest)');
        expect(resynced.match(/Knight Strike/g)).toHaveLength(1);
    });

    it('handles nested parentheses in annotations, prerequisite-switch ambition blocking/unblocking, and obsolete hybrid pruning', () => {
        const parsed = parseClassSystemAnnotations([
            '*(Class option revealed: Spellblade — Hybrid. Condition: Master Warrior (or Knight) and attune to arcane steel)*',
            '*(Class mastery progress: Warrior +minor)*',
            '*(Ambition cleared)*',
        ].join('\n'));
        expect(parsed).toHaveLength(3);
        expect(parsed[0]).toMatchObject({
            type: 'option_revealed',
            className: 'Spellblade',
            category: 'hybrid',
            condition: 'Master Warrior (or Knight) and attune to arcane steel',
        });
        expect(parsed[1]).toMatchObject({ type: 'mastery_progress', className: 'Warrior', amount: 5, reason: '' });
        expect(parsed[2]).toMatchObject({ type: 'ambition_cleared', className: '' });

        const settings = makeSettings();
        upsertSkillClass(settings, makeClassCard('Warrior', {
            promotionSeeds: [{ name: 'Knight', condition: 'Swear an oath.' }],
        }));
        upsertSkillClass(settings, makeClassCard('Rogue'));

        const state = createEmptyClassSystemState('chat-edge', 'Warrior');
        applyClassSystemAnnotations(
            state,
            [
                '*(Class option revealed: Knight — Promotion Path. Condition: Swear an oath)*',
                '*(Potential hybrid discovered: Shadowblade — combines Warrior and Rogue. Condition: Blend steel and stealth)*',
                '*(Potential hybrid discovered: Arcane Monk — combines Wizard and Monk. Condition: Meditate on leylines)*',
                '*(Ambition set: Knight)*',
            ].join('\n'),
            settings.skillRegistry,
        );
        expect(state.ambition.status).toBe('active');

        // Switching Warrior -> Rogue drops Warrior's Knight promotion (blocking the Ambition),
        // keeps Shadowblade (since Rogue is a parent!), and prunes obsolete Arcane Monk!
        transitionClass(state, { type: 'change', toClassName: 'Rogue' }, settings.skillRegistry);
        expect(state.ambition.status).toBe('blocked');
        expect(state.roster.hybrids.map(h => h.name)).toContain('Shadowblade');
        expect(state.roster.hybrids.map(h => h.name)).not.toContain('Arcane Monk');
        expect(buildClassSystemMemoBlock(state, settings.skillRegistry)).toContain('Ambition Note: ((INFO)) Blocked');

        // Switching back Rogue -> Warrior re-seeds Knight and automatically unblocks the Ambition!
        transitionClass(state, { type: 'change', toClassName: 'Warrior' }, settings.skillRegistry);
        expect(state.roster.promotions.map(p => p.name)).toContain('Knight');
        expect(state.ambition.status).toBe('active');
    });
});

describe('Codex transition gating, option_ready unlock, Forced Arc escape hybrids & Sandbox Mode', () => {
    it('parses and applies option_ready / option_unlocked annotations and preserves gmReady across ambition evaluation', () => {
        const parsed = parseClassSystemAnnotations([
            '*(Class option ready: Shadowblade)*',
            '*(Class option ready: Knight. Reason: Swore the royal oath)*',
            '*(Class option unlocked: Spellblade — Arcane pact forged)*',
        ].join('\n'));
        expect(parsed).toHaveLength(3);
        expect(parsed[0]).toMatchObject({ type: 'option_ready', className: 'Shadowblade', reason: '' });
        expect(parsed[1]).toMatchObject({ type: 'option_ready', className: 'Knight', reason: 'Swore the royal oath' });
        expect(parsed[2]).toMatchObject({ type: 'option_ready', className: 'Spellblade', reason: 'Arcane pact forged' });

        const settings = makeSettings();
        const state = createEmptyClassSystemState('chat-ready', 'Warrior');
        applyClassSystemAnnotations(
            state,
            '*(Class option revealed: Knight — Promotion Path. Condition: Swear the royal oath)*',
            settings.skillRegistry,
        );
        setClassAmbition(state, 'Knight', {
            steps: [
                { id: 'master-warrior', label: 'Master Warrior (100/100)', type: 'mechanical', rule: { kind: 'mastery', classId: 'warrior', min: 100 } },
                { id: 'oath', label: 'Swear the royal oath', type: 'narrative', rule: null },
            ],
        });

        // GM emits option_ready while Warrior is still 40/100: narrative step completes,
        // Knight retains status:'ready' + gmReady:true even though mechanical step keeps Ambition active,
        // and unknown Shadowblade is upserted into discoverables as ready!
        applyMasteryDelta(state, 40, 'Drills');
        const res = applyClassSystemAnnotations(
            state,
            '*(Class option ready: Knight. Reason: Swore the royal oath)*\n*(Class option unlocked: Shadowblade — Earned guild patronage)*',
            settings.skillRegistry,
        );
        expect(res.applied).toHaveLength(2);
        const knightPromo = state.roster.promotions.find(p => p.classId === 'knight');
        expect(knightPromo.status).toBe('ready');
        expect(knightPromo.gmReady).toBe(true);
        expect(state.ambition.steps.find(s => s.id === 'oath').done).toBe(true);
        expect(state.ambition.status).toBe('active'); // still needs 100/100 mechanical step

        const shadowDisc = state.roster.discoverables.find(d => d.classId === 'shadowblade');
        expect(shadowDisc).toMatchObject({ name: 'Shadowblade', status: 'ready', gmReady: true });

        // Normalizing state preserves gmReady
        const normalized = normalizeClassSystemState(state, 'chat-ready');
        expect(normalized.roster.promotions.find(p => p.classId === 'knight').gmReady).toBe(true);
        expect(normalized.roster.discoverables.find(d => d.classId === 'shadowblade').gmReady).toBe(true);
    });

    it('enforces Promotion, Hybrid, Discoverable, Re-equip, Active Combat, Forced Arc, and Sandbox Bypass rules', () => {
        const settings = makeSettings();
        upsertSkillClass(settings, makeClassCard('Warrior', {
            promotionSeeds: [{ name: 'Knight', condition: 'Earn a knighthood from the Crown.' }],
        }));
        const state = createEmptyClassSystemState('chat-gate', 'Warrior');
        applyClassSystemAnnotations(
            state,
            [
                '*(Class option revealed: Knight — Promotion Path. Condition: Earn a knighthood from the Crown.)*',
                '*(Potential hybrid discovered: Spellblade — combines Warrior and Wizard. Condition: Weave steel and arcane fire)*',
                '*(Class option revealed: Rogue — Discoverable. Condition: Train with the thieves guild)*',
            ].join('\n'),
            settings.skillRegistry,
        );

        // 1. Promotion locked below 100/100
        applyMasteryDelta(state, 45, 'Skirmishes');
        const promoLocked = evaluateClassTransitionEligibility(state, { kind: 'promotion', className: 'Knight' }, { settings });
        expect(promoLocked.allowed).toBe(false);
        expect(promoLocked.locked).toBe(true);
        expect(promoLocked.missingSummary).toBe('Needs Mastery 100/100 (currently 45/100)');

        // 2. Hybrid locked before Adept (50/100) AND without Wizard exposure
        const hybridLocked = evaluateClassTransitionEligibility(state, { kind: 'hybrid', className: 'Spellblade' }, { settings });
        expect(hybridLocked.locked).toBe(true);
        expect(hybridLocked.reasons).toEqual(expect.arrayContaining([
            expect.stringContaining('Needs Adept mastery (50/100)'),
            expect.stringContaining('Needs history or exposure to Wizard'),
        ]));

        // Reach Adept 55/100 and reveal Wizard exposure -> Hybrid unlocks with soft confirmation reminder!
        applyMasteryDelta(state, 10, 'More drills');
        applyClassSystemAnnotations(state, '*(Class option revealed: Wizard — Discoverable. Condition: Study at the tower)*', settings.skillRegistry);
        const hybridSoft = evaluateClassTransitionEligibility(state, { kind: 'hybrid', className: 'Spellblade' }, { settings });
        expect(hybridSoft.allowed).toBe(true);
        expect(hybridSoft.locked).toBe(false);
        expect(hybridSoft.softWarning).toBe('Weave steel and arcane fire');

        // 3. Discoverable locked when condition exists and not ready/pinned-ready
        const discLocked = evaluateClassTransitionEligibility(state, { kind: 'discoverable', className: 'Rogue' }, { settings });
        expect(discLocked.locked).toBe(true);
        expect(discLocked.missingSummary).toBe('Pin Ambition or unlock in story');

        // GM option_ready unlocks Discoverable cleanly
        applyClassSystemAnnotations(state, '*(Class option ready: Rogue. Reason: Passed the guild test)*', settings.skillRegistry);
        const discReady = evaluateClassTransitionEligibility(state, { kind: 'discoverable', className: 'Rogue' }, { settings });
        expect(discReady.allowed).toBe(true);
        expect(discReady.locked).toBe(false);
        expect(discReady.softWarning).toBe('');

        // 4. Promotion at 100/100: unpinned with condition -> allowed with softWarning; pinned incomplete -> locked; pinned ready -> clean
        completeCapstoneTrial(state, 'Mastered Warrior');
        const promoSoft = evaluateClassTransitionEligibility(state, { kind: 'promotion', className: 'Knight' }, { settings });
        expect(promoSoft.allowed).toBe(true);
        expect(promoSoft.softWarning).toBe('Earn a knighthood from the Crown.');

        setClassAmbition(state, 'Knight', {
            steps: [
                { id: 'm1', label: 'Master Warrior (100/100)', type: 'mechanical', rule: { kind: 'mastery', classId: 'warrior', min: 100 } },
                { id: 'n1', label: 'Earn a knighthood', type: 'narrative', rule: null },
            ],
        });
        const promoAmbLocked = evaluateClassTransitionEligibility(state, { kind: 'promotion', className: 'Knight' }, { settings });
        expect(promoAmbLocked.locked).toBe(true);
        expect(promoAmbLocked.missingSummary).toBe('Ambition incomplete (1/2)');

        advanceAmbitionStep(state, 'Knighted by the Crown');
        const promoAmbReady = evaluateClassTransitionEligibility(state, { kind: 'promotion', className: 'Knight' }, { settings });
        expect(promoAmbReady.allowed).toBe(true);
        expect(promoAmbReady.softWarning).toBe('');

        // 5. Active Combat locks ALL manual transitions including Re-equip (via tacticalCombatByChat or live [COMBAT] memo)
        const combatSettings = makeSettings({
            tacticalCombatByChat: { 'chat-gate': { status: 'active' } },
        });
        const combatLocked = evaluateClassTransitionEligibility(state, { kind: 'reequip', className: 'Warrior' }, { settings: combatSettings });
        expect(combatLocked.locked).toBe(true);
        expect(combatLocked.missingSummary).toBe('Unavailable during active combat');

        const memoCombatSettings = makeSettings({
            currentMemo: '[COMBAT]\nRound 2 — Bandits attacking!\n[/COMBAT]',
        });
        expect(evaluateClassTransitionEligibility(state, { kind: 'reequip', className: 'Warrior' }, { settings: memoCombatSettings }).locked).toBe(true);

        const dormantCombatSettings = makeSettings({
            currentMemo: '[COMBAT]\nCOMBAT STATE: DORMANT\n[/COMBAT]',
        });
        expect(evaluateClassTransitionEligibility(state, { kind: 'reequip', className: 'Warrior' }, { settings: dormantCombatSettings }).allowed).toBe(true);

        // 6. Forced Arc locks Re-equip & non-escape classes, while allowing a Forced-Arc Escape Hybrid!
        transitionClass(state, {
            type: 'forced',
            toClassName: 'Maid',
            cause: 'Cursed collar bound her to the manor',
            suppressPriorTraits: true,
        }, settings.skillRegistry);
        applyClassSystemAnnotations(
            state,
            '*(Potential hybrid discovered: Warrior Maid — combines Warrior and Maid. Condition: Retain your steel within service)*',
            settings.skillRegistry,
        );

        const reequipForced = evaluateClassTransitionEligibility(state, { kind: 'reequip', className: 'Warrior' }, { settings });
        expect(reequipForced.locked).toBe(true);
        expect(reequipForced.missingSummary).toContain('Locked by Forced Arc (Maid)');

        const escapeHybrid = evaluateClassTransitionEligibility(state, { kind: 'hybrid', className: 'Warrior Maid' }, { settings });
        expect(escapeHybrid.isForcedEscapeHybrid).toBe(true);
        expect(escapeHybrid.allowed).toBe(true);
        expect(escapeHybrid.locked).toBe(false);
        expect(escapeHybrid.softWarning).toBe('Retain your steel within service');

        // 7. Sandbox Bypass overrides EVERY hard lock AND clears soft warnings!
        const sandboxSettings = makeSettings({
            classSystemSandboxBypass: true,
            tacticalCombatByChat: { 'chat-gate': { status: 'active' } },
        });
        const sandboxReequip = evaluateClassTransitionEligibility(state, { kind: 'reequip', className: 'Warrior' }, { settings: sandboxSettings });
        expect(sandboxReequip.allowed).toBe(true);
        expect(sandboxReequip.locked).toBe(false);
        expect(sandboxReequip.bypassActive).toBe(true);
        expect(sandboxReequip.softWarning).toBe('');

        const sandboxHybrid = evaluateClassTransitionEligibility(state, { kind: 'hybrid', className: 'Warrior Maid' }, { settings: { classSystemSandboxBypass: true } });
        expect(sandboxHybrid.allowed).toBe(true);
        expect(sandboxHybrid.bypassActive).toBe(true);
        expect(sandboxHybrid.softWarning).toBe('');
    });

    it('documents option_ready in GM prompt and injects Forced Arc Hybrid Opportunity nudge only when prior mastery >= 25', () => {
        expect(DEFAULT_CLASS_SYSTEM_GM_PROMPT).toContain('Class option ready');

        const stateLow = createEmptyClassSystemState('chat-fa-low', 'Warrior');
        applyMasteryDelta(stateLow, 15, 'Brief training');
        transitionClass(stateLow, { type: 'forced', toClassName: 'Maid', cause: 'Curse' });
        const promptLow = buildClassSystemGmSection({ classSystemEnabled: true }, stateLow);
        expect(promptLow).toContain('Forced Class Arc Active: Maid');
        expect(promptLow).not.toContain('Forced Arc Hybrid Opportunity');

        const stateHigh = createEmptyClassSystemState('chat-fa-high', 'Warrior');
        applyMasteryDelta(stateHigh, 60, 'Veteran campaign');
        transitionClass(stateHigh, { type: 'forced', toClassName: 'Maid', cause: 'Curse' });
        const promptHigh = buildClassSystemGmSection({ classSystemEnabled: true }, stateHigh);
        expect(promptHigh).toContain('Forced Arc Hybrid Opportunity');
        expect(promptHigh).toContain('60/100 in Warrior');
        expect(promptHigh).toContain('combines Warrior and Maid');
    });
});

describe('Class Codex lorebook injection (multi-select discovery, relevance ranking & compiler injection)', () => {
    beforeEach(() => {
        sendStateRequest.mockReset();
    });

    it('discovers lorebooks with 3-stage fallback and summarizes multi-select filter states accurately', async () => {
        // Direct getWorldInfoNames -> sorted & deduplicated
        const direct = await getAvailableLorebookNames({
            getWorldInfoNames: () => ['World_Magic', 'Aethelgard_Classes', 'World_Magic', '  '],
        });
        expect(direct).toEqual(['Aethelgard_Classes', 'World_Magic']);

        // Empty initially -> invokes updateWorldInfoList and retries
        let refreshed = false;
        const afterUpdate = await getAvailableLorebookNames({
            getWorldInfoNames: () => (refreshed ? ['Orders_Lore', 'Relics_Lore'] : []),
            updateWorldInfoList: async () => { refreshed = true; },
        });
        expect(afterUpdate).toEqual(['Orders_Lore', 'Relics_Lore']);

        // Summary labels
        expect(summarizeClassLorebookSelection({ classSystemInjectLorebooks: false })).toMatchObject({ enabled: false, label: 'Off' });
        expect(summarizeClassLorebookSelection({ classSystemInjectLorebooks: true, classSystemLorebookFilter: [] })).toMatchObject({ enabled: true, label: 'All available' });
        expect(summarizeClassLorebookSelection({ classSystemInjectLorebooks: true, classSystemLorebookFilter: ['Aethelgard_Classes'] })).toMatchObject({ enabled: true, count: 1, label: 'Aethelgard_Classes' });
        expect(summarizeClassLorebookSelection({ classSystemInjectLorebooks: true, classSystemLorebookFilter: ['Aethelgard_Classes', 'World_Magic'] })).toMatchObject({ enabled: true, count: 2, label: '2 selected' });
    });

    it('loads only selected multi-select lorebooks (or all when none checked), skips disabled entries, and prioritizes query-relevant entries', async () => {
        const fakeBooks = {
            Classes_Lore: {
                entries: {
                    0: { comment: 'Spellblade Order', key: ['Spellblade', 'Runeblade'], content: 'Spellblades channel runes through tempered steel.', disable: false },
                    1: { comment: 'Disabled Draft', key: ['Draft'], content: 'Should never be loaded.', disable: true },
                },
            },
            Magic_Orders: {
                entries: {
                    0: { comment: 'Citadel of Silver', key: ['Citadel', 'Arcane'], content: 'Initiates swear the Silver Oath to master spellcraft.', disable: false },
                },
            },
            Unrelated_Book: {
                entries: {
                    0: { comment: 'Tavern Recipes', key: ['Food'], content: 'Turnip stew and honeyed bread.', disable: false },
                },
            },
        };
        const loadWorldInfo = vi.fn(async (name) => fakeBooks[name] || null);
        const getWorldInfoNames = vi.fn(() => Object.keys(fakeBooks));

        // Disabled -> loads nothing
        const off = await loadClassCodexLorebooks({ classSystemInjectLorebooks: false, classSystemLorebookFilter: ['Classes_Lore'] }, { loadWorldInfo, getWorldInfoNames });
        expect(off.enabled).toBe(false);
        expect(off.text).toBe('');
        expect(loadWorldInfo).not.toHaveBeenCalled();

        // Multi-selected 2 books -> loads ONLY those 2 and skips disabled entries & Unrelated_Book
        const filtered = await loadClassCodexLorebooks(
            { classSystemInjectLorebooks: true, classSystemLorebookFilter: ['Classes_Lore', 'Magic_Orders'] },
            { loadWorldInfo, getWorldInfoNames, queryTerms: ['Spellblade'] },
        );
        expect(filtered.enabled).toBe(true);
        expect(filtered.loadedBooks).toEqual(['Classes_Lore', 'Magic_Orders']);
        expect(filtered.text).toContain('Spellblade Order');
        expect(filtered.text).toContain('Citadel of Silver');
        expect(filtered.text).not.toContain('Disabled Draft');
        expect(filtered.text).not.toContain('Tavern Recipes');

        // Enabled with empty filter -> loads ALL available books
        const all = await loadClassCodexLorebooks(
            { classSystemInjectLorebooks: true, classSystemLorebookFilter: [] },
            { loadWorldInfo, getWorldInfoNames },
        );
        expect(all.loadedBooks).toEqual(['Classes_Lore', 'Magic_Orders', 'Unrelated_Book']);
        expect(all.text).toContain('Tavern Recipes');

        // Over budget -> relevance ranking puts Spellblade entry ahead of bulky unrelated filler
        const hugeFiller = 'Weather and crop prices across the eastern province. '.repeat(35);
        const formatted = formatLorebookEntriesForCompiler(
            [
                { bookName: 'World', title: 'Crop Ledger', keys: ['economy'], content: hugeFiller },
                { bookName: 'World', title: 'Spellblade Tradition', keys: ['Spellblade'], content: 'Masters of the Spellblade weave steel and frost runes.' },
            ],
            { bookNames: ['World'], queryTerms: ['Spellblade'], maxChars: 550 },
        );
        expect(formatted.truncated).toBe(true);
        expect(formatted.text).toContain('Spellblade Tradition');
    });

    it('injects selected lorebooks into Class Card and Ambition Checklist compiler prompts automatically', async () => {
        const fakeBooks = {
            Aethelgard_Classes: {
                entries: {
                    0: { comment: 'Dawnblade Tradition', key: ['Dawnblade'], content: 'Dawnblades forge sun-steel blades at the Solarium Sanctum.', disable: false },
                },
            },
            Solarium_Factions: {
                entries: {
                    0: { comment: 'Solarium Sanctum', key: ['Solarium'], content: 'Aspirants must survive the Dawn Vigil to join the Sanctum.', disable: false },
                },
            },
        };
        const loadWorldInfo = async (name) => fakeBooks[name] || null;
        const settings = makeSettings({
            classSystemInjectLorebooks: true,
            classSystemLorebookFilter: ['Aethelgard_Classes', 'Solarium_Factions'],
        });

        sendStateRequest.mockResolvedValueOnce(JSON.stringify({
            name: 'Dawnblade',
            brief: 'Sun-steel knight of the Solarium Sanctum.',
            kind: 'promotion',
            parents: ['Warrior'],
            lewdCompatible: false,
            tags: ['martial', 'solar'],
            progression: { combatTier: 'high', hitDie: 'd10', favoredSaves: ['fort', 'will'], preferredRow: 'front', primaryStats: ['STR', 'CHA'] },
            unlocks: {
                novice: { skill: { name: 'Sun-Steel Stance', brief: 'Passive: blade glows with solar warmth.', passive: true } },
                apprentice: { skill: { name: 'Solar Slash', brief: 'Radiant strike.', kind: 'attack', damage: '1d8+2', range: 1, maxUses: 2 }, bonus: { type: 'skill', target: 'Athletics', value: 1 } },
                adept: { skill: { name: 'Aegis of Dawn', brief: 'Solar ward.', kind: 'buff', acBonus: 2, rounds: 2, maxUses: 2 } },
                expert: { skill: { name: 'Solarium Flare', brief: 'Blinding cleave.', kind: 'attack', damage: '2d6+2', range: 1, maxUses: 1 }, bonus: { type: 'save', target: 'will', value: 1 } },
                mastered: { skill: { name: 'Sunborn Paragon', brief: 'Passive: enduring solar resolve.', passive: true }, capstoneTrial: 'Complete the Dawn Vigil at the Solarium Sanctum.' },
            },
            promotionSeeds: [{ name: 'Solar Archon', condition: 'Lead the Solarium vanguard.', brief: 'Apex dawn champion.' }],
        }));

        const cardRes = await compileClassCardWithAgent('Dawnblade', { kind: 'promotion', parents: ['Warrior'] }, settings, { loadWorldInfo });
        expect(cardRes.ok).toBe(true);
        expect(cardRes.fallback).toBe(false);
        expect(cardRes.lorebookBooksUsed).toEqual(['Aethelgard_Classes', 'Solarium_Factions']);
        const classPromptArg = sendStateRequest.mock.calls[0][2];
        expect(classPromptArg).toContain('Solarium Sanctum');
        expect(classPromptArg).toContain('Dawn Vigil');

        // Ambition compiler also receives the multi-selected lorebooks
        sendStateRequest.mockResolvedValueOnce(JSON.stringify({
            steps: [
                { id: 'm1', label: 'Master Warrior (100/100)', type: 'mechanical', rule: { kind: 'mastery', classId: 'warrior', min: 100 } },
                { id: 'n1', label: 'Survive the Dawn Vigil at the Solarium Sanctum', type: 'narrative', rule: null },
            ],
        }));
        const ambRes = await compileAmbitionChecklistWithAgent('Dawnblade', { currentClass: 'Warrior' }, settings, { loadWorldInfo });
        expect(ambRes.ok).toBe(true);
        expect(ambRes.lorebookBooksUsed).toEqual(['Aethelgard_Classes', 'Solarium_Factions']);
        const ambPromptArg = sendStateRequest.mock.calls[1][2];
        expect(ambPromptArg).toContain('Solarium Sanctum');
        expect(ambPromptArg).toContain('Dawn Vigil');
    });
});

describe('Class Discovery Pass (lorebook GM hints, enriched context & broad-catalog scanner)', () => {
    beforeEach(() => {
        sendStateRequest.mockReset();
    });

    it('extracts concise class/order lorebook hints and injects roster summary + discovery nudge into GM context', async () => {
        const fakeBooks = {
            World_Classes: {
                entries: {
                    0: { comment: 'Chronomancer Order', key: ['Chronomancer', 'class'], content: 'Time-weaving arcane class trained at the Hourglass Spire.', disable: false },
                    1: { comment: 'Ironclad Guild', key: ['Ironclad', 'guild'], content: 'Heavy shield-bearers sworn to defend the border forts.', disable: false },
                    2: { comment: 'Tavern Menu', key: ['ale'], content: 'Ale is two coppers and stew is four.', disable: false },
                },
            },
        };
        const loadWorldInfo = async (name) => fakeBooks[name] || null;

        // Disabled -> empty
        expect(await loadClassLorebookSummaryForGm({ classSystemInjectLorebooks: false }, { loadWorldInfo })).toBe('');

        // Enabled -> extracts class/guild entries concisely
        const hints = await loadClassLorebookSummaryForGm(
            { classSystemInjectLorebooks: true, classSystemLorebookFilter: ['World_Classes'] },
            { loadWorldInfo, maxChars: 1200 },
        );
        expect(hints).toContain('Chronomancer Order');
        expect(hints).toContain('Ironclad Guild');
        expect(hints.length).toBeLessThanOrEqual(1200);

        const extracted = extractClassLorebookHints(
            [{ bookName: 'World_Classes', title: 'Chronomancer Order', keys: ['class'], content: 'Time-weaving arcane class.' }],
            { maxChars: 400 },
        );
        expect(extracted.count).toBe(1);
        expect(extracted.text).toContain('Chronomancer Order');

        // GM section includes current roster summary, empty-roster nudge, and lorebook catalog reference
        const state = createEmptyClassSystemState('chat-disc-gm', 'Warrior');
        state.roster.promotions = [{ id: 'knight', classId: 'knight', name: 'Knight', status: 'available', condition: 'Swear oath' }];
        const gm = buildClassSystemGmSection({ classSystemEnabled: true }, state, null, { lorebookHints: hints });
        expect(gm).toContain('Known Roster');
        expect(gm).toContain('Knight');
        expect(gm).toContain('Lorebook Class & Order Reference');
        expect(gm).toContain('Chronomancer Order');
        expect(DEFAULT_CLASS_DISCOVERY_PROMPT).toContain('discoverables');
    });

    it('discovers broad-catalog classes from injected lorebooks & chat, deduplicates existing/lost entries, respects lewd toggle, and falls back offline', async () => {
        const fakeBooks = {
            World_Classes: {
                entries: {
                    0: { comment: 'Chronomancer', key: ['Chronomancer', 'class'], content: 'Arcane time mage class of the Hourglass Spire.', disable: false },
                    1: { comment: 'Runesmith', key: ['Runesmith', 'guild'], content: 'Dwarven forge-bound rune crafting class.', disable: false },
                },
            },
        };
        const loadWorldInfo = async (name) => fakeBooks[name] || null;
        const settings = makeSettings({
            classSystemInjectLorebooks: true,
            classSystemLorebookFilter: ['World_Classes'],
            classSystemAllowLewdClasses: false,
        });
        const state = createEmptyClassSystemState('chat-disc', 'Warrior');
        state.roster.discoverables = [
            { id: 'paladin', classId: 'paladin', name: 'Paladin', status: 'lost', reason: 'Broke temple vow' },
        ];

        sendStateRequest.mockResolvedValueOnce(JSON.stringify({
            discoverables: [
                { name: 'Warrior', condition: 'Duplicate active class', brief: 'Should be filtered.' },
                { name: 'Paladin', condition: 'Lost class', brief: 'Must NOT revive lost path.' },
                { name: 'Seductress', condition: 'Tempt a noble', brief: 'Lewd class when toggle is false.' },
                { name: 'Chronomancer', condition: 'Study at the Hourglass Spire.', brief: 'Time-weaving mage.' },
                { name: 'Runesmith', condition: 'Apprentice under a master forge-wright.', brief: 'Rune-forging artisan.' },
                { name: 'Shadowstalker', condition: 'Pass the Nightwatch trial.', brief: 'Stealth scout.' },
            ],
            hybrids: [
                { name: 'Runeblade', parents: ['Warrior', 'Runesmith'], condition: 'Inscribe runes onto your own blade.', brief: 'Martial runesmith.' },
            ],
        }));

        const res = await discoverClassOptionsWithAgent(
            state,
            { recentNarrative: 'Aria arrived at the border citadel.', partyClasses: ['Cleric'] },
            settings,
            { loadWorldInfo },
        );
        expect(res.ok).toBe(true);
        expect(res.fallback).toBe(false);
        expect(res.lorebookBooksUsed).toEqual(['World_Classes']);
        expect(res.discoverables.map(d => d.name)).toEqual(['Chronomancer', 'Runesmith', 'Shadowstalker']);
        expect(res.discoverables.map(d => d.name)).not.toContain('Warrior');
        expect(res.discoverables.map(d => d.name)).not.toContain('Paladin');
        expect(res.discoverables.map(d => d.name)).not.toContain('Seductress');
        expect(res.hybrids.map(h => h.name)).toEqual(['Runeblade']);

        // Offline fallback mines party classes & lorebook entries deterministically
        sendStateRequest.mockRejectedValueOnce(new Error('offline'));
        const fb = await discoverClassOptionsWithAgent(
            state,
            { partyClasses: ['Cleric', 'Rogue'] },
            settings,
            { loadWorldInfo },
        );
        expect(fb.ok).toBe(true);
        expect(fb.fallback).toBe(true);
        expect(fb.discoverables.length + fb.hybrids.length).toBeGreaterThan(0);

        const directFb = buildFallbackClassDiscoveries(state, {
            partyClasses: ['Wizard'],
            lorebookEntries: [{ bookName: 'World_Classes', title: 'Chronomancer', keys: ['class'], content: 'Time mage order.' }],
        }, { allowLewdClasses: false });
        expect(directFb.discoverables.length).toBeGreaterThan(0);
    });

    it('guards against exact, formatting, category-tag, cross-bucket, and fuzzy duplicate classes and cleans legacy duplicates on load', async () => {
        // 1. Canonical & safe fuzzy equivalence
        expect(sanitizeClassDisplayName('**Shadow Blade** (Discoverable)')).toBe('Shadow Blade');
        expect(sanitizeClassDisplayName('Shadow Blade — Discoverable')).toBe('Shadow Blade');
        expect(sanitizeClassDisplayName('Battle-Maid [Ready]')).toBe('Battle-Maid');

        expect(areClassNamesEquivalent('Shadow Blade', 'Shadowblade')).toBe(true);
        expect(areClassNamesEquivalent('Shadow Blade', 'Shadow-Blades')).toBe(true);
        expect(areClassNamesEquivalent('The Shadow Blade', 'Shadow Blade (Discoverable)')).toBe(true);
        expect(areClassNamesEquivalent('Valkyrie', 'Valkyries')).toBe(true);
        expect(areClassNamesEquivalent('Witch', 'Witches')).toBe(true);
        expect(areClassNamesEquivalent('Chronomancer', 'Chronomanser')).toBe(true);
        expect(areClassNamesEquivalent('Berserker', 'Berzerker')).toBe(true);

        // Must NOT falsely merge distinct short or compound classes
        expect(areClassNamesEquivalent('Mage', 'Sage')).toBe(false);
        expect(areClassNamesEquivalent('Knight', 'Blight')).toBe(false);
        expect(areClassNamesEquivalent('Night Blade', 'Light Blade')).toBe(false);
        expect(areClassNamesEquivalent('Dark Mage', 'Dark Sage')).toBe(false);
        expect(areClassNamesEquivalent('Battle Maid', 'Battle Mage')).toBe(false);
        expect(areClassNamesEquivalent('Succubus', 'Incubus')).toBe(false);

        // 2. Reproduction of model adding a discoverable, re-revealing with new description,
        //    updating description with category suffix, then player changing class: ZERO leftovers!
        const state = createEmptyClassSystemState('chat-dedup', 'Warrior');
        applyClassSystemAnnotations(
            state,
            '*(Class option revealed: Shadow Blade (Discoverable). Condition: Find the Obsidian Alley guild)*',
            null,
            { messageKey: '1:0' },
        );
        expect(state.roster.discoverables).toHaveLength(1);
        expect(state.roster.discoverables[0].name).toBe('Shadow Blade');
        expect(state.roster.discoverables[0].condition).toBe('Find the Obsidian Alley guild');

        // Re-revealed with spacing/plural/category formatting variance & updated plot description -> merges in place!
        applyClassSystemAnnotations(
            state,
            '*(Class option revealed: The Shadowblades — Discoverable. Condition: Swear the Dusk Compact after the coup)*',
            null,
            { messageKey: '2:0' },
        );
        expect(state.roster.discoverables).toHaveLength(1);
        expect(state.roster.discoverables[0].condition).toBe('Swear the Dusk Compact after the coup');

        // Updated with leaked category tag in option_updated -> STILL updates in place without creating a second entry!
        applyClassSystemAnnotations(
            state,
            '*(Class option updated: Shadow Blade — Discoverable. New condition: Claim the Dusk Dagger from the vault)*',
            null,
            { messageKey: '3:0' },
        );
        expect(state.roster.discoverables).toHaveLength(1);
        expect(state.roster.discoverables[0].condition).toBe('Claim the Dusk Dagger from the vault');

        // Active class reveal/update is ignored (never creates a roster entry for Warrior)
        applyClassSystemAnnotations(
            state,
            '*(Class option revealed: **Warriors** — Discoverable. Condition: Should be ignored)*',
            null,
            { messageKey: '4:0' },
        );
        expect(state.roster.discoverables).toHaveLength(1);

        // Cross-bucket dedup: class already in promotions is updated in place rather than duplicated into discoverables
        applyClassSystemAnnotations(
            state,
            '*(Class option revealed: Vanguard — Promotion Path. Condition: Master Warrior)*',
            null,
            { messageKey: '5:0' },
        );
        applyClassSystemAnnotations(
            state,
            '*(Class option revealed: Vanguard — Discoverable. Condition: Lead the border charge)*',
            null,
            { messageKey: '6:0' },
        );
        expect(state.roster.promotions).toHaveLength(1);
        expect(state.roster.promotions[0].condition).toBe('Lead the border charge');
        expect(state.roster.discoverables.some(d => areClassNamesEquivalent(d.name, 'Vanguard'))).toBe(false);

        // Changing into Shadowblade removes the entry cleanly so nothing remains in discoverables
        transitionClass(state, { type: 'change', toClassName: 'Shadowblade' });
        expect(state.roster.discoverables).toHaveLength(0);

        // 3. Retroactive cleanup on load via normalizeClassSystemState
        const messySaved = {
            chatId: 'chat-legacy',
            activeClassId: 'shadow-blade',
            activeClassName: 'Shadow Blade',
            mastery: 10,
            roster: {
                promotions: [
                    { id: 'vanguard', classId: 'vanguard', name: 'Vanguard', condition: 'Old promo', addedAt: 100 },
                ],
                hybrids: [],
                discoverables: [
                    { id: 'shadow-blade-discoverable', classId: 'shadow-blade-discoverable', name: 'Shadow Blade (Discoverable)', condition: 'Stale active leftover', addedAt: 100 },
                    { id: 'rune-smith-discoverable', classId: 'rune-smith-discoverable', name: 'Rune Smith — Discoverable', condition: 'First desc', addedAt: 100 },
                    { id: 'runesmith', classId: 'runesmith', name: 'Runesmith', condition: 'Updated plot desc', status: 'ready', gmReady: true, addedAt: 200 },
                    { id: 'vanguard-dup', classId: 'vanguard-dup', name: 'The Vanguards', condition: 'Newer promo desc', addedAt: 250 },
                ],
            },
        };
        const cleaned = normalizeClassSystemState(messySaved, 'chat-legacy');
        expect(cleaned.roster.discoverables).toHaveLength(1);
        expect(cleaned.roster.discoverables[0].name).toBe('Rune Smith');
        expect(cleaned.roster.discoverables[0].condition).toBe('Updated plot desc');
        expect(cleaned.roster.discoverables[0].status).toBe('ready');
        expect(cleaned.roster.promotions).toHaveLength(1);
        expect(cleaned.roster.promotions[0].condition).toBe('Newer promo desc');

        // 4. Discovery scan filters out fuzzy/canonical variants of existing roster entries
        sendStateRequest.mockResolvedValueOnce(JSON.stringify({
            discoverables: [
                { name: 'Rune-Smiths', condition: 'Duplicate fuzzy variant', brief: 'Should be filtered.' },
                { name: 'Shadow Blades', condition: 'Duplicate active class', brief: 'Should be filtered.' },
                { name: 'Astral Monk', condition: 'Meditate at the Star Spire.', brief: 'Starlight martial mystic.' },
            ],
            hybrids: [],
        }));
        const discRes = await discoverClassOptionsWithAgent(cleaned, {}, makeSettings());
        expect(discRes.discoverables.map(d => d.name)).toEqual(['Astral Monk']);
    });

    it('seals overwritten original class on forced change persistently across transitions, blocks casual Class change, and recovers saved mastery upon reclaim (story or Ambition)', () => {
        const settings = makeSettings();
        const state = createEmptyClassSystemState('chat-seal', 'Warrior');
        applyMasteryDelta(state, 70, 'Drills');
        expect(state.mastery).toBe(70);

        // Forced class change seals Warrior while preserving 70/100 mastery
        applyClassSystemAnnotations(
            state,
            '*(Forced class change: Warrior → Maid. Cause: Cursed collar bound her to the manor)*',
            settings.skillRegistry,
            { messageKey: '1:0' },
        );
        expect(state.activeClassName).toBe('Maid');
        expect(state.forcedArc?.className).toBe('Maid');
        expect(state.history.warrior.reclaimLocked).toBe(true);
        expect(state.history.warrior.reclaimSealedBy).toBe('maid');
        expect(state.history.warrior.reclaimUnlocked).toBe(false);
        expect(state.history.warrior.mastery).toBe(70);

        // Bare narrative Class change back to sealed Warrior is BLOCKED
        const blockedRes = applyClassSystemAnnotations(
            state,
            '*(Class change: Maid → Warrior. Reason: Tried to grab a sword)*',
            settings.skillRegistry,
            { messageKey: '2:0' },
        );
        expect(blockedRes.applied[0].result.ok).toBe(false);
        expect(blockedRes.applied[0].result.blocked).toBe(true);
        expect(state.activeClassName).toBe('Maid');

        // Codex UI & memo & GM prompt reflect Sealed status + Pin Reclaim Ambition button
        const sealedMemo = buildClassSystemMemoBlock(state, settings.skillRegistry);
        expect(sealedMemo).toContain('Warrior (70/100, Suppressed, Sealed)');
        const sealedGmPrompt = buildClassSystemGmSection(settings, state, settings.skillRegistry);
        expect(sealedGmPrompt).toContain('Class reclaimed');
        expect(sealedGmPrompt).toContain('Sealed Past Classes');
        expect(sealedGmPrompt).toContain('Warrior (70/100, Sealed');
        const sealedUi = buildClassCodexMarkup(state, settings.skillRegistry, settings);
        expect(sealedUi).toContain('Sealed');
        expect(sealedUi).toContain('Pin Reclaim Ambition');

        // Forming escape hybrid ends forcedArc & restores capstones, BUT Warrior stays persistently sealed!
        transitionClass(state, {
            type: 'hybrid',
            toClassName: 'Warrior Maid',
            parents: ['Warrior', 'Maid'],
        }, settings.skillRegistry);
        expect(state.forcedArc).toBeNull();
        expect(state.activeClassName).toBe('Warrior Maid');
        expect(state.history.warrior.reclaimLocked).toBe(true);

        const stillSealedElig = evaluateClassTransitionEligibility(
            state,
            { kind: 'reequip', className: 'Warrior' },
            { settings },
        );
        expect(stillSealedElig.locked).toBe(true);
        expect(stillSealedElig.isSealedClass).toBe(true);
        expect(stillSealedElig.isReclaimReady).toBe(false);
        expect(stillSealedElig.missingSummary).toContain('Sealed by forced change');

        // Bare narrative Class change is STILL blocked even after leaving forcedArc
        const blockedAfterHybrid = applyClassSystemAnnotations(
            state,
            '*(Class change: Warrior Maid → Warrior. Reason: Casually reverting)*',
            settings.skillRegistry,
            { messageKey: '3:0' },
        );
        expect(blockedAfterHybrid.applied[0].result.blocked).toBe(true);
        expect(state.activeClassName).toBe('Warrior Maid');

        // Path A: Reclaim Ambition unlocks Re-equip and recovers exact 70/100 mastery
        const ambRes = setClassAmbition(state, 'Warrior', { registry: settings.skillRegistry });
        expect(ambRes.ambition.kind).toBe('reclaim');
        expect(ambRes.ambition.steps.length).toBeGreaterThanOrEqual(2);

        const incompleteElig = evaluateClassTransitionEligibility(
            state,
            { kind: 'reequip', className: 'Warrior' },
            { settings },
        );
        expect(incompleteElig.locked).toBe(true);
        expect(incompleteElig.missingSummary).toContain('Reclaim Ambition incomplete');

        for (const step of state.ambition.steps) {
            advanceAmbitionStep(state, 'Completed', step.id);
        }
        expect(state.ambition.status).toBe('ready');

        const readyAmbElig = evaluateClassTransitionEligibility(
            state,
            { kind: 'reequip', className: 'Warrior' },
            { settings },
        );
        expect(readyAmbElig.allowed).toBe(true);
        expect(readyAmbElig.locked).toBe(false);
        expect(readyAmbElig.isReclaimReady).toBe(true);

        const reclaimedTrans = transitionClass(state, { type: 'change', toClassName: 'Warrior' }, settings.skillRegistry);
        expect(reclaimedTrans.ok).toBe(true);
        expect(state.activeClassName).toBe('Warrior');
        expect(state.mastery).toBe(70);
        expect(state.history.warrior.reclaimLocked).toBe(false);
        expect(state.history.warrior.reclaimUnlocked).toBe(false);

        // Path B: Story unlock via Class reclaimed (and Class option ready) breaks an active Forced Arc without duplicating discoverables
        transitionClass(state, {
            type: 'forced',
            toClassName: 'Clockwork Doll',
            cause: 'Enchanted key wound into her spine',
            suppressPriorTraits: true,
        }, settings.skillRegistry);
        expect(state.history.warrior.reclaimLocked).toBe(true);
        expect(state.forcedArc?.className).toBe('Clockwork Doll');

        const parsedReclaim = parseClassSystemAnnotations('*(Class reclaimed: Warrior. Reason: Shattered the enchanted key)*');
        expect(parsedReclaim).toHaveLength(1);
        expect(parsedReclaim[0].type).toBe('class_reclaimed');

        applyClassSystemAnnotations(
            state,
            '*(Class reclaimed: Warrior. Reason: Shattered the enchanted key)*',
            settings.skillRegistry,
            { messageKey: '4:0' },
        );
        expect(state.history.warrior.reclaimUnlocked).toBe(true);
        expect(state.roster.discoverables).toHaveLength(0);

        // Now eligible even while forcedArc is active, and narrative Class change succeeds & restores 70/100 mastery!
        const storyUnlockedElig = evaluateClassTransitionEligibility(
            state,
            { kind: 'reequip', className: 'Warrior' },
            { settings },
        );
        expect(storyUnlockedElig.allowed).toBe(true);
        expect(storyUnlockedElig.isReclaimReady).toBe(true);

        const unlockedChange = applyClassSystemAnnotations(
            state,
            '*(Class change: Clockwork Doll → Warrior. Reason: Reclaimed her blade)*',
            settings.skillRegistry,
            { messageKey: '5:0' },
        );
        expect(unlockedChange.applied[0].result.ok).toBe(true);
        expect(state.activeClassName).toBe('Warrior');
        expect(state.mastery).toBe(70);
        expect(state.forcedArc).toBeNull();
        expect(state.history.warrior.reclaimLocked).toBe(false);

        // Verify Class option ready on a sealed class ALSO unlocks reclaim without adding a duplicate discoverable
        transitionClass(state, { type: 'forced', toClassName: 'Thrall', cause: 'Soul brand' }, settings.skillRegistry);
        expect(state.history.warrior.reclaimLocked).toBe(true);
        applyClassSystemAnnotations(
            state,
            '*(Class option ready: Warrior. Reason: Brand purged at temple)*',
            settings.skillRegistry,
            { messageKey: '6:0' },
        );
        expect(state.history.warrior.reclaimUnlocked).toBe(true);
        expect(state.roster.discoverables.some(d => areClassNamesEquivalent(d.name, 'Warrior'))).toBe(false);

        // Direct unlockReclaimClass helper works cleanly and Sandbox Mode still bypasses sealed locks
        transitionClass(state, { type: 'forced', toClassName: 'Puppet', cause: 'Strings' }, settings.skillRegistry);
        expect(
            evaluateClassTransitionEligibility(state, { kind: 'reequip', className: 'Thrall' }, { settings: makeSettings({ classSystemSandboxBypass: true }) }).allowed,
        ).toBe(true);
        const directUnlock = unlockReclaimClass(state, 'Thrall', 'Cut the strings');
        expect(directUnlock.ok).toBe(true);
        expect(state.history.thrall.reclaimUnlocked).toBe(true);
    });
});




