import { describe, expect, it } from 'vitest';
import {
    applyAction,
    applyOpeningAction,
    applySpecialEffects,
    applySurprise,
    beginDeployment,
    beginRound,
    buildAgentGameState,
    buildOutcomeSummary,
    checkEncounterEnd,
    chebyshev,
    completeAgentTurn,
    createEncounterState,
    createProceduralTerrain,
    decodeTerrainRows,
    deployUnit,
    endTurn,
    findPath,
    finishDeployment,
    getDeploymentCells,
    getActiveUnit,
    getEffectiveAc,
    getPendingAgentUnitIds,
    getUnitById,
    getAbilityRangeCells,
    getAreaCells,
    getAreaTargets,
    describeUnitOptions,
    hasLineOfSight,
    interpretActions,
    pathCost,
    retreatEncounter,
    resolveEffectTemplate,
    rollDice,
    serializeAgentGameState,
} from '../src/features/tactical-combat/tactical-combat-engine.js';
import { resolveGridDimensions, TC_TERRAIN } from '../src/features/tactical-combat/tactical-combat-constants.js';

const ROWS = 8;
const COLS = 8;

function openTerrain(rows = ROWS, cols = COLS) {
    return Array.from({ length: rows }, () => '.'.repeat(cols));
}

function makeState({ turnStyle = 'phase', units = null, rows = ROWS, cols = COLS } = {}) {
    const state = createEncounterState({
        seed: 1234,
        grid: { rows, cols },
        terrainRows: openTerrain(rows, cols),
        terrainTheme: 'dungeon',
        turnStyle,
        movement: 6,
        units: units || [
            { id: 'pc-1', name: 'Aria', side: 'player', maxHp: 20, hp: 20, ac: 12, attackBonus: 5, damage: '1d8+2', initiativeBonus: 5 },
            { id: 'pc-2', name: 'Borin', side: 'player', maxHp: 24, hp: 24, ac: 14, attackBonus: 4, damage: '1d10+1', initiativeBonus: 1 },
            { id: 'enemy-3', name: 'Goblin', side: 'enemy', maxHp: 8, hp: 8, ac: 10, attackBonus: 3, damage: '1d6', initiativeBonus: 0 },
        ],
    });
    const [pc1, pc2, enemy] = state.units;
    pc1.x = 1; pc1.y = 1;
    pc2.x = 1; pc2.y = 2;
    enemy.x = 3; enemy.y = 1;
    state.terrain = openTerrain(rows, cols).map(row => row.split('').map(char => ({ '.': 'floor' }[char] || 'floor')));
    return state;
}

const lowRoll = () => 0.25; // d20 = 6, d8 = 3
const midRoll = () => 0.5; // d20 = 11, d8 = 5
const highRoll = () => 0.99; // d20 = 20 (crit), d8 = 8

function makeAreaState() {
    const state = createEncounterState({
        seed: 4321,
        grid: { rows: ROWS, cols: COLS },
        terrainRows: openTerrain(),
        terrainTheme: 'dungeon',
        turnStyle: 'phase',
        movement: 6,
        units: [
            { id: 'pc-1', name: 'Aria', side: 'player', maxHp: 30, hp: 30, ac: 12, attackBonus: 20, damage: '1d6', initiativeBonus: 5 },
            { id: 'pc-2', name: 'Borin', side: 'player', maxHp: 30, hp: 30, ac: 14, attackBonus: 4, damage: '1d6', initiativeBonus: 1 },
            { id: 'enemy-1', name: 'Goblin A', side: 'enemy', maxHp: 30, hp: 30, ac: 10, attackBonus: 3, damage: '1d6', initiativeBonus: 0 },
            { id: 'enemy-2', name: 'Goblin B', side: 'enemy', maxHp: 30, hp: 30, ac: 10, attackBonus: 3, damage: '1d6', initiativeBonus: 0 },
            { id: 'enemy-3', name: 'Goblin C', side: 'enemy', maxHp: 30, hp: 30, ac: 10, attackBonus: 3, damage: '1d6', initiativeBonus: 0 },
        ],
    });
    const positions = {
        'pc-1': [1, 1],
        'pc-2': [1, 2],
        'enemy-1': [3, 1],
        'enemy-2': [3, 2],
        'enemy-3': [5, 5],
    };
    for (const unit of state.units) {
        const [x, y] = positions[unit.id];
        unit.x = x;
        unit.y = y;
        unit.skills = [];
        unit.items = [];
    }
    state.terrain = openTerrain().map(row => row.split('').map(() => 'floor'));
    return state;
}

function fireballSkill(overrides = {}) {
    return {
        id: 'fireball',
        name: 'Fireball',
        kind: 'attack',
        range: 6,
        damage: '1d6',
        resource: 'hp',
        maxUses: 2,
        uses: 2,
        area: { shape: 'burst', radius: 1, origin: 'target', friendlyFire: false },
        ...overrides,
    };
}

describe('tactical combat area effects', () => {
    it('builds bounds-safe burst cells and self-aura range cells', () => {
        const state = makeAreaState();
        const caster = getUnitById(state, 'pc-1');
        expect(getAreaCells(state, { x: 4, y: 4 }, { shape: 'burst', radius: 2 })).toHaveLength(25);
        const aura = { shape: 'burst', radius: 1, origin: 'self' };
        const range = getAbilityRangeCells(state, caster, { kind: 'attack', range: 0, area: aura });
        expect(range).toHaveLength(9);
        expect(range).toContainEqual({ x: 1, y: 1 });
        expect(range).not.toContainEqual({ x: 3, y: 3 });
    });

    it('hits every hostile in a burst once per target with one action and one use', () => {
        const state = makeAreaState();
        const caster = getUnitById(state, 'pc-1');
        const e1 = getUnitById(state, 'enemy-1');
        const e2 = getUnitById(state, 'enemy-2');
        const e3 = getUnitById(state, 'enemy-3');
        const skill = fireballSkill();
        caster.skills.push(skill);
        const result = applyAction(state, {
            type: 'skill', unitId: 'pc-1', skillId: 'fireball', targetCell: { x: 4, y: 1 },
        }, { actorSide: 'player', rng: midRoll });
        expect(result.ok).toBe(true);
        expect(e1.hp).toBeLessThan(30);
        expect(e2.hp).toBeLessThan(30);
        expect(e3.hp).toBe(30);
        expect(caster.actionUsed).toBe(true);
        expect(skill.uses).toBe(1);
        expect(result.log).toMatch(/2 targets/);
    });

    it('excludes allies by default and includes them with friendlyFire', () => {
        const safe = makeAreaState();
        const safeCaster = getUnitById(safe, 'pc-1');
        const safeAlly = getUnitById(safe, 'pc-2');
        safeAlly.x = 3;
        safeAlly.y = 3;
        safeCaster.skills.push(fireballSkill());
        const safeResult = applyAction(safe, {
            type: 'skill', unitId: 'pc-1', skillId: 'fireball', targetId: 'enemy-2',
        }, { actorSide: 'player', rng: midRoll });
        expect(safeResult.ok).toBe(true);
        expect(safeAlly.hp).toBe(30);

        const risky = makeAreaState();
        const riskyCaster = getUnitById(risky, 'pc-1');
        const riskyAlly = getUnitById(risky, 'pc-2');
        riskyAlly.x = 3;
        riskyAlly.y = 3;
        riskyCaster.skills.push(fireballSkill({ area: { shape: 'burst', radius: 1, origin: 'target', friendlyFire: true } }));
        const riskyResult = applyAction(risky, {
            type: 'skill', unitId: 'pc-1', skillId: 'fireball', targetId: 'enemy-2',
        }, { actorSide: 'player', rng: midRoll });
        expect(riskyResult.ok).toBe(true);
        expect(riskyAlly.hp).toBeLessThan(30);
    });

    it('heals every ally in a self-centered aura but not enemies', () => {
        const state = makeAreaState();
        const caster = getUnitById(state, 'pc-1');
        const ally = getUnitById(state, 'pc-2');
        const enemy = getUnitById(state, 'enemy-1');
        caster.hp = 5;
        ally.hp = 5;
        enemy.hp = 5;
        caster.skills.push({
            id: 'rally', name: 'Rallying Aura', kind: 'heal', heal: '1d8+2', range: 0,
            resource: 'hp', maxUses: 1, uses: 1,
            area: { shape: 'burst', radius: 2, origin: 'self' },
        });
        const result = applyAction(state, { type: 'skill', unitId: 'pc-1', skillId: 'rally' }, {
            actorSide: 'player', rng: midRoll,
        });
        expect(result.ok).toBe(true);
        expect(caster.hp).toBe(12);
        expect(ally.hp).toBe(12);
        expect(enemy.hp).toBe(5);
        expect(caster.actionUsed).toBe(true);
    });

    it('rejects an empty or out-of-range area without consuming resources', () => {
        const state = makeAreaState();
        const caster = getUnitById(state, 'pc-1');
        const skill = fireballSkill({ range: 3 });
        caster.skills.push(skill);
        const empty = applyAction(state, {
            type: 'skill', unitId: 'pc-1', skillId: 'fireball', targetCell: { x: 6, y: 6 },
        }, { actorSide: 'player', rng: midRoll });
        expect(empty.ok).toBe(false);
        expect(skill.uses).toBe(2);
        expect(caster.actionUsed).toBe(false);

        const far = applyAction(state, {
            type: 'skill', unitId: 'pc-1', skillId: 'fireball', targetCell: { x: 7, y: 7 },
        }, { actorSide: 'player', rng: midRoll });
        expect(far.ok).toBe(false);
        expect(far.error).toMatch(/range/i);
        expect(skill.uses).toBe(2);
    });

    it('blocks a hostile burst whose center or targets are behind a wall', () => {
        const state = makeAreaState();
        const caster = getUnitById(state, 'pc-1');
        caster.skills.push(fireballSkill());
        state.terrain[1][2] = 'wall';
        const blocked = applyAction(state, {
            type: 'skill', unitId: 'pc-1', skillId: 'fireball', targetCell: { x: 3, y: 1 },
        }, { actorSide: 'player', rng: midRoll });
        expect(blocked.ok).toBe(false);
        expect(blocked.error).toMatch(/line of sight/i);
    });

    it('heals multiple allies with an area item', () => {
        const state = makeAreaState();
        const caster = getUnitById(state, 'pc-1');
        const ally = getUnitById(state, 'pc-2');
        caster.hp = 5;
        ally.hp = 5;
        caster.items.push({
            id: 'aura-potion', name: 'Aura Potion', kind: 'heal', amount: '1d8+2', range: 6,
            maxUses: 1, uses: 1, resource: 'hp',
            area: { shape: 'burst', radius: 1, origin: 'target' },
        });
        const result = applyAction(state, {
            type: 'item', unitId: 'pc-1', itemId: 'aura-potion', targetCell: { x: 1, y: 2 },
        }, { actorSide: 'player', rng: midRoll });
        expect(result.ok).toBe(true);
        expect(caster.hp).toBeGreaterThan(5);
        expect(ally.hp).toBeGreaterThan(5);
        expect(caster.actionUsed).toBe(true);
        expect(caster.items[0].uses).toBe(0);
    });

    it('expands $target template effects once per area target', () => {
        const effects = resolveEffectTemplate([
            { type: 'damage', targetId: '$target', amount: '1d6' },
            { type: 'log', text: '$caster calls down fire.' },
        ], { casterId: 'pc-1', targetIds: ['enemy-1', 'enemy-2'] });
        expect(effects).toHaveLength(3);
        expect(effects.filter(effect => effect.type === 'damage').map(effect => effect.targetId))
            .toEqual(['enemy-1', 'enemy-2']);
        expect(effects.filter(effect => effect.type === 'log')).toHaveLength(1);
    });

    it('resolves an area opening action and then resets the actor budget', () => {
        const state = makeAreaState();
        const caster = getUnitById(state, 'pc-1');
        const e1 = getUnitById(state, 'enemy-1');
        const e2 = getUnitById(state, 'enemy-2');
        caster.skills.push(fireballSkill());
        const result = applyOpeningAction(state, {
            text: 'I cast Fireball at the goblins.',
            actorName: 'Aria',
            skillName: 'Fireball',
            targetId: 'enemy-1',
        }, { rng: midRoll });
        expect(result.ok).toBe(true);
        expect(e1.hp).toBeLessThan(30);
        expect(e2.hp).toBeLessThan(30);
        expect(caster.actionUsed).toBe(false);
        expect(caster.skills[0].uses).toBe(1);
    });

    it('exposes primary targets and affected ids for the combat agent', () => {
        const state = makeAreaState();
        const caster = getUnitById(state, 'pc-1');
        caster.skills.push(fireballSkill());
        const options = describeUnitOptions(state, caster);
        expect(options.skillTargets.fireball).toEqual(expect.arrayContaining(['enemy-1', 'enemy-2']));
        expect(options.aoeTargets.fireball['enemy-1']).toEqual(expect.arrayContaining(['enemy-1', 'enemy-2']));
        expect(options.aoeTargets.fireball['enemy-3']).toEqual(['enemy-3']);
        const payload = buildAgentGameState(state, ['enemy-3']);
        expect(payload.rules.area).toMatch(/aoeTargets/i);
        expect(payload.units.find(unit => unit.id === 'pc-1').skills[0].area).toMatchObject({ shape: 'burst', radius: 1 });
    });
});

describe('tactical combat grid & encounter construction', () => {
    it('creates deterministic procedural terrain with the requested dimensions and clear deployment lanes', () => {
        const a = createProceduralTerrain({ rows: 10, cols: 12, theme: 'forest', density: 55, seed: 42 });
        const b = createProceduralTerrain({ rows: 10, cols: 12, theme: 'forest', density: 55, seed: 42 });
        expect(a).toEqual(b);
        expect(a.rows).toBe(10);
        expect(a.cols).toBe(12);
        expect(a.terrain).toHaveLength(10);
        expect(a.terrain.every(row => row.length === 12)).toBe(true);
        for (let y = 0; y < 10; y += 1) {
            expect(TC_TERRAIN[a.terrain[y][0]].walkable).toBe(true);
            expect(TC_TERRAIN[a.terrain[y][1]].walkable).toBe(true);
            expect(TC_TERRAIN[a.terrain[y][10]].walkable).toBe(true);
            expect(TC_TERRAIN[a.terrain[y][11]].walkable).toBe(true);
        }
        expect(a.terrain.flat().every(id => TC_TERRAIN[id])).toBe(true);
    });

    it('resolves fixed, dynamic, and custom grid presets', () => {
        expect(resolveGridDimensions({ tacticalCombatGridPreset: '20x20' }, 4)).toMatchObject({ rows: 20, cols: 20, mode: '20x20' });
        const dynamic = resolveGridDimensions({ tacticalCombatGridPreset: 'dynamic' }, 12);
        expect(dynamic.rows).toBeGreaterThanOrEqual(8);
        expect(dynamic.rows).toBeLessThanOrEqual(24);
        expect(dynamic.rows).toBe(dynamic.cols);
        expect(resolveGridDimensions({ tacticalCombatGridPreset: 'custom', tacticalCombatGridRows: 9, tacticalCombatGridCols: 13 }, 4))
            .toEqual({ rows: 9, cols: 13, mode: 'custom' });
        expect(resolveGridDimensions({ tacticalCombatGridPreset: 'custom' }, 4)).toEqual({ rows: 15, cols: 15, mode: 'custom' });
    });

    it('decodes agent terrain rows and rejects bad dimensions', () => {
        const decoded = decodeTerrainRows(['..o.', '###.', '....'], 3, 4);
        expect(decoded?.terrain[0]).toEqual(['floor', 'floor', 'cover', 'floor']);
        expect(decoded?.terrain[1]).toEqual(['wall', 'wall', 'wall', 'floor']);
        expect(decodeTerrainRows(['..'], 3, 4)).toBeNull();
        expect(decodeTerrainRows(['...', '..'], 2, 3)).toBeNull();
    });

    it('places every combatant on a distinct walkable cell and rolls initiative', () => {
        const state = createEncounterState({
            seed: 5,
            grid: { rows: 10, cols: 10 },
            terrainRows: openTerrain(10, 10),
            turnStyle: 'initiative',
            units: [
                { name: 'A', side: 'player', maxHp: 10, hp: 10, ac: 12, attackBonus: 3, damage: '1d6' },
                { name: 'B', side: 'player', maxHp: 10, hp: 10, ac: 12, attackBonus: 3, damage: '1d6' },
                { name: 'C', side: 'enemy', maxHp: 10, hp: 10, ac: 12, attackBonus: 3, damage: '1d6' },
                { name: 'D', side: 'ally', maxHp: 10, hp: 10, ac: 12, attackBonus: 3, damage: '1d6' },
            ],
        });
        const cells = new Set(state.units.map(unit => `${unit.x},${unit.y}`));
        expect(cells.size).toBe(4);
        expect(state.units.every(unit => TC_TERRAIN[state.terrain[unit.y][unit.x]].walkable)).toBe(true);
        expect(state.initiativeOrder).toHaveLength(4);
        expect(state.units.map(unit => unit.glyph)).toEqual(['A', 'B', 'C', 'D']);
        expect(state.round).toBe(1);
        expect(state.status).toBe('active');
    });

    it('uses agent-authored terrain when dimensions match', () => {
        const state = createEncounterState({
            seed: 1,
            grid: { rows: 6, cols: 6 },
            terrainRows: openTerrain(6, 6).map((row, index) => index === 2 ? '..##..' : row),
            units: [
                { name: 'A', side: 'player', maxHp: 10, hp: 10, ac: 12, attackBonus: 3, damage: '1d6' },
                { name: 'C', side: 'enemy', maxHp: 10, hp: 10, ac: 12, attackBonus: 3, damage: '1d6' },
            ],
        });
        expect(state.terrain[2][2]).toBe('wall');
        expect(state.terrain[2][3]).toBe('wall');
    });
});

describe('tactical combat movement & actions', () => {
    it('moves along a legal path and spends movement', () => {
        const state = makeState();
        const unit = getUnitById(state, 'pc-1');
        const result = applyAction(state, { type: 'move', unitId: 'pc-1', to: { x: 2, y: 1 } }, { actorSide: 'player', rng: midRoll });
        expect(result.ok).toBe(true);
        expect(unit.x).toBe(2);
        expect(unit.y).toBe(1);
        expect(unit.movementUsed).toBe(1);
        expect(unit.movementUsed).toBeLessThanOrEqual(unit.speed);
    });

    it('allows moving onto a tile occupied by a defeated combatant', () => {
        const state = makeState();
        const enemy = getUnitById(state, 'enemy-3');
        enemy.x = 2;
        enemy.y = 1;
        enemy.hp = 0;
        enemy.defeated = true;
        const unit = getUnitById(state, 'pc-1');
        const result = applyAction(state, { type: 'move', unitId: 'pc-1', to: { x: 2, y: 1 } }, { actorSide: 'player', rng: midRoll });
        expect(result.ok).toBe(true);
        expect(unit.x).toBe(2);
        expect(unit.y).toBe(1);
    });

    it('rejects walls, water, occupied cells, and over-budget moves', () => {
        const state = makeState();
        state.terrain[1][2] = 'wall';
        expect(applyAction(state, { type: 'move', unitId: 'pc-1', to: { x: 2, y: 1 } }, { actorSide: 'player' }).ok).toBe(false);
        state.terrain[1][2] = 'water';
        expect(applyAction(state, { type: 'move', unitId: 'pc-1', to: { x: 2, y: 1 } }, { actorSide: 'player' }).ok).toBe(false);
        state.terrain[1][2] = 'floor';
        expect(applyAction(state, { type: 'move', unitId: 'pc-1', to: { x: 1, y: 2 } }, { actorSide: 'player' }).ok).toBe(false);
        const unit = getUnitById(state, 'pc-1');
        unit.speed = 4;
        const far = applyAction(state, { type: 'move', unitId: 'pc-1', to: { x: 7, y: 7 } }, { actorSide: 'player' });
        expect(far.ok).toBe(false);
        expect(far.error).toMatch(/movement|path|unreachable|Not enough/i);
    });

    it('charges two movement for difficult terrain and one for diagonals', () => {
        const state = makeState();
        state.terrain[1][2] = 'rubble';
        const unit = getUnitById(state, 'pc-1');
        const path = findPath(state, unit, { x: 2, y: 1 });
        expect(path).toEqual([{ x: 2, y: 1 }]);
        expect(pathCost(state, path)).toBe(2);
        const diagonal = findPath(state, unit, { x: 2, y: 2 });
        expect(pathCost(state, diagonal)).toBe(1);
    });

    it('resolves a hit, a miss, and a critical hit with the injected RNG', () => {
        const state = makeState();
        state.units[0].attackBonus = 20;
        state.units[2].x = 2;
        state.units[2].y = 1;
        state.units[2].ac = 10;
        state.units[2].maxHp = 100;
        state.units[2].hp = 100;
        const hit = applyAction(state, { type: 'attack', unitId: 'pc-1', targetId: 'enemy-3' }, { actorSide: 'player', rng: midRoll });
        expect(hit.ok).toBe(true);
        expect(state.units[2].hp).toBeLessThan(100);
        expect(state.units[0].actionUsed).toBe(true);

        const missState = makeState();
        missState.units[2].x = 2;
        missState.units[2].y = 1;
        missState.units[2].ac = 30;
        const miss = applyAction(missState, { type: 'attack', unitId: 'pc-1', targetId: 'enemy-3' }, { actorSide: 'player', rng: lowRoll });
        expect(miss.ok).toBe(true);
        expect(missState.units[2].hp).toBe(8);

        const critState = makeState();
        critState.units[0].attackBonus = 20;
        critState.units[2].x = 2;
        critState.units[2].y = 1;
        critState.units[2].maxHp = 100;
        critState.units[2].hp = 100;
        critState.units[2].ac = 10;
        applyAction(critState, { type: 'attack', unitId: 'pc-1', targetId: 'enemy-3' }, { actorSide: 'player', rng: highRoll });
        // 1d8+2 = 10, critical extra dice = 8 → 18.
        expect(critState.units[2].hp).toBe(82);
    });

    it('enforces range and line of sight', () => {
        const state = makeState();
        state.units[2].x = 5;
        state.units[2].y = 1;
        expect(applyAction(state, { type: 'attack', unitId: 'pc-1', targetId: 'enemy-3' }, { actorSide: 'player' }).ok).toBe(false);

        const ranged = makeState();
        ranged.units[0].attackRange = 6;
        ranged.units[2].x = 5;
        ranged.units[2].y = 1;
        ranged.terrain[1][3] = 'wall';
        const blocked = applyAction(ranged, { type: 'attack', unitId: 'pc-1', targetId: 'enemy-3' }, { actorSide: 'player' });
        expect(blocked.ok).toBe(false);
        expect(blocked.error).toMatch(/line of sight/i);
    });

    it('heals with skills and items and consumes the right resources', () => {
        const state = makeState();
        const unit = getUnitById(state, 'pc-1');
        unit.hp = 5;
        unit.skills.push({
            id: 'second-wind', name: 'Second Wind', kind: 'heal', heal: '1d8+2', range: 0,
            target: 'self', maxUses: 1, uses: 1, bonusAction: true,
        });
        unit.items.push({ id: 'potion', name: 'Potion', kind: 'heal', amount: '2d4+2', maxUses: 2, uses: 2, range: 0 });
        const healed = applyAction(state, { type: 'skill', unitId: 'pc-1', skillId: 'second-wind', targetId: 'pc-1' }, { actorSide: 'player', rng: midRoll });
        expect(healed.ok).toBe(true);
        expect(unit.hp).toBe(12); // 5 + (5 + 2)
        expect(unit.bonusUsed).toBe(true);
        expect(unit.actionUsed).toBe(false);
        expect(unit.skills[0].uses).toBe(0);

        const itemHeal = applyAction(state, { type: 'item', unitId: 'pc-1', itemId: 'potion', targetId: 'pc-1' }, { actorSide: 'player', rng: midRoll });
        expect(itemHeal.ok).toBe(true);
        expect(unit.hp).toBe(20); // 12 + (3+3+2)
        expect(unit.actionUsed).toBe(true);
        expect(unit.items[0].uses).toBe(1);
    });

    it('applies defend incoming attack Disadvantage, +2 Reflex save, and status expiry', () => {
        const state = makeState();
        const unit = getUnitById(state, 'pc-1');
        const before = getEffectiveAc(state, unit);
        expect(applyAction(state, { type: 'defend', unitId: 'pc-1' }, { actorSide: 'player' }).ok).toBe(true);
        expect(getEffectiveAc(state, unit)).toBe(before);
        expect(unit.defending).toBe(true);
        expect(unit.statuses.some(s => s.id === 'defending' && s.incomingAttackDisadvantage === true && s.refSaveBonus === 2)).toBe(true);
        expect(unit.actionUsed).toBe(true);
        // Beginning a new round expires the 1-round status.
        beginRound(state, midRoll);
        expect(unit.statuses.some(s => s.id === 'defending')).toBe(false);
    });

    it('rejects disabled catalog actions and unowned units', () => {
        const state = makeState();
        state.actionCatalog = state.actionCatalog.map(entry => entry.type === 'wait' ? { ...entry, enabled: false } : entry);
        const disabled = applyAction(state, { type: 'wait', unitId: 'pc-1' }, { actorSide: 'player' });
        expect(disabled.ok).toBe(false);
        expect(disabled.error).toMatch(/disabled/i);

        const wrongSide = applyAction(state, { type: 'wait', unitId: 'enemy-3' }, { actorSide: 'player' });
        expect(wrongSide.ok).toBe(false);
    });

    it('applies resolved special effects (damage, terrain, summon) and consumes the ability', () => {
        const state = makeState();
        const caster = getUnitById(state, 'pc-1');
        caster.skills.push({
            id: 'dragon-vein', name: 'Dragon Vein Manipulation', kind: 'special',
            description: 'Alter terrain and call a water pillar.', range: 6, maxUses: 1, uses: 1,
        });
        const beforeHp = state.units[2].hp;
        const result = applySpecialEffects(state, [
            { type: 'damage', targetId: 'enemy-3', amount: '1d6+1' },
            { type: 'terrain', terrain: 'water', cells: [{ x: 4, y: 4 }, { x: 5, y: 4 }] },
            { type: 'summon', name: 'Water Pillar', maxHp: 12, ac: 13, attackBonus: 4, damage: '1d8', attackRange: 6 },
        ], { casterId: 'pc-1', skillId: 'dragon-vein', log: 'Dragon Vein Manipulation' });
        expect(result.ok).toBe(true);
        expect(state.units[2].hp).toBeLessThan(beforeHp);
        expect(state.terrain[4][4]).toBe('water');
        expect(state.terrain[4][5]).toBe('water');
        expect(state.units).toHaveLength(4);
        const summon = state.units[3];
        expect(summon.name).toBe('Water Pillar');
        expect(summon.side).toBe('player');
        expect(summon.doneForRound).toBe(true);
        expect(caster.skills.find(skill => skill.id === 'dragon-vein').uses).toBe(0);
        expect(caster.actionUsed).toBe(true);
    });

    it('does not consume a special ability when no effect is legal', () => {
        const state = makeState();
        const caster = getUnitById(state, 'pc-1');
        caster.skills.push({ id: 'bad-special', name: 'Bad Special', kind: 'special', maxUses: 1, uses: 1, range: 6 });
        const result = applySpecialEffects(state, [
            { type: 'damage', targetId: 'missing', amount: '1d6' },
            { type: 'terrain', terrain: 'not-terrain', cells: [{ x: 4, y: 4 }] },
        ], { casterId: 'pc-1', skillId: 'bad-special' });
        expect(result.ok).toBe(false);
        expect(caster.skills.find(skill => skill.id === 'bad-special').uses).toBe(1);
        expect(caster.actionUsed).toBe(false);
    });

    it('cures statuses with a resolved special item effect', () => {
        const state = makeState();
        const caster = getUnitById(state, 'pc-1');
        caster.statuses = [{ id: 'cursed', label: 'Cursed', rounds: 3, acBonus: -1, attackBonus: -1, damage: '' }];
        caster.items.push({ id: 'restoration-vial', name: 'Restoration Vial', kind: 'special', maxUses: 1, uses: 1, range: 6 });
        const result = applySpecialEffects(state, [{ type: 'cure', targetId: 'pc-1' }], {
            casterId: 'pc-1',
            itemId: 'restoration-vial',
            label: 'Restoration Vial',
        });
        expect(result.ok).toBe(true);
        expect(caster.statuses).toHaveLength(0);
        expect(caster.items.find(item => item.id === 'restoration-vial').uses).toBe(0);
        expect(caster.actionUsed).toBe(true);
    });

    it('interprets an action list, stops on end, and rejects units outside the allow-list', () => {
        const state = makeState();
        state.units[2].hp = 1;
        state.units[2].maxHp = 1;
        state.units[0].attackBonus = 20;
        const result = interpretActions(state, [
            { type: 'attack', unitId: 'pc-1', targetId: 'enemy-3' },
            { type: 'wait', unitId: 'pc-1' },
            { type: 'wait', unitId: 'enemy-3' },
        ], { unitIds: ['enemy-3'], actorSide: 'agent', rng: midRoll, source: 'agent' });
        expect(result.rejected.length).toBeGreaterThan(0);
        expect(result.rejected[0].error).toMatch(/not in the units-to-move/i);
        expect(state.status).toBe('active');

        state.units[2].hp = 1;
        state.units[2].x = 2;
        state.units[2].y = 1;
        const victory = applyAction(state, { type: 'attack', unitId: 'pc-1', targetId: 'enemy-3' }, { actorSide: 'player', rng: midRoll });
        expect(victory.ok).toBe(true);
        expect(state.status).toBe('victory');
        expect(state.outcome.label).toBe('Victory');
        expect(checkEncounterEnd(state)).toBe(true);
    });
});

describe('tactical combat opening actions', () => {
    it('resolves a declared opening attack before normal turn budgets', () => {
        const state = makeState();
        const enemy = getUnitById(state, 'enemy-3');
        enemy.x = 7;
        enemy.y = 7;
        const result = applyOpeningAction(state, {
            text: 'Aria looses an arrow at the Goblin',
            targetName: 'Goblin',
        }, { rng: midRoll });
        expect(result.ok).toBe(true);
        expect(enemy.hp).toBeLessThan(enemy.maxHp);
        expect(getUnitById(state, 'pc-1').actionUsed).toBe(false);
        expect(state.opening.resolved).toBe(true);
    });

    it('can mark surprise without an opening action', () => {
        const state = makeState();
        expect(applySurprise(state, 'player')).toBe(true);
        expect(state.surprise.remaining).toBe(1);
        expect(state.units.find(unit => unit.side === 'enemy').surprised).toBe(true);
        expect(applySurprise(state, 'player')).toBe(true);
    });

    it('advances past a surprised opening unit in initiative mode', () => {
        const state = makeState({ turnStyle: 'initiative' });
        state.initiativeOrder = ['enemy-3', 'pc-1', 'pc-2'];
        state.turnIndex = 0;
        state.phase = 'enemy';
        expect(applySurprise(state, 'player')).toBe(true);
        expect(state.phase).toBe('player');
        expect(getActiveUnit(state)?.id).toBe('pc-1');
    });

    it('marks ambushes as a surprise round and defers special abilities', () => {
        const state = makeState();
        const aria = getUnitById(state, 'pc-1');
        aria.skills = [{
            id: 'skill-fireball',
            name: 'Fireball',
            kind: 'special',
            uses: 1,
            maxUses: 1,
            range: 6,
            description: 'A burst of fire.',
        }];
        const result = applyOpeningAction(state, {
            text: 'Aria casts Fireball at the Goblin',
            targetName: 'Goblin',
            surprise: true,
        }, { rng: midRoll });
        expect(result.requiresAgent).toBe(true);
        expect(state.opening.requiresAgent).toBe(true);
        expect(state.surprise.remaining).toBe(1);
        expect(getUnitById(state, 'enemy-3').surprised).toBe(true);
    });
});

describe('tactical combat deployment', () => {
    it('allows player units to reposition only inside the deployment lane', () => {
        const state = makeState();
        expect(beginDeployment(state, { columns: 3 })).toBe(true);
        expect(state.deployment.active).toBe(true);
        expect(getDeploymentCells(state).every(cell => cell.x <= 2)).toBe(true);
        const aria = getUnitById(state, 'pc-1');
        expect(deployUnit(state, aria.id, 2, 4).ok).toBe(true);
        expect(aria.x).toBe(2);
        expect(aria.y).toBe(4);
        expect(deployUnit(state, aria.id, 5, 4).ok).toBe(false);
        expect(deployUnit(state, getUnitById(state, 'enemy-3').id, 1, 1).ok).toBe(false);
    });

    it('blocks actions during deployment and starts the battle afterward', () => {
        const state = makeState();
        beginDeployment(state);
        expect(applyAction(state, { type: 'defend', unitId: 'pc-1' }, { actorSide: 'player' }).ok).toBe(false);
        expect(finishDeployment(state)).toBe(true);
        expect(state.deployment.active).toBe(false);
        expect(state.phase).toBe('player');
        expect(applyAction(state, { type: 'defend', unitId: 'pc-1' }, { actorSide: 'player' }).ok).toBe(true);
    });
});

describe('tactical combat turn flow & outcomes', () => {
    it('runs a phased round: player phase, enemy phase, then a fresh player round', () => {
        const state = makeState();
        const unit = getUnitById(state, 'pc-1');
        applyAction(state, { type: 'move', unitId: 'pc-1', to: { x: 2, y: 1 } }, { actorSide: 'player', rng: midRoll });
        const enemyTurn = endTurn(state, midRoll);
        expect(enemyTurn.phase).toBe('enemy');
        expect(enemyTurn.agentUnitIds).toEqual(['enemy-3']);
        expect(getPendingAgentUnitIds(state)).toEqual(['enemy-3']);

        const acted = interpretActions(state, [{ type: 'wait', unitId: 'enemy-3' }], {
            unitIds: enemyTurn.agentUnitIds,
            actorSide: 'agent',
            source: 'agent',
            rng: midRoll,
        });
        expect(acted.applied).toHaveLength(1);
        const completed = completeAgentTurn(state, midRoll);
        expect(completed.phase).toBe('player');
        expect(state.round).toBe(2);
        expect(unit.movementUsed).toBe(0);
        expect(unit.actionUsed).toBe(false);
    });

    it('runs initiative batches and advances past consecutive agent units', () => {
        const state = makeState({ turnStyle: 'initiative' });
        state.initiativeOrder = ['pc-1', 'enemy-3', 'pc-2'];
        state.turnIndex = 0;
        state.phase = 'player';
        const first = endTurn(state, midRoll);
        expect(first.agentUnitIds).toEqual(['enemy-3']);
        interpretActions(state, [{ type: 'wait', unitId: 'enemy-3' }], {
            unitIds: ['enemy-3'], actorSide: 'agent', source: 'agent', rng: midRoll,
        });
        const completed = completeAgentTurn(state, midRoll);
        expect(completed.agentUnitIds).toEqual([]);
        expect(state.phase).toBe('player');
        expect(getActiveUnit(state)?.id).toBe('pc-2');
        const wrapped = endTurn(state, midRoll);
        expect(wrapped.roundAdvanced).toBe(true);
        expect(state.round).toBe(2);
        expect(state.phase).toBe('player');
        expect(getActiveUnit(state)?.id).toBe('pc-1');
    });

    it('returns victory when the last enemy falls and defeat when the party falls', () => {
        const state = makeState();
        state.units.filter(unit => unit.side === 'enemy').forEach(unit => { unit.hp = 0; unit.defeated = true; });
        expect(checkEncounterEnd(state)).toBe(true);
        expect(state.status).toBe('victory');
        expect(buildOutcomeSummary(state).survivors).toHaveLength(2);

        const defeatState = makeState();
        defeatState.units.filter(unit => unit.side === 'player').forEach(unit => { unit.hp = 0; unit.defeated = true; });
        expect(checkEncounterEnd(defeatState)).toBe(true);
        expect(defeatState.status).toBe('defeat');
    });

    it('skips the first enemy phase when the party has surprise', () => {
        const state = makeState();
        state.surprise = { remaining: 1, side: 'player' };
        state.units.filter(unit => unit.side === 'enemy').forEach(unit => { unit.surprised = true; });
        const result = endTurn(state, midRoll);
        expect(result.agentUnitIds).toEqual([]);
        expect(state.round).toBe(2);
        expect(state.phase).toBe('player');
        expect(state.surprise).toBeNull();
        expect(state.units.find(unit => unit.side === 'enemy').surprised).toBe(false);
    });

    it('reports surviving enemies, final units, and highlights in the outcome', () => {
        const state = makeState();
        state.log.push({ type: 'defeat', text: 'Goblin is defeated.', round: 1 });
        const summary = buildOutcomeSummary(state);
        expect(summary.enemySurvivors).toHaveLength(1);
        expect(summary.enemySurvivors[0].name).toBe('Goblin');
        expect(summary.finalUnits).toHaveLength(state.units.length);
        expect(summary.highlights).toContain('Goblin is defeated.');
    });

    it('supports player retreat', () => {
        const state = makeState();
        expect(retreatEncounter(state)).toBe(true);
        expect(state.status).toBe('retreat');
        expect(state.outcome.label).toBe('Retreat');
        expect(state.units.filter(unit => unit.side === 'player').every(unit => unit.fled)).toBe(true);
    });

    it('builds a compact agent state with grid, terrain, units, reachable cells, and legal targets', () => {
        const state = makeState();
        getUnitById(state, 'enemy-3').x = 2;
        getUnitById(state, 'enemy-3').y = 1;
        const payload = buildAgentGameState(state, ['enemy-3']);
        expect(payload.format).toBe('multihog-tactical-combat');
        expect(payload.grid.rows).toBe(8);
        expect(payload.grid.terrain).toHaveLength(8);
        expect(payload.grid.terrain[0]).toHaveLength(8);
        expect(payload.units).toHaveLength(3);
        expect(payload.unitsToMove).toHaveLength(1);
        expect(payload.unitsToMove[0].unitId).toBe('enemy-3');
        expect(Array.isArray(payload.unitsToMove[0].reachableCells[0])).toBe(true);
        expect(payload.unitsToMove[0].attackTargets).toContain('pc-1');
        expect(payload.activationOrder).toEqual(['enemy-3']);
        expect(payload.rules.actionTypes).toContain('attack');
        const serialized = serializeAgentGameState(state, ['enemy-3']);
        expect(() => JSON.parse(serialized)).not.toThrow();
    });
});

describe('tactical combat geometry & dice', () => {
    it('computes distance, paths, and wall line of sight', () => {
        const state = makeState();
        expect(chebyshev({ x: 1, y: 1 }, { x: 4, y: 4 })).toBe(3);
        expect(hasLineOfSight(state, { x: 1, y: 1 }, { x: 4, y: 1 })).toBe(true);
        state.terrain[1][2] = 'wall';
        expect(hasLineOfSight(state, { x: 1, y: 1 }, { x: 4, y: 1 })).toBe(false);
    });

    it('parses dice expressions safely', () => {
        expect(rollDice('1d8+3', midRoll).total).toBe(8);
        expect(rollDice('2d6', midRoll).total).toBe(8);
        expect(rollDice('7', midRoll).total).toBe(7);
        expect(rollDice('not dice', midRoll).total).toBe(0);
    });

    it('persists RNG progress through the encounter roll counter', () => {
        const state = makeState();
        const first = state.rollCount;
        state.units[2].x = 2;
        state.units[2].y = 1;
        applyAction(state, { type: 'attack', unitId: 'pc-1', targetId: 'enemy-3' }, { actorSide: 'player' });
        expect(state.rollCount).toBeGreaterThan(first);
        const exported = buildAgentGameState(state, []);
        expect(exported.version).toBeGreaterThanOrEqual(1);
    });
});

describe('tactical combat resource accounting', () => {
    function combatState(units) {
        const state = createEncounterState({
            seed: 99,
            grid: { rows: 8, cols: 8 },
            terrainRows: openTerrain(),
            turnStyle: 'phase',
            units,
        });
        state.terrain = openTerrain().map(row => row.split('').map(() => 'floor'));
        return state;
    }

    function resourceState() {
        return combatState([
            {
                id: 'pc-1', name: 'Aria', side: 'player', maxHp: 30, hp: 30, ac: 12,
                attackBonus: 5, damage: '1d6', initiativeBonus: 5,
                spellAttackBonus: 10,
                skills: [
                    { id: 'missile', name: 'Magic Missile', kind: 'attack', spell: true, slotLevel: 1, slotKey: 'spell-1', damage: '1d4+1', range: 6, uses: 2, maxUses: 2 },
                    { id: 'shield', name: 'Shield', kind: 'buff', spell: true, slotLevel: 1, slotKey: 'spell-1', target: 'self', rounds: 1, acBonus: 5, range: 0, uses: 2, maxUses: 2 },
                ],
            },
            { id: 'enemy-3', name: 'Goblin', side: 'enemy', maxHp: 40, hp: 40, ac: 10, attackBonus: 3, damage: '1d6', initiativeBonus: 0 },
        ]);
    }

    it('consumes one shared spell-slot pool instead of one pool per spell', () => {
        const state = resourceState();
        const aria = getUnitById(state, 'pc-1');
        const goblin = getUnitById(state, 'enemy-3');
        aria.x = 1; aria.y = 1;
        goblin.x = 2; goblin.y = 1;
        expect(aria.spellSlots['spell-1']).toEqual({ current: 2, max: 2 });

        const first = applyAction(state, { type: 'skill', unitId: aria.id, skillId: 'missile', targetId: goblin.id }, { actorSide: 'player', rng: midRoll });
        expect(first.ok).toBe(true);
        expect(aria.spellSlots['spell-1'].current).toBe(1);
        expect(aria.skills.map(skill => skill.uses)).toEqual([1, 1]);

        aria.actionUsed = false;
        const second = applyAction(state, { type: 'skill', unitId: aria.id, skillId: 'shield' }, { actorSide: 'player', rng: midRoll });
        expect(second.ok).toBe(true);
        expect(aria.spellSlots['spell-1'].current).toBe(0);
        expect(aria.skills.map(skill => skill.uses)).toEqual([0, 0]);

        aria.actionUsed = false;
        const third = applyAction(state, { type: 'skill', unitId: aria.id, skillId: 'missile', targetId: goblin.id }, { actorSide: 'player', rng: midRoll });
        expect(third.ok).toBe(false);
        expect(third.error).toMatch(/no uses left/i);
    });

    it('allows at-will abilities to be used repeatedly', () => {
        const state = combatState([
            { id: 'pc-1', name: 'Aria', side: 'player', maxHp: 30, hp: 30, ac: 12, attackBonus: 20, damage: '1d6', initiativeBonus: 5,
                skills: [{ id: 'cantrip', name: 'Fire Bolt', kind: 'attack', spell: true, unlimited: true, damage: '1d10', range: 6 }] },
            { id: 'enemy-3', name: 'Goblin', side: 'enemy', maxHp: 100, hp: 100, ac: 5, attackBonus: 3, damage: '1d6' },
        ]);
        const aria = getUnitById(state, 'pc-1');
        const goblin = getUnitById(state, 'enemy-3');
        aria.x = 1; aria.y = 1;
        goblin.x = 2; goblin.y = 1;
        for (let i = 0; i < 3; i += 1) {
            aria.actionUsed = false;
            const result = applyAction(state, { type: 'skill', unitId: aria.id, skillId: 'cantrip', targetId: goblin.id }, { actorSide: 'player', rng: midRoll });
            expect(result.ok).toBe(true);
        }
        expect(aria.skills[0].uses).toBe(0);
        expect(aria.skills[0].unlimited).toBe(true);
    });

    it('uses Spell Atk for spell attacks when the sheet provides it', () => {
        const state = resourceState();
        const aria = getUnitById(state, 'pc-1');
        const goblin = getUnitById(state, 'enemy-3');
        aria.x = 1; aria.y = 1;
        goblin.x = 2; goblin.y = 1;
        goblin.ac = 15; // d20(6) + Spell Atk(10) hits; weapon attack(+5) would miss.
        const result = applyAction(state, { type: 'skill', unitId: aria.id, skillId: 'missile', targetId: goblin.id }, { actorSide: 'player', rng: lowRoll });
        expect(result.ok).toBe(true);
        expect(goblin.hp).toBeLessThan(goblin.maxHp);
    });

    it('falls back to the normal attack bonus when no Spell Atk is listed', () => {
        const state = combatState([
            { id: 'pc-1', name: 'Aria', side: 'player', maxHp: 30, hp: 30, ac: 12, attackBonus: 10, damage: '1d6', initiativeBonus: 5,
                skills: [{ id: 'bolt', name: 'Arcane Bolt', kind: 'attack', spell: true, damage: '1d6', range: 6, uses: 1, maxUses: 1 }] },
            { id: 'enemy-3', name: 'Goblin', side: 'enemy', maxHp: 20, hp: 20, ac: 15, attackBonus: 3, damage: '1d6' },
        ]);
        const aria = getUnitById(state, 'pc-1');
        const goblin = getUnitById(state, 'enemy-3');
        aria.x = 1; aria.y = 1;
        goblin.x = 2; goblin.y = 1;
        expect(aria.spellAttackBonus).toBeNull();
        const result = applyAction(state, { type: 'skill', unitId: aria.id, skillId: 'bolt', targetId: goblin.id }, { actorSide: 'player', rng: lowRoll });
        expect(result.ok).toBe(true);
        expect(goblin.hp).toBeLessThan(goblin.maxHp);
    });

    it('stops applying special effects once the encounter has ended', () => {
        const state = combatState([
            { id: 'pc-1', name: 'Aria', side: 'player', maxHp: 30, hp: 20, ac: 12, attackBonus: 5, damage: '1d6',
                skills: [{ id: 'dread', name: 'Dread', kind: 'special', range: 6, uses: 1, maxUses: 1 }] },
            { id: 'enemy-3', name: 'Goblin', side: 'enemy', maxHp: 10, hp: 1, ac: 10, attackBonus: 3, damage: '1d6' },
        ]);
        const aria = getUnitById(state, 'pc-1');
        const goblin = getUnitById(state, 'enemy-3');
        aria.x = 1; aria.y = 1;
        goblin.x = 2; goblin.y = 1;
        const beforeHp = aria.hp;
        const result = applySpecialEffects(state, [
            { type: 'damage', targetId: goblin.id, amount: '10', resource: 'hp' },
            { type: 'heal', targetId: aria.id, amount: '10', resource: 'hp' },
        ], { casterId: aria.id, skillId: 'dread' });
        expect(state.status).not.toBe('active');
        expect(result.applied).toHaveLength(1);
        expect(result.rejected.join(' ')).toMatch(/encounter ended/i);
        expect(aria.hp).toBe(beforeHp);
    });
});
