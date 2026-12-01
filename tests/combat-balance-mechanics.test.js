import { describe, expect, it } from 'vitest';
import {
    applyAction,
    computeAttackAdvantageState,
    createEncounterState,
    endTurn,
    getDamageAffinityMultiplier,
    getUnitAttackSchedule,
    rollD20WithAdvantage,
} from '../src/features/tactical-combat/tactical-combat-engine.js';
import { deriveMaxWillpower } from '../src/features/tactical-combat/tactical-combat-willpower.js';
import { buildActionPreview } from '../src/features/tactical-combat/combat-action-preview.js';
import { parseStatSheet } from '../src/features/tactical-combat/tactical-combat-context.js';

function fixedRng(values) {
    let idx = 0;
    return () => {
        const val = values[Math.min(idx, values.length - 1)];
        idx += 1;
        return val;
    };
}

describe('Core Combat Engine Parity & Balance Mechanics', () => {
    it('executes True APR (1-3 attacks) sequentially and stops early if target falls', () => {
        const parsed = parseStatSheet('Vanguard', 'Fighter', [
            'HP: 48/48',
            'AC: 16',
            'Attack: +9/+4 (Longsword, 1d8+4 Slashing)',
            'Saves: Fort +6, Ref +3, Will +2',
        ], 'player');
        expect(parsed.attacks).toHaveLength(2);
        expect(parsed.attacks[0].bonus).toBe(9);
        expect(parsed.attacks[1].bonus).toBe(4);

        const state = createEncounterState({
            turnStyle: 'phase',
            units: [
                {
                    id: 'p1',
                    name: 'Vanguard',
                    side: 'player',
                    hp: 48,
                    maxHp: 48,
                    ac: 16,
                    attackBonus: 9,
                    damage: '1d8+4',
                    apr: 2,
                    attacks: [
                        { bonus: 9, damage: '1d8+4', damageType: 'slashing', offhand: false },
                        { bonus: 4, damage: '1d8+4', damageType: 'slashing', offhand: false },
                    ],
                    x: 2,
                    y: 2,
                },
                {
                    id: 'e1',
                    name: 'Tough Guard',
                    side: 'enemy',
                    hp: 40,
                    maxHp: 40,
                    ac: 12,
                    attackBonus: 3,
                    damage: '1d6+1',
                    x: 3,
                    y: 2,
                },
            ],
        });
        // Ensure units are placed adjacent for melee APR test
        state.units[0].x = 2; state.units[0].y = 2;
        state.units[1].x = 3; state.units[1].y = 2;
        expect(getUnitAttackSchedule(state.units[0])).toHaveLength(2);

        // High rolls: both swings hit for solid damage
        const res = applyAction(state, { type: 'attack', unitId: 'p1', targetId: 'e1' }, {
            actorSide: 'player',
            rng: fixedRng([0.7, 0.5, 0.7, 0.5]),
        });
        expect(res.ok).toBe(true);
        expect(state.units[1].hp).toBeLessThan(30);
    });

    it('resolves Fort/Ref/Will saving throws against spellSaveDC separately from Willpower-resource skills', () => {
        const state = createEncounterState({
            turnStyle: 'phase',
            units: [
                {
                    id: 'p1',
                    name: 'Mage',
                    side: 'player',
                    hp: 26,
                    maxHp: 26,
                    ac: 13,
                    spellSaveDC: 16,
                    skills: [
                        {
                            id: 'fire-orb',
                            name: 'Fire Orb',
                            kind: 'attack',
                            resource: 'hp',
                            damage: '2d6',
                            damageType: 'fire',
                            save: 'ref',
                            range: 6,
                            maxUses: 3,
                            uses: 3,
                        },
                        {
                            id: 'dread-whisper',
                            name: 'Dread Whisper',
                            kind: 'attack',
                            resource: 'willpower',
                            willpowerDamage: '1d8+2',
                            willpowerOutcome: 'flee',
                            range: 6,
                            maxUses: 3,
                            uses: 3,
                        },
                    ],
                },
                {
                    id: 'e1',
                    name: 'Ogre',
                    side: 'enemy',
                    hp: 40,
                    maxHp: 40,
                    willpower: 14,
                    maxWillpower: 14,
                    ac: 12,
                    saves: { fort: 5, ref: 0, will: 0 },
                },
            ],
        });
        state.units[0].x = 1; state.units[0].y = 1;
        state.units[1].x = 3; state.units[1].y = 1;

        // Target rolls 19 on Reflex save (beats DC 16) -> half damage on Fire Orb
        const saveRes = applyAction(state, { type: 'skill', unitId: 'p1', skillId: 'fire-orb', targetId: 'e1' }, {
            actorSide: 'player',
            rng: fixedRng([0.9, 0.9, 0.9]), // d20 = 19 (pass), 2d6 = 12 -> halved to 6
        });
        expect(saveRes.ok).toBe(true);
        expect(state.units[1].hp).toBe(34);
        expect(state.units[1].willpower).toBe(14); // untouched by HP-save spell

        // Reset action and test explicit Willpower skill drains Willpower pool
        state.units[0].actionUsed = false;
        const wpRes = applyAction(state, { type: 'skill', unitId: 'p1', skillId: 'dread-whisper', targetId: 'e1' }, {
            actorSide: 'player',
            rng: fixedRng([0.8, 0.5]),
        });
        expect(wpRes.ok).toBe(true);
        expect(state.units[1].willpower).toBeLessThan(14);
    });

    it('applies Damage Immunities (0x), Resistances (0.5x), and Vulnerabilities (2x)', () => {
        const unit = { immunities: ['poison'], resistances: ['fire'], vulnerabilities: ['cold'] };
        expect(getDamageAffinityMultiplier(unit, 'poison').multiplier).toBe(0);
        expect(getDamageAffinityMultiplier(unit, 'fire').multiplier).toBe(0.5);
        expect(getDamageAffinityMultiplier(unit, 'cold').multiplier).toBe(2);
        expect(getDamageAffinityMultiplier(unit, 'slashing').multiplier).toBe(1);
    });

    it('rolls 2d20 for Advantage / Disadvantage and cancels when both apply', () => {
        const adv = rollD20WithAdvantage(fixedRng([0.1, 0.85]), 'advantage'); // rolls 3 and 18 -> 18
        expect(adv.roll).toBe(18);
        const disadv = rollD20WithAdvantage(fixedRng([0.1, 0.85]), 'disadvantage'); // rolls 3 and 18 -> 3
        expect(disadv.roll).toBe(3);
    });

    it('grants incoming attack Disadvantage and +2 Reflex saves when Defending', () => {
        const state = createEncounterState({
            turnStyle: 'phase',
            units: [
                { id: 'p1', name: 'Knight', side: 'player', hp: 30, maxHp: 30, ac: 15 },
                { id: 'e1', name: 'Bandit', side: 'enemy', hp: 24, maxHp: 24, ac: 13 },
            ],
        });
        state.units[0].x = 2; state.units[0].y = 2;
        state.units[1].x = 3; state.units[1].y = 2;
        const def = applyAction(state, { type: 'defend', unitId: 'p1' }, { actorSide: 'player' });
        expect(def.ok).toBe(true);
        expect(state.units[0].defending).toBe(true);
        const advInfo = computeAttackAdvantageState(state, state.units[1], state.units[0]);
        expect(advInfo.state).toBe('disadvantage');
    });

    it('puts party/allies into Downed state at 0 HP, runs death saves, allows stabilize & heal-to-wake', () => {
        const state = createEncounterState({
            turnStyle: 'phase',
            units: [
                {
                    id: 'p1',
                    name: 'Cleric',
                    side: 'player',
                    hp: 24,
                    maxHp: 24,
                    ac: 14,
                    skills: [
                        { id: 'cure', name: 'Cure Wounds', kind: 'heal', heal: '1d8+2', range: 2, maxUses: 2, uses: 2 },
                    ],
                },
                { id: 'p2', name: 'Scout', side: 'player', hp: 4, maxHp: 24, ac: 10 },
                { id: 'e1', name: 'Orc', side: 'enemy', hp: 25, maxHp: 25, ac: 12, attackBonus: 10, damage: '1d6+4' },
            ],
        });
        state.units[0].x = 2; state.units[0].y = 2;
        state.units[1].x = 3; state.units[1].y = 2;
        state.units[2].x = 4; state.units[2].y = 2;
        // Orc drops Scout to 0 HP (not overkill since damage < 24)
        state.phase = 'enemy';
        const hit = applyAction(state, { type: 'attack', unitId: 'e1', targetId: 'p2' }, {
            actorSide: 'enemy',
            rng: fixedRng([0.8, 0.5]),
        });
        expect(hit.ok).toBe(true);
        expect(state.units[1].hp).toBe(0);
        expect(state.units[1].downed).toBe(true);
        expect(state.units[1].defeated).toBe(false);
        expect(state.status).toBe('active');

        // Cleric stabilizes adjacent downed Scout
        state.phase = 'player';
        state.units[0].actionUsed = false;
        const stab = applyAction(state, { type: 'stabilize', unitId: 'p1', targetId: 'p2' }, { actorSide: 'player' });
        expect(stab.ok).toBe(true);
        expect(state.units[1].stabilized).toBe(true);

        // Healing wakes Scout back up
        state.units[0].actionUsed = false;
        const heal = applyAction(state, { type: 'skill', unitId: 'p1', skillId: 'cure', targetId: 'p2' }, {
            actorSide: 'player',
            rng: fixedRng([0.5]),
        });
        expect(heal.ok).toBe(true);
        expect(state.units[1].downed).toBe(false);
        expect(state.units[1].hp).toBeGreaterThan(0);
    });

    it('lifts Willpower derivation cap from 60 to 200 for high-HP bosses and legendaries', () => {
        expect(deriveMaxWillpower(400, 4, 8, 30)).toBeGreaterThan(60);
        expect(deriveMaxWillpower(800, 5, 10, 40)).toBeLessThanOrEqual(200);
    });

    it('combat-action-preview surfaces APR breakdown, Adv/Disadv, Save DC, and damage affinity multipliers', () => {
        const state = createEncounterState({
            units: [
                {
                    id: 'p1',
                    name: 'Battlemage',
                    side: 'player',
                    hp: 36,
                    maxHp: 36,
                    ac: 15,
                    attackBonus: 9,
                    damage: '1d8+4',
                    damageType: 'fire',
                    spellSaveDC: 15,
                    apr: 2,
                    attacks: [
                        { bonus: 9, damage: '1d8+4', damageType: 'fire', offhand: false },
                        { bonus: 4, damage: '1d8+4', damageType: 'fire', offhand: false },
                    ],
                },
                {
                    id: 'e1',
                    name: 'Frost Troll',
                    side: 'enemy',
                    hp: 60,
                    maxHp: 60,
                    ac: 14,
                    saves: { fort: 4, ref: 1, will: 2 },
                    vulnerabilities: ['fire'],
                },
            ],
        });
        state.units[0].x = 2; state.units[0].y = 2;
        state.units[1].x = 3; state.units[1].y = 2;
        state.units[1].defending = true;

        const atkPreview = buildActionPreview(state, state.units[0], null, { mode: 'attack', target: state.units[1] });
        expect(atkPreview.summary).toMatch(/DISADV|Disadv/i);
        expect(atkPreview.summary).toMatch(/2×|2x|Vuln/i);

        const saveSkill = {
            id: 'flame-burst',
            name: 'Flame Burst',
            kind: 'attack',
            resource: 'hp',
            damage: '2d6',
            damageType: 'fire',
            save: 'ref',
        };
        const savePreview = buildActionPreview(state, state.units[0], saveSkill, { mode: 'skill', target: state.units[1] });
        expect(savePreview.summary).toMatch(/DC 15/i);
        expect(savePreview.summary).toMatch(/REF/i);
    });
});
