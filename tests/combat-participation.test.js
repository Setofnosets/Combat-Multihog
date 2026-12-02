import { describe, expect, it } from 'vitest';
import {
    buildAgentGameState,
    checkEncounterEnd,
    createEncounterState,
    isUnitAiControlled,
    setObserverAutoControlAllies,
    setUnitObserving,
    surrenderEncounter,
    surrenderUnit,
    switchSidesEncounter,
} from '../src/features/tactical-combat/tactical-combat-engine.js';
import { buildEncounterFromContext } from '../src/features/tactical-combat/tactical-combat-context.js';
import { buildTacticalCombatMarkup } from '../src/features/tactical-combat/tactical-combat-markup.js';
import { buildOutcomePayload } from '../src/features/tactical-combat/tactical-combat-outcome.js';
import { buildCombatTrackerReport } from '../src/features/tactical-combat/tactical-combat-memo.js';
import { buildTraditionalCombatMarkup } from '../src/features/traditional-combat/traditional-combat-markup.js';

function makePartyEncounter(extra = {}) {
    return createEncounterState({
        title: 'Tavern Brawl',
        turnStyle: 'initiative',
        units: [
            { id: 'pc-1', name: 'Aria', side: 'player', isPlayerCharacter: true, hp: 30, maxHp: 30, ac: 15, attackBonus: 5, damage: '1d8+2', x: 1, y: 1, ...(extra.pc || {}) },
            { id: 'pc-2', name: 'Garrick', side: 'player', isPlayerCharacter: false, hp: 28, maxHp: 28, ac: 16, attackBonus: 5, damage: '1d8+2', x: 2, y: 1, ...(extra.companion || {}) },
            { id: 'en-1', name: 'Bandit Chief', side: 'enemy', hp: 35, maxHp: 35, ac: 14, attackBonus: 5, damage: '1d8+2', x: 5, y: 1, ...(extra.enemy || {}) },
        ],
        ...extra.stateOpts,
    });
}

describe('Combat Participation: Observer Mode, Voluntary Surrender & Switch Sides', () => {
    it('supports pcParticipation="observer" from context and excludes observing PC from enemy targeting and defeat', () => {
        const built = buildEncounterFromContext({
            title: 'Ally Skirmish',
            location: 'Roadside Camp',
            playerUnits: [
                { id: 'pc-1', name: 'Aria', isPlayerCharacter: true, hp: 30, maxHp: 30, ac: 15, attackBonus: 5, damage: '1d8+2' },
                { id: 'pc-2', name: 'Garrick', isPlayerCharacter: false, hp: 28, maxHp: 28, ac: 16, attackBonus: 5, damage: '1d8+2' },
            ],
            allies: [],
            enemies: [
                { id: 'en-1', name: 'Mercenary', hp: 24, maxHp: 24, ac: 13, attackBonus: 4, damage: '1d6+2' },
            ],
        }, {}, { pcParticipation: 'observer' });
        const board = built.state || built;

        const pc = board.units.find(u => u.isPlayerCharacter);
        const companion = board.units.find(u => u.name === 'Garrick');
        expect(pc.observing).toBe(true);
        expect(companion.observing).toBe(false);

        // Enemy AI snapshot annotates observing PC as non-combatant
        const agentSnapshot = buildAgentGameState(board, 'enemy');
        const snapPc = agentSnapshot.units.find(u => u.id === pc.id);
        expect(snapPc.observing).toBe(true);
        expect(String(snapPc.observerNote || '')).toMatch(/NON-COMBATANT|OBSERVER/i);

        // Observer AI auto-control lets non-PC party members be AI-controlled while observing
        expect(isUnitAiControlled(board, companion)).toBe(false);
        setObserverAutoControlAllies(board, true);
        expect(isUnitAiControlled(board, companion)).toBe(true);
        expect(isUnitAiControlled(board, pc)).toBe(false);

        // If Garrick falls while Aria is observing, encounter ends cleanly in defeat (observing Aria doesn't stall combat)
        companion.hp = 0;
        companion.defeated = true;
        expect(checkEncounterEnd(board)).toBe(true);
        expect(board.status).toBe('defeat');
        const report = buildCombatTrackerReport(board);
        expect(report).toMatch(/observ/i);
    });

    it('lets PC toggle Stand Back (Observe) <-> Join Fight cleanly without auto-defeating a solo observing PC', () => {
        const solo = createEncounterState({
            title: 'Standoff',
            turnStyle: 'initiative',
            units: [
                { id: 'pc-1', name: 'Aria', side: 'player', isPlayerCharacter: true, hp: 30, maxHp: 30, ac: 15, x: 1, y: 1 },
                { id: 'en-1', name: 'Guard', side: 'enemy', hp: 24, maxHp: 24, ac: 14, x: 4, y: 1 },
            ],
        });

        const obsRes = setUnitObserving(solo, 'pc-1', true);
        expect(obsRes.ok).toBe(true);
        expect(solo.units[0].observing).toBe(true);
        expect(solo.status).toBe('active'); // must NOT immediately auto-defeat on standing back

        const joinRes = setUnitObserving(solo, 'pc-1', false);
        expect(joinRes.ok).toBe(true);
        expect(solo.units[0].observing).toBe(false);
        expect(solo.status).toBe('active');
    });

    it('supports individual Surrender Unit and whole-party Surrender Encounter with clean aftermath payloads', () => {
        const state = makePartyEncounter();
        const pc = state.units.find(u => u.id === 'pc-1');
        const companion = state.units.find(u => u.id === 'pc-2');

        // Surrender Self leaves companion fighting
        const selfRes = surrenderUnit(state, pc.id);
        expect(selfRes.ok).toBe(true);
        expect(pc.surrendered).toBe(true);
        expect(state.status).toBe('active');

        // Surrendering the remaining active companion ends encounter as 'surrender'
        const compRes = surrenderUnit(state, companion.id);
        expect(compRes.ok).toBe(true);
        expect(state.status).toBe('surrender');

        // Whole-party surrenderEncounter works in one step
        const state2 = makePartyEncounter();
        expect(surrenderEncounter(state2)).toBe(true);
        expect(state2.status).toBe('surrender');
        expect(state2.phase).toBe('ended');
        const payload = buildOutcomePayload(state2, { style: 'tactical' });
        expect(String(payload?.summary || payload?.text || JSON.stringify(payload))).toMatch(/surrender/i);
        expect(buildCombatTrackerReport(state2)).toMatch(/surrender/i);
    });

    it('supports Switch Sides / Defect as an immediate clean exit with authoritative defection aftermath', () => {
        const state = makePartyEncounter();
        const switched = switchSidesEncounter(state, { unitId: 'pc-1' });
        expect(switched).toBe(true);
        expect(state.status).toBe('defected');
        expect(state.phase).toBe('ended');
        const pc = state.units.find(u => u.id === 'pc-1');
        expect(pc.switchedSides).toBe(true);

        const payload = buildOutcomePayload(state, { style: 'traditional' });
        expect(String(payload?.summary || payload?.text || JSON.stringify(payload))).toMatch(/switched sides|defect/i);
        expect(buildCombatTrackerReport(state)).toMatch(/switched sides|defect/i);
    });

    it('renders Observer Mode banner and Surrender / Switch Sides controls in both Tactical and Traditional board markup', () => {
        const tacticalState = makePartyEncounter({ pc: { observing: true } });
        const tacticalHtml = buildTacticalCombatMarkup(tacticalState, {});
        expect(tacticalHtml).toContain('rt-tc-observer-banner');
        expect(tacticalHtml).toContain('data-tc-action="toggle-observe"');
        expect(tacticalHtml).toContain('data-tc-action="toggle-observer-ai"');
        expect(tacticalHtml).toContain('data-tc-action="surrender"');
        expect(tacticalHtml).toContain('data-tc-action="switch-sides"');

        const traditionalState = makePartyEncounter({ pc: { observing: true } });
        const traditionalHtml = buildTraditionalCombatMarkup(traditionalState, {});
        expect(traditionalHtml).toContain('rt-tc-observer-banner');
        expect(traditionalHtml).toContain('data-trad-action="toggle-observe"');
        expect(traditionalHtml).toContain('data-trad-action="toggle-observer-ai"');
        expect(traditionalHtml).toContain('data-trad-action="surrender"');
        expect(traditionalHtml).toContain('data-trad-action="switch-sides"');
    });
});
