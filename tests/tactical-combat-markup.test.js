import { describe, expect, it } from 'vitest';
import { buildCellMarkup, buildTacticalCombatMarkup, escapeHtml } from '../src/features/tactical-combat/tactical-combat-markup.js';
import {
    beginDeployment,
    createEncounterState,
    getUnitById,
    retreatEncounter,
} from '../src/features/tactical-combat/tactical-combat-engine.js';
import { TC_TERRAIN, TC_TERRAIN_KEYS } from '../src/features/tactical-combat/tactical-combat-constants.js';

function makeState() {
    const state = createEncounterState({
        seed: 21,
        grid: { rows: 10, cols: 10 },
        terrainRows: Array.from({ length: 10 }, (_, y) => (y === 3 ? '..##..oo..' : '..........')),
        terrainTheme: 'dungeon',
        turnStyle: 'phase',
        movement: 6,
        units: [
            { id: 'pc-1', name: 'Aria', side: 'player', maxHp: 30, hp: 22, ac: 15, attackBonus: 5, damage: '1d8+3', initiativeBonus: 3, items: [{ id: 'potion', name: 'Potion', kind: 'heal', amount: '2d4+2', uses: 2, maxUses: 2, range: 0 }], skills: [{ id: 'firebolt', name: 'Firebolt', kind: 'attack', range: 6, damage: '1d10', uses: 3, maxUses: 3 }], inventory: [{ name: 'Yato +1', description: '1d8+1 Slashing', equipped: true, rarity: 'Legendary' }, { name: 'Restoration Vial', description: 'Clears curses and maladies', equipped: false, rarity: 'Uncommon' }] },
            { id: 'pc-2', name: 'Borin', side: 'player', maxHp: 40, hp: 40, ac: 17, attackBonus: 4, damage: '1d10+2', initiativeBonus: 1 },
            { id: 'enemy-3', name: 'Goblin Archer', side: 'enemy', maxHp: 12, hp: 12, ac: 13, attackBonus: 5, damage: '1d6+2', attackRange: 6 },
        ],
    });
    state.units[0].x = 1;
    state.units[0].y = 1;
    state.units[1].x = 1;
    state.units[1].y = 2;
    state.units[2].x = 8;
    state.units[2].y = 1;
    return state;
}

describe('tactical combat markup', () => {
    it('renders a preparing screen while the encounter architect is working', () => {
        const state = makeState();
        state.preparing = { active: true, startedAt: Date.now() };
        const html = buildTacticalCombatMarkup(state, {});
        expect(html).toContain('Designing the encounter');
        expect(html).toContain('data-tc-action="use-fallback"');
        expect(html).not.toContain('rt-tc-grid');
    });

    it('renders a deployment bar with a Start battle action and hides combat actions', () => {
        const state = makeState();
        beginDeployment(state, { columns: 3 });
        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1', mode: 'deploy' });
        expect(html).toContain('Deployment');
        expect(html).toContain('data-tc-action="start-battle"');
        expect(html).not.toContain('data-tc-action="end-turn"');
        expect(html).not.toContain('data-tc-action="mode-attack"');
        expect(html).toContain('Deployment: select a player unit');
    });

    it('renders a centered empty state with start/settings actions', () => {
        const html = buildTacticalCombatMarkup(null, { error: 'No encounter.' });
        expect(html).toContain('rt-tc-empty');
        expect(html).toContain('No encounter on the board');
        expect(html).toContain('data-tc-action="start"');
        expect(html).toContain('data-tc-action="settings"');
        expect(html).toContain('No encounter.');
    });

    it('renders every grid cell, terrain glyph, token, and the full legend', () => {
        const state = makeState();
        const html = buildTacticalCombatMarkup(state, {
            selectedUnitId: 'pc-1',
            mode: 'move',
            reachableCells: new Set(['2,1', '2,2']),
            targetCells: new Set(),
        });
        expect(html.match(/data-tc-cell=/g)).toHaveLength(100);
        expect(html).toContain('rt-tc-grid');
        expect(html).toContain('Aria');
        expect(html).toContain('Borin');
        expect(html).toContain('Goblin Archer');
        expect(html).toContain('rt-tc-token');
        expect(html).toContain('is-reachable');
        expect(html).toContain('data-tc-select-unit="pc-1"');
        expect(html).toContain('Round 1');
        expect(html).toContain('Player Phase');
        expect(html).toContain('Terrain key');
        for (const key of TC_TERRAIN_KEYS) {
            expect(html).toContain(TC_TERRAIN_KEYS.includes(key) ? TC_TERRAIN[key].label : key);
        }
        expect(html).toContain('rt-tc-terrain-wall');
        expect(html).toContain('rt-tc-terrain-cover');
        expect(html).toContain('is-selected');
        expect(html).toContain('rt-tc-hpbar');
    });

    it('renders range, area preview, anchor, target, and blocked classes', () => {
        const state = makeState();
        const view = {
            rangeCells: new Set(['2,1']),
            aoePreview: {
                cells: new Set(['2,1', '2,2']),
                targetCells: new Set(['2,2']),
                blockedCells: new Set(['3,1']),
                warningCells: new Set(),
                anchor: { x: 2, y: 1 },
                hint: 'Burst 1 · 1 target',
            },
        };
        const anchorCell = buildCellMarkup(state, null, 2, 1, view);
        expect(anchorCell).toContain('is-in-range');
        expect(anchorCell).toContain('is-area-preview');
        expect(anchorCell).toContain('is-area-anchor');
        expect(anchorCell).toContain('area preview');
        const hitCell = buildCellMarkup(state, null, 2, 2, view);
        expect(hitCell).toContain('is-area-preview');
        expect(hitCell).toContain('is-area-hit');
        const blockedCell = buildCellMarkup(state, null, 3, 1, view);
        expect(blockedCell).toContain('is-area-blocked');
        const supportCell = buildCellMarkup(state, null, 2, 1, {
            aoePreview: {
                kind: 'support',
                cells: new Set(['2,1']),
                targetCells: new Set(['2,1']),
                blockedCells: new Set(),
                warningCells: new Set(),
                anchor: { x: 2, y: 1 },
            },
        });
        expect(supportCell).toContain('is-area-heal');
    });

    it('renders the action preview block and escapes injected text', () => {
        const state = makeState();
        const html = buildTacticalCombatMarkup(state, {
            selectedUnitId: 'pc-1',
            mode: 'skill',
            selectedSkillId: 'firebolt',
            actionPreview: {
                title: 'Fire <bolt>',
                description: 'A "fiery" <script> idea.',
                lines: ['Hit chance: 75% (crit 5%)', '<img src=x onerror=alert(1)>'],
                special: false,
            },
        });
        expect(html).toContain('rt-tc-action-preview');
        expect(html).toContain('Fire &lt;bolt&gt;');
        expect(html).toContain('A &quot;fiery&quot; &lt;script&gt; idea.');
        expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
        expect(html).not.toContain('<script>');
        expect(html).not.toContain('<img src=x');
    });

    it('marks special predictions with a resolver chip', () => {
        const state = makeState();
        const html = buildTacticalCombatMarkup(state, {
            selectedUnitId: 'pc-1',
            mode: 'skill',
            selectedSkillId: 'firebolt',
            actionPreview: {
                title: 'Time Stop',
                description: 'Freezes time.',
                lines: ['Resolved by the combat agent when cast; no fixed numbers.'],
                special: true,
            },
        });
        expect(html).toContain('special · resolver');
        expect(html).toContain('Resolved by the combat agent');
    });

    it('shows area badges and the targeting hint', () => {
        const state = makeState();
        getUnitById(state, 'pc-1').skills.push({
            id: 'fireball', name: 'Fireball', kind: 'attack', range: 6, damage: '2d6', uses: 1, maxUses: 1,
            area: { shape: 'burst', radius: 2, origin: 'target', friendlyFire: false },
        });
        const html = buildTacticalCombatMarkup(state, {
            selectedUnitId: 'pc-1',
            mode: 'skill',
            selectedSkillId: 'fireball',
            rangeCells: new Set(['2,1', '2,2']),
            targetCells: new Set(['2,1']),
            targetHint: 'Burst 2 · choose a center cell in range.',
        });
        expect(html).toContain('BURST 2');
        expect(html).toContain('id="rt-tc-target-hint"');
        expect(html).toContain('Burst 2 · choose a center cell in range.');
        expect(html).toContain('is-in-range');
    });

    it('renders the action bar, skills, items, and turn controls for the selected player unit', () => {
        const state = makeState();
        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1', mode: 'move' });
        expect(html).toContain('data-tc-action="mode-move"');
        expect(html).toContain('data-tc-action="mode-attack"');
        expect(html).toContain('data-tc-action="defend"');
        expect(html).toContain('data-tc-action="wait"');
        expect(html).toContain('data-tc-action="flee"');
        expect(html).toContain('Firebolt');
        expect(html).toContain('Potion');
        expect(html).toContain('rt-tc-inventory');
        expect(html).toContain('Yato +1');
        expect(html).toContain('Restoration Vial');
        expect(html).toContain('End player phase');
        expect(html).toContain('Retreat');
        expect(html).toContain('Combat log');
    });

    it('hides disabled catalogue actions', () => {
        const state = makeState();
        state.actionCatalog = state.actionCatalog.map(entry => entry.type === 'attack' ? { ...entry, enabled: false } : entry);
        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1' });
        expect(html).not.toContain('data-tc-action="mode-attack"');
        expect(html).toContain('data-tc-action="mode-move"');
    });

    it('uses catalogue labels for the board buttons', () => {
        const state = makeState();
        state.actionCatalog = state.actionCatalog.map(entry => entry.type === 'attack' ? { ...entry, label: 'Strike' } : entry);
        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1' });
        expect(html).toContain('⚔</span>Strike');
        expect(html).toContain('title="Make your weapon or cantrip attack sequence (1–3 attacks per APR) against a target in range."');
    });

    it('is safe against model-authored HTML in names and descriptions', () => {
        const state = makeState();
        state.title = '<img src=x onerror=alert(1)>';
        state.units[0].name = '<script>alert(1)</script>';
        state.description = '<b>unsafe</b>';
        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1' });
        expect(html).not.toContain('<script>');
        expect(html).not.toContain('<img src=x');
        expect(html).toContain('&lt;script&gt;');
        expect(html).toContain('&lt;img src=x');
        expect(escapeHtml('"quoted" & <tag>')).toBe('&quot;quoted&quot; &amp; &lt;tag&gt;');
    });

    it('renders a result dialog for a finished encounter', () => {
        const state = makeState();
        retreatEncounter(state);
        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1' });
        expect(html).toContain('rt-tc-result');
        expect(html).toContain('Retreat');
        expect(html).toContain('data-tc-action="continue-narration"');
        expect(html).toContain('data-tc-action="dismiss-result"');
        expect(html).toContain('data-tc-action="new-encounter"');
    });

    it('renders the resume banner for a pending agent turn and a busy state', () => {
        const state = makeState();
        state.phase = 'enemy';
        state.pendingAgentUnitIds = ['enemy-3'];
        const pending = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1' });
        expect(pending).toContain('Enemy turn pending');
        expect(pending).toContain('data-tc-action="resume-agent"');

        const busy = buildTacticalCombatMarkup(state, {
            selectedUnitId: 'pc-1',
            busy: true,
            busyLabel: 'Agent thinking',
            abortable: true,
        });
        expect(busy).toContain('Agent thinking');
        expect(busy).toContain('data-tc-action="abort-agent"');
    });

    it('renders initiative order and the active-unit end-turn button', () => {
        const state = makeState();
        state.turnStyle = 'initiative';
        state.initiativeOrder = ['pc-1', 'enemy-3', 'pc-2'];
        state.turnIndex = 0;
        state.phase = 'player';
        // Make it Aria's turn without relying on deployment randomness.
        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1' });
        expect(html).toContain('rt-tc-initiative');
        expect(html).toContain('rt-tc-init-item');
        expect(html).toMatch(/rt-tc-init-item[^"]*is-active/);
        expect(html).toContain('End Aria');
        expect(html).toContain('Initiative');
    });

    it('renders a Willpower bar and broken token state', () => {
        const state = makeState();
        state.units[0].maxWillpower = 10;
        state.units[0].willpower = 4;
        let html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1' });
        expect(html).toContain('rt-tc-wpbar');
        expect(html).toContain('WP 4/10');
        expect(html).toContain('rt-tc-token-wp');
        state.units[2].willpowerBroken = true;
        state.units[2].defeatCause = 'willpower';
        state.units[2].defeated = true;
        html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1' });
        expect(html).toContain('rt-tc-broken');
        expect(html).toContain('Willpower broken');
    });

    it('marks a defeated token as a corpse instead of an interactive token', () => {
        const state = makeState();
        const enemy = getUnitById(state, 'enemy-3');
        enemy.defeated = true;
        enemy.hp = 0;
        const cell = buildCellMarkup(state, enemy, enemy.x, enemy.y, { selectedUnitId: 'pc-1' }, enemy);
        expect(cell).toContain('rt-tc-corpse');
        expect(cell).not.toContain('data-tc-select-unit="enemy-3"');
        expect(cell).toContain('data-tc-cell="8,1"');
        expect(cell).not.toContain('is-occupied');

        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1' });
        expect(html).toContain('rt-tc-corpse');
    });

    it('keeps a live unit interactive when it shares a cell with a defeated unit', () => {
        const state = makeState();
        const enemy = getUnitById(state, 'enemy-3');
        const fallen = getUnitById(state, 'pc-2');
        fallen.defeated = true;
        fallen.hp = 0;
        fallen.x = enemy.x;
        fallen.y = enemy.y;

        const cell = buildCellMarkup(state, enemy, enemy.x, enemy.y, { selectedUnitId: 'pc-1' }, fallen);
        expect(cell).toContain('Goblin Archer');
        expect(cell).toContain('data-tc-select-unit="enemy-3"');
        expect(cell).not.toContain('rt-tc-corpse');
        expect(cell).toContain('is-occupied');

        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1' });
        expect(html).toContain('data-tc-select-unit="enemy-3"');
        expect(html).toContain('Goblin Archer');
    });

    it('renders an unresolved passive as a click-to-compile button', () => {
        const state = makeState();
        getUnitById(state, 'pc-1').skills.push({
            id: 'noble-bearing',
            name: 'Noble Bearing',
            kind: 'special',
            passive: true,
            unlimited: true,
            maxUses: 0,
            uses: 0,
            trigger: null,
            effectTemplate: null,
        });
        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1', mode: 'move' });
        expect(html).toContain('data-tc-action="resolve-passive"');
        expect(html).toContain('data-tc-unit-id="pc-1"');
        expect(html).toContain('data-tc-skill-id="noble-bearing"');
        expect(html).toContain('recipe pending · click to compile');
    });

    it('renders a resolved flavour passive without a retry button', () => {
        const state = makeState();
        getUnitById(state, 'pc-1').skills.push({
            id: 'noble-bearing',
            name: 'Noble Bearing',
            kind: 'special',
            passive: true,
            unlimited: true,
            maxUses: 0,
            uses: 0,
            trigger: { event: 'battle-start' },
            effectTemplate: [],
            registryStatus: 'resolved',
        });
        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1', mode: 'move' });
        expect(html).not.toContain('data-tc-action="resolve-passive"');
        expect(html).toContain('flavour, no mechanical effect');
        expect(html).not.toContain('recipe pending');
    });

    it('disables the retry button while the board is busy', () => {
        const state = makeState();
        getUnitById(state, 'pc-1').skills.push({
            id: 'noble-bearing',
            name: 'Noble Bearing',
            kind: 'special',
            passive: true,
            unlimited: true,
            maxUses: 0,
            uses: 0,
            effectTemplate: null,
        });
        const html = buildTacticalCombatMarkup(state, { selectedUnitId: 'pc-1', mode: 'move', busy: true });
        expect(html).toContain('data-tc-action="resolve-passive"');
        expect(html).toMatch(/data-tc-action="resolve-passive"[^>]*disabled/);
    });
});
