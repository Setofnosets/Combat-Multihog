import { describe, expect, it } from 'vitest';
import {
    applyAction,
    beginDeployment,
    checkEnemyMorale,
    createEncounterState,
    declareBossTelegraph,
    endTurn,
    finishDeployment,
    getEncounterShapeMeta,
    getTheaterAreaTargets,
    getUnitMovementBudget,
    hasFrontlineScreen,
    isBossExtraSlot,
    isBossOutnumbered,
    removeUnitDuringDeployment,
    resolveBossTelegraphsForUnit,
    setUnitRowDuringDeployment,
    toggleUnitBossDuringDeployment,
    triggerBossBloodiedPhase,
    tryUseLegendaryResistance,
} from '../src/features/tactical-combat/tactical-combat-engine.js';
import {
    applyTraditionalAction,
    createTraditionalEncounterState,
    describeTraditionalUnitOptions,
} from '../src/features/traditional-combat/traditional-combat-engine.js';
import { getCombatPacingConfig } from '../src/features/tactical-combat/tactical-combat-constants.js';
import { collectActiveTelegraphs } from '../src/features/tactical-combat/tactical-combat-markup.js';

function fixedRng(values) {
    let idx = 0;
    return () => {
        const val = values[Math.min(idx, values.length - 1)];
        idx += 1;
        return val;
    };
}

describe('Structured Outnumbered Boss Mechanics & Tactical/Traditional Pacing', () => {
    it('activates all 4 outnumbered (2:1+) Boss mechanics: Extra Activation, Legendary Resistance, Bloodied, and Telegraphed Strikes', () => {
        const state = createEncounterState({
            turnStyle: 'initiative',
            units: [
                { id: 'p1', name: 'Paladin', side: 'player', hp: 36, maxHp: 36, ac: 16, initiative: 14, x: 2, y: 2 },
                { id: 'p2', name: 'Rogue', side: 'player', hp: 28, maxHp: 28, ac: 15, initiative: 12, x: 2, y: 3 },
                { id: 'p3', name: 'Mage', side: 'player', hp: 24, maxHp: 24, ac: 13, initiative: 10, x: 1, y: 3 },
                {
                    id: 'boss-1',
                    name: 'Obsidian Golem',
                    side: 'enemy',
                    tier: 'boss',
                    isBoss: true,
                    hp: 140,
                    maxHp: 140,
                    ac: 17,
                    initiative: 16,
                    x: 3,
                    y: 2,
                },
            ],
        });

        const boss = state.units.find(u => u.id === 'boss-1');
        expect(isBossOutnumbered(state, boss)).toBe(true);
        // 1. Outnumbered Extra Activation inserts ::boss-extra slot in initiative
        expect(state.initiativeOrder.some(slot => isBossExtraSlot(slot))).toBe(true);

        // 2. Legendary Resistance consumes charge to negate hard CC / lethal Willpower break
        const lrBefore = boss.bossMeta.legendaryResistances;
        expect(lrBefore).toBeGreaterThanOrEqual(1);
        expect(tryUseLegendaryResistance(state, boss, 'Hold Person')).toBe(true);
        expect(boss.bossMeta.legendaryResistances).toBe(lrBefore - 1);

        // 3. Bloodied / Phase Shift at <= 50% HP triggers once & cleanses a debuff
        boss.statuses.push({ id: 'poisoned', name: 'Poisoned', kind: 'debuff', rounds: 2 });
        boss.hp = 68;
        expect(triggerBossBloodiedPhase(state, boss)).toBe(true);
        expect(boss.bossMeta.bloodiedTriggered).toBe(true);
        expect(boss.statuses.some(s => s.id === 'poisoned')).toBe(false);
        expect(triggerBossBloodiedPhase(state, boss)).toBe(false); // one-time

        // 4. Telegraphed Strike declares hazard tiles and detonates on target inside zone
        state.units[0].x = 2; state.units[0].y = 2;
        state.units[1].x = 2; state.units[1].y = 3;
        const telegraph = declareBossTelegraph(state, boss, {
            label: 'Seismic Slam',
            cells: [{ x: 2, y: 2 }, { x: 2, y: 3 }],
            damage: '2d8+4',
            damageType: 'bludgeoning',
            save: 'ref',
            saveDC: 15,
        });
        expect(telegraph).toBeTruthy();
        expect(state.telegraphs.length).toBe(1);
        const paladinHpBefore = state.units[0].hp;
        const resolved = resolveBossTelegraphsForUnit(state, boss, fixedRng([0.1, 0.5, 0.5, 0.1, 0.5, 0.5]));
        expect(resolved).toBe(true);
        expect(state.units[0].hp).toBeLessThan(paladinHpBefore);
    });

    it('Dash doubles movement budget and consumes main action on the tactical grid', () => {
        const state = createEncounterState({
            turnStyle: 'phase',
            units: [
                { id: 'p1', name: 'Runner', side: 'player', hp: 24, maxHp: 24, ac: 14, speed: 6, x: 1, y: 1 },
                { id: 'e1', name: 'Archer', side: 'enemy', hp: 18, maxHp: 18, ac: 13, speed: 5, x: 8, y: 1 },
            ],
        });
        expect(getUnitMovementBudget(state.units[0])).toBe(6);
        const res = applyAction(state, { type: 'dash', unitId: 'p1' }, { actorSide: 'player' });
        expect(res.ok).toBe(true);
        expect(state.units[0].actionUsed).toBe(true);
        expect(getUnitMovementBudget(state.units[0])).toBe(12);
    });

    it('checks non-boss Morale / Rout when badly weakened and outnumbered', () => {
        const state = createEncounterState({
            rules: { pacingPreset: 'forgiving' },
            units: [
                { id: 'p1', name: 'Hero', side: 'player', hp: 30, maxHp: 30 },
                { id: 'p2', name: 'Ally', side: 'player', hp: 30, maxHp: 30 },
                { id: 'e1', name: 'Goblin', side: 'enemy', tier: 'minion', hp: 4, maxHp: 12, saves: { will: 0 } },
            ],
        });
        const routedCount = checkEnemyMorale(state, fixedRng([0.05]));
        expect(routedCount).toBe(1);
        expect(state.units[2].fled || state.units[2].surrendered).toBe(true);
    });

    it('supports Traditional Theater-Mode AoE (cleave / row / full side) and Front/Back Row screening + Switch Row', () => {
        const state = createTraditionalEncounterState({
            turnStyle: 'phase',
            units: [
                {
                    id: 'p1',
                    name: 'Vanguard',
                    side: 'player',
                    row: 'front',
                    hp: 36,
                    maxHp: 36,
                    ac: 16,
                    attackBonus: 6,
                    damage: '1d8+3',
                    attackRange: 1,
                    skills: [
                        {
                            id: 'whirlwind',
                            name: 'Whirlwind',
                            kind: 'attack',
                            damage: '1d8+2',
                            area: { shape: 'burst', radius: 2, origin: 'target' },
                            maxUses: 2,
                            uses: 2,
                        },
                    ],
                },
                { id: 'e1', name: 'Shield Guard', side: 'enemy', row: 'front', hp: 24, maxHp: 24, ac: 12 },
                { id: 'e2', name: 'Spear Guard', side: 'enemy', row: 'front', hp: 24, maxHp: 24, ac: 12 },
                { id: 'e3', name: 'Cult Archer', side: 'enemy', row: 'back', hp: 16, maxHp: 16, ac: 12 },
            ],
        });

        expect(hasFrontlineScreen(state, 'enemy')).toBe(true);
        expect(hasFrontlineScreen(state, state.units[3])).toBe(true);
        const options = describeTraditionalUnitOptions(state, state.units[0]);
        // Melee attack screened from Back Row archer while Front Row guards live
        expect(options.attackTargets).toContain('e1');
        expect(options.attackTargets).toContain('e2');
        expect(options.attackTargets).not.toContain('e3');

        // Radius 2 Theater AoE hits the entire enemy Front Row (e1 + e2)
        const areaRes = getTheaterAreaTargets(state, state.units[0], state.units[0].skills[0], state.units[1]);
        expect(areaRes.ok).toBe(true);
        expect(areaRes.targets.map(t => t.id).sort()).toEqual(['e1', 'e2']);

        const aoeRes = applyTraditionalAction(state, { type: 'skill', unitId: 'p1', skillId: 'whirlwind', targetId: 'e1' }, {
            actorSide: 'player',
            rng: fixedRng([0.8, 0.5, 0.8, 0.5]),
        });
        expect(aoeRes.ok).toBe(true);
        expect(state.units[1].hp).toBeLessThan(24);
        expect(state.units[2].hp).toBeLessThan(24);
        expect(state.units[3].hp).toBe(16);

        // Switch Row uses bonus action and toggles front <-> back
        const swRes = applyTraditionalAction(state, { type: 'switch_row', unitId: 'p1' }, { actorSide: 'player' });
        expect(swRes.ok).toBe(true);
        expect(state.units[0].row).toBe('back');
        expect(state.units[0].bonusUsed).toBe(true);
    });

    it('supports Pre-Battle Roster Review helpers and Encounter Shape Telemetry Pill', () => {
        const state = createEncounterState({
            units: [
                { id: 'p1', name: 'Aria', side: 'player', row: 'front', hp: 30, maxHp: 30, x: 1, y: 1 },
                { id: 'p2', name: 'Bram', side: 'player', row: 'front', hp: 30, maxHp: 30, x: 1, y: 2 },
                { id: 'e1', name: 'Iron Golem', side: 'enemy', tier: 'elite', hp: 70, maxHp: 70, x: 5, y: 2 },
                { id: 'e2', name: 'Stray Goblin', side: 'enemy', tier: 'minion', hp: 10, maxHp: 10, x: 5, y: 3 },
            ],
        });
        beginDeployment(state);
        expect(removeUnitDuringDeployment(state, 'e2').ok).toBe(true);
        expect(state.units.filter(u => u.side === 'enemy')).toHaveLength(1);
        expect(removeUnitDuringDeployment(state, 'e1').ok).toBe(false); // never remove last enemy

        expect(toggleUnitBossDuringDeployment(state, 'e1').ok).toBe(true);
        expect(state.units.find(u => u.id === 'e1').isBoss).toBe(true);

        expect(setUnitRowDuringDeployment(state, 'p2', 'back').ok).toBe(true);
        expect(state.units.find(u => u.id === 'p2').row).toBe('back');

        const shape = getEncounterShapeMeta(state);
        expect(shape.label).toContain('2v1');
        expect(shape.label).toMatch(/Boss/i);
        expect(finishDeployment(state)).toBe(true);
    });

    it('distinguishes standard, gritty, and forgiving combatPacingPresets cleanly', () => {
        const std = getCombatPacingConfig('standard');
        const gritty = getCombatPacingConfig('gritty');
        const forgiving = getCombatPacingConfig('forgiving');
        expect(gritty.genericHpMultiplier).toBeGreaterThan(std.genericHpMultiplier);
        expect(forgiving.genericHpMultiplier).toBeLessThan(std.genericHpMultiplier);
        expect(forgiving.instantOverkillDeath).toBe(false);
        expect(gritty.instantOverkillDeath).toBe(true);
    });

    it('collectActiveTelegraphs deduplicates synchronized boss telegraphs across state.telegraphs and bossMeta', () => {
        const state = createEncounterState({
            units: [
                { id: 'p1', name: 'Aria', side: 'player', hp: 40, maxHp: 40, x: 2, y: 2 },
                { id: 'p2', name: 'Bram', side: 'player', hp: 40, maxHp: 40, x: 2, y: 3 },
                { id: 'b1', name: 'Dragon', side: 'enemy', tier: 'boss', isBoss: true, hp: 150, maxHp: 150, x: 5, y: 2 },
            ],
        });
        const boss = state.units.find(u => u.id === 'b1');
        declareBossTelegraph(state, boss, {
            name: 'Cinder Breath',
            cells: [{ x: 2, y: 2 }, { x: 2, y: 3 }],
            save: 'ref',
            saveDC: 17,
            damage: '3d6',
        });
        const collected = collectActiveTelegraphs(state);
        expect(collected).toHaveLength(1);
        expect(collected[0].name).toBe('Cinder Breath');
        expect(collected[0].casterName).toBe('Dragon');
    });
});
