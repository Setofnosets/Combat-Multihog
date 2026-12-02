/**
 * traditional-combat-engine.js — a theater adapter over the tactical rules.
 *
 * There is deliberately no second combat engine. Traditional combat uses the
 * same unit normalization, dice, attacks, skills, items, statuses, Willpower,
 * turn flow, special effects, memo sync, and outcome code as the tactical
 * board. The only difference is the battlefield: all units share the abstract
 * position (0,0), the catalogue has no `move` action, and the agent/UI payloads
 * omit every grid concept.
 */

import {
    addLog,
    applyAction,
    applySpecialEffects,
    beginDeployment,
    beginRound,
    buildOutcomeSummary,
    checkEncounterEnd,
    createStateRng,
    finishDeployment,
    getActiveUnit,
    getEffectiveAc,
    getEffectiveAttackBonus,
    getEncounterShapeMeta,
    getPendingAgentUnitIds,
    getTheaterAreaTargets,
    getUnitAttackSchedule,
    getUnitById,
    hasFrontlineScreen,
    hasObservingPlayer,
    hydrateEncounterState,
    isBossExtraSlot,
    isFriendlySide,
    isHostileSide,
    isUnitAiControlled,
    livingUnits,
    makeRng,
    normalizeSeed,
    normalizeUnitSeed,
    prepareSpecialAction,
    removeUnitDuringDeployment,
    resolveEffectTemplate,
    restoreCombatScopedState,
    retreatEncounter,
    rollInitiative,
    setObserverAutoControlAllies,
    setUnitObserving,
    setUnitRowDuringDeployment,
    surrenderEncounter,
    surrenderUnit,
    switchSidesEncounter,
    toggleUnitBossDuringDeployment,
} from '../tactical-combat/tactical-combat-engine.js';
import { describeActionCatalog, getEnabledActions, parseActionCatalog } from '../tactical-combat/tactical-combat-actions.js';
import { selectEncounterEnemies } from '../tactical-combat/tactical-combat-context.js';
import { normalizeArea, normalizeCombatPacingPreset } from '../tactical-combat/tactical-combat-constants.js';
import { registerSkillsFromUnits } from '../skill-registry/skill-registry.js';
import { markSkillRegistryDirty } from '../skill-registry/skill-registry-store.js';
import { describeResource, hasUses } from '../tactical-combat/tactical-combat-resources.js';
import { describePassiveTrigger } from '../tactical-combat/tactical-combat-passives.js';
import {
    DEFAULT_TRADITIONAL_ACTION_CATALOG,
    TRADITIONAL_ACTION_TYPES,
    TRADITIONAL_DEFAULT_TURN_STYLE,
    TRADITIONAL_STATE_FORMAT,
    TRADITIONAL_VERSION,
} from './traditional-combat-constants.js';

function cloneCatalog(catalog) {
    return (Array.isArray(catalog) ? catalog : DEFAULT_TRADITIONAL_ACTION_CATALOG)
        .filter(entry => entry && TRADITIONAL_ACTION_TYPES.includes(String(entry.type || '').toLowerCase()))
        .map(entry => ({ ...entry, type: String(entry.type).toLowerCase() }));
}

/**
 * @param {Record<string, any>} settings
 * @returns {{ catalog: object[], error: string, usingDefault: boolean }}
 */
export function getTraditionalActionCatalog(settings) {
    const raw = settings?.traditionalCombatActionCatalogJson;
    if (raw == null || String(raw).trim() === '') {
        return { catalog: cloneCatalog(DEFAULT_TRADITIONAL_ACTION_CATALOG), error: '', usingDefault: true };
    }
    const parsed = parseActionCatalog(raw);
    if (parsed.ok) {
        const catalog = cloneCatalog(parsed.catalog);
        if (catalog.length) return { catalog, error: '', usingDefault: false };
    }
    return {
        catalog: cloneCatalog(DEFAULT_TRADITIONAL_ACTION_CATALOG),
        error: parsed.ok ? 'The catalogue must contain at least one non-move action.' : parsed.error,
        usingDefault: true,
    };
}

/**
 * Build the legal target lists for one unit in Traditional Theater combat,
 * enforcing Front/Back Row melee screening and Theater AoE expansion.
 * @param {object} state
 * @param {object} unit
 * @returns {{ attackTargets: string[], skillTargets: Record<string,string[]>, itemTargets: Record<string,string[]>, aoeTargets: Record<string,Record<string,string[]>>, stabilizeTargets: string[] }}
 */
export function describeTraditionalUnitOptions(state, unit) {
    const living = livingUnits(state);
    const attackRange = Number(unit.attackRange) || 1;
    const isMeleeBasic = attackRange <= 1;
    const attackTargets = living
        .filter(target => target.id !== unit.id && isHostileSide(unit.side, target.side))
        .filter(target => !isMeleeBasic || (target.row || 'front') !== 'back' || !hasFrontlineScreen(state, target.side))
        .map(target => target.id);
    const allHostiles = living
        .filter(target => target.id !== unit.id && isHostileSide(unit.side, target.side))
        .map(target => target.id);
    const allFriendlies = (state.units || [])
        .filter(target => !target.defeated && !target.fled && !target.observing && !target.surrendered && isFriendlySide(unit.side, target.side));
    const livingFriendlies = living.filter(target => isFriendlySide(unit.side, target.side));
    const stabilizeTargets = allFriendlies
        .filter(target => target.id !== unit.id && target.downed && !target.stabilized)
        .map(target => target.id);

    const skillTargets = {};
    const aoeTargets = {};
    for (const skill of unit.skills || []) {
        if (skill.passive === true) continue;
        if (!hasUses(skill, unit)) continue;
        const area = normalizeArea(skill.area ?? skill.aoe);
        if (area) {
            const primaries = [];
            const byPrimary = {};
            if (area.origin === 'self') {
                const res = getTheaterAreaTargets(state, unit, skill, unit, { allowEmpty: true });
                if (res.ok && res.targets.length) {
                    primaries.push(unit.id);
                    byPrimary[unit.id] = res.targets.map(t => t.id);
                }
            } else {
                const pool = skill.kind === 'attack'
                    ? living.filter(t => t.id !== unit.id && isHostileSide(unit.side, t.side))
                    : (skill.kind === 'heal' ? allFriendlies : livingFriendlies);
                for (const candidate of pool) {
                    const res = getTheaterAreaTargets(state, unit, skill, candidate, { allowEmpty: true });
                    if (!res.ok || !res.targets.length) continue;
                    primaries.push(candidate.id);
                    byPrimary[candidate.id] = res.targets.map(t => t.id);
                }
            }
            skillTargets[skill.id] = primaries;
            if (Object.keys(byPrimary).length) aoeTargets[skill.id] = byPrimary;
            continue;
        }
        let ids = [];
        if (String(skill.target || '').toLowerCase() === 'self') {
            ids = [unit.id];
        } else if (skill.kind === 'attack') {
            const isMeleeSkill = (Number(skill.range) || 1) <= 1 && !skill.spell;
            ids = isMeleeSkill ? attackTargets : allHostiles;
        } else if (skill.kind === 'special') {
            ids = living.map(target => target.id);
        } else if (skill.kind === 'heal') {
            ids = allFriendlies.map(target => target.id);
        } else {
            ids = livingFriendlies.map(target => target.id);
        }
        skillTargets[skill.id] = ids;
    }
    const itemTargets = {};
    for (const item of unit.items || []) {
        if (!hasUses(item, unit)) continue;
        const targetMode = String(item.target || 'ally').toLowerCase();
        let ids = [];
        if (targetMode === 'enemy') {
            ids = allHostiles;
        } else if (targetMode === 'any') {
            ids = living.map(target => target.id);
        } else if (item.kind === 'heal') {
            ids = allFriendlies.map(target => target.id);
        } else {
            ids = livingFriendlies.map(target => target.id);
        }
        itemTargets[item.id] = ids;
    }
    return { attackTargets, skillTargets, itemTargets, aoeTargets, stabilizeTargets };
}

/**
 * @param {object} state
 * @param {object} unit
 * @param {{ compact?: boolean }} [options]
 * @returns {object}
 */
function buildTraditionalUnitPayload(state, unit, options = {}) {
    return {
        id: unit.id,
        name: unit.name,
        side: unit.side,
        originalSide: unit.originalSide || unit.side,
        sideChanged: !!unit.sideChanged,
        classLabel: unit.classLabel,
        tier: unit.tier || 'soldier',
        isBoss: !!unit.isBoss,
        bossMeta: unit.bossMeta ? {
            legendaryResistances: Number(unit.bossMeta.legendaryResistances) || 0,
            maxLegendaryResistances: Number(unit.bossMeta.maxLegendaryResistances) || 0,
            bloodiedTriggered: !!unit.bossMeta.bloodiedTriggered,
            activeTelegraph: unit.bossMeta.activeTelegraph || null,
        } : null,
        row: unit.row || 'front',
        hp: unit.hp,
        maxHp: unit.maxHp,
        willpower: unit.willpower,
        maxWillpower: unit.maxWillpower,
        willpowerSave: unit.willpowerSave,
        willpowerBroken: !!unit.willpowerBroken,
        willpowerOutcome: unit.willpowerOutcome || '',
        defeatedBy: unit.defeatCause || '',
        downed: !!unit.downed,
        stabilized: !!unit.stabilized,
        deathSaves: unit.deathSaves || { successes: 0, failures: 0 },
        ac: getEffectiveAc(state, unit),
        saves: unit.saves,
        resistances: unit.resistances || [],
        vulnerabilities: unit.vulnerabilities || [],
        immunities: unit.immunities || [],
        attackBonus: getEffectiveAttackBonus(state, unit),
        apr: getUnitAttackSchedule(unit).length,
        attacks: getUnitAttackSchedule(unit),
        weaponName: unit.weaponName || '',
        spellAttackBonus: unit.spellAttackBonus ?? null,
        spellSaveDC: unit.spellSaveDC ?? null,
        damage: unit.damage,
        damageType: unit.damageType || '',
        attackResource: unit.attackResource || 'hp',
        willpowerDamage: unit.willpowerDamage || '',
        attackWillpowerOutcome: unit.attackWillpowerOutcome || 'defeat',
        initiative: unit.initiative,
        initiativeBonus: unit.initiativeBonus,
        actionUsed: unit.actionUsed,
        bonusUsed: unit.bonusUsed,
        doneForRound: unit.doneForRound,
        defeated: unit.defeated,
        fled: unit.fled,
        surrendered: !!unit.surrendered,
        observing: !!unit.observing,
        switchedSides: !!unit.switchedSides,
        ...(unit.observing ? { observerNote: 'NON-COMBATANT OBSERVER (do NOT target)' } : {}),
        defending: !!unit.defending || (unit.statuses || []).some(status => status.id === 'defending'),
        statuses: (unit.statuses || []).map(status => ({
            label: status.label,
            rounds: status.rounds,
            acBonus: status.acBonus,
            attackBonus: status.attackBonus,
            behavior: status.behavior || '',
            stacks: status.stacks || 1,
            damage: status.damage || '',
            damageResource: status.damageResource || 'hp',
            damageType: status.damageType || '',
            durationMinutes: status.durationMinutes || 0,
            permanent: status.permanent === true,
        })),
        stats: unit.stats,
        spellSlots: Object.fromEntries(
            Object.entries(unit.spellSlots || {}).map(([key, pool]) => [key, {
                current: Math.max(0, Number(pool?.current) || 0),
                max: Math.max(0, Number(pool?.max) || 0),
            }]),
        ),
        skills: (unit.skills || []).filter(skill => !skill.passive && !skill.noncombat).map(skill => {
            const resource = describeResource(skill, unit);
            return {
                id: skill.id,
                name: skill.name,
                kind: skill.kind,
                intent: skill.intent || skill.kind,
                utility: skill.utility === true,
                resource: skill.resource || 'hp',
                target: skill.target || '',
                area: skill.area || null,
                damage: skill.damage,
                damageType: skill.damageType || '',
                willpowerDamage: skill.willpowerDamage || '',
                willpowerOutcome: skill.willpowerOutcome || 'defeat',
                heal: skill.heal,
                slotLevel: skill.slotLevel,
                slotKey: skill.slotKey || '',
                spell: skill.spell === true,
                save: skill.save || '',
                saveDC: skill.saveDC ?? null,
                saveEffect: skill.saveEffect || '',
                uses: resource.current,
                maxUses: resource.max,
                unlimited: resource.unlimited,
                usesLabel: resource.label,
                bonusAction: !!skill.bonusAction,
                description: skill.description,
                usable: hasUses(skill, unit),
                resolvable: skill.kind === 'special',
            };
        }),
        passives: (unit.skills || []).filter(skill => skill.passive && !skill.noncombat).map(skill => ({
            id: skill.id,
            name: skill.name,
            description: skill.description || '',
            trigger: describePassiveTrigger(skill.trigger),
            resolved: Array.isArray(skill.effectTemplate) && skill.effectTemplate.length > 0,
        })),
        items: (unit.items || []).map(item => {
            const resource = describeResource(item, unit);
            return {
                id: item.id,
                name: item.name,
                kind: item.kind,
                resource: item.resource || 'hp',
                target: item.target || 'ally',
                area: item.area || null,
                uses: resource.current,
                maxUses: resource.max,
                unlimited: resource.unlimited,
                usesLabel: resource.label,
                amount: item.amount,
                description: item.description,
                usable: hasUses(item, unit),
                resolvable: item.kind === 'special',
            };
        }),
        inventory: options.compact ? undefined : (unit.inventory || []).slice(0, 24).map(entry => ({
            name: entry.name,
            description: entry.description,
            equipped: !!entry.equipped,
            section: entry.section,
            rarity: entry.rarity,
            quantity: entry.quantity,
        })),
        notes: unit.notes,
    };
}

/**
 * JSON payload sent to the traditional agent and downloadable from the board.
 * @param {object} state
 * @param {string[]} unitIds
 * @param {object[]} [catalog]
 * @param {{ compact?: boolean }} [options]
 * @returns {object}
 */
export function buildTraditionalAgentGameState(state, unitIds, catalog = state.actionCatalog, options = {}) {
    const ids = Array.isArray(unitIds) ? unitIds : [];
    const compact = options.compact === true;
    const units = state.units.map(unit => buildTraditionalUnitPayload(state, unit, { compact }));
    const unitsToAct = ids.map(id => {
        const unit = getUnitById(state, id);
        if (!unit) return null;
        const targets = describeTraditionalUnitOptions(state, unit);
        return {
            unitId: unit.id,
            name: unit.name,
            side: unit.side,
            row: unit.row || 'front',
            attackTargets: targets.attackTargets,
            skillTargets: targets.skillTargets,
            itemTargets: targets.itemTargets,
            ...(targets.stabilizeTargets.length ? { stabilizeTargets: targets.stabilizeTargets } : {}),
            ...(Object.keys(targets.aoeTargets).length ? { aoeTargets: targets.aoeTargets } : {}),
        };
    }).filter(Boolean);
    return {
        format: TRADITIONAL_STATE_FORMAT,
        version: TRADITIONAL_VERSION,
        mode: 'traditional',
        encounter: {
            title: state.title,
            location: state.location,
            description: state.description,
            round: state.round,
            phase: state.phase,
            turnStyle: state.turnStyle,
            pacingPreset: normalizeCombatPacingPreset(state.rules?.pacingPreset),
            rosterSource: state.rosterSource || state.encounterSource || 'local',
            shape: getEncounterShapeMeta(state),
        },
        rules: {
            grid: 'none',
            terrain: 'none',
            movement: 'none',
            allowFlee: state.rules?.allowFlee !== false,
            pacingPreset: normalizeCombatPacingPreset(state.rules?.pacingPreset),
            victory: 'Defeat every enemy unit.',
            defeat: 'All player units are downed or defeated.',
            rows: 'Combatants occupy Front Row or Back Row. Living Front Row defenders screen Back Row allies from melee attacks. Ranged attacks, spells, and AoE bypass row screening. Use switch_row as a bonus action.',
            area: 'Area skills hit multiple targets in theater mode: radius 1 cleaves primary + up to 2 others in the same row; radius 2 hits the entire row; radius 3+ or self aura hits the full eligible side.',
            targeting: 'attackTargets and skillTargets already account for Front Row screening. Range, cover, and line of sight are ignored.',
            willpower: 'Willpower is a morale pool. Ordinary attacks target HP only. Skills/items with resource "willpower" or "both" damage it. Standard Fort/Ref/Will save spells roll d20 + save vs Spell Save DC. At 0 Willpower the unit breaks according to willpowerOutcome. Willpower recovers after combat.',
            actions: describeActionCatalog(catalog),
            actionTypes: getEnabledActions(catalog).map(entry => entry.type),
        },
        units,
        unitsToAct,
        activationOrder: ids,
        recentLog: (state.log || []).slice(compact ? -8 : -12).map(entry => `R${entry.round} ${entry.type}: ${entry.text}`),
    };
}

export function serializeTraditionalAgentGameState(state, unitIds = []) {
    const ids = unitIds.length ? unitIds : state.units.filter(unit => isUnitAiControlled(state, unit) && !unit.defeated && !unit.fled && !unit.downed && !unit.observing && !unit.surrendered).map(unit => unit.id);
    return JSON.stringify(buildTraditionalAgentGameState(state, ids), null, 2);
}

/**
 * @param {{
 *   chatId?: string,
 *   title?: string,
 *   description?: string,
 *   location?: string,
 *   units?: object[],
 *   turnStyle?: string,
 *   seed?: number,
 *   actionCatalog?: object[],
 *   encounterSource?: string,
 *   rosterSource?: string,
 *   pacingPreset?: string,
 *   moraleEnabled?: boolean,
 *   downedEnabled?: boolean,
 *   allowFlee?: boolean,
 *   willpowerMaxPercent?: number,
 *   observerAutoControlAllies?: boolean,
 * }} options
 * @returns {object}
 */
export function createTraditionalEncounterState(options = {}) {
    const turnStyle = options.turnStyle === 'phase' ? 'phase' : 'initiative';
    const seed = normalizeSeed(options.seed);
    const rng = makeRng(seed);
    const units = (Array.isArray(options.units) ? options.units : [])
        .map((seedUnit, index) => normalizeUnitSeed(seedUnit, {
            index,
            side: seedUnit?.side || 'enemy',
            defaultSpeed: 1,
            willpowerMaxPercent: options.willpowerMaxPercent,
        }))
        .filter(Boolean);

    const seenIds = new Set();
    for (const unit of units) {
        let id = unit.id;
        let suffix = 2;
        while (seenIds.has(id)) {
            id = `${unit.id}-${suffix}`;
            suffix += 1;
        }
        unit.id = id;
        seenIds.add(id);
        unit.x = 0;
        unit.y = 0;
        unit.movementUsed = 0;
    }

    const catalog = cloneCatalog(options.actionCatalog && options.actionCatalog.length
        ? options.actionCatalog
        : DEFAULT_TRADITIONAL_ACTION_CATALOG);

    const state = {
        version: TRADITIONAL_VERSION,
        format: TRADITIONAL_STATE_FORMAT,
        mode: 'traditional',
        theater: true,
        id: `trad-${Date.now().toString(36)}-${Math.floor(rng() * 1e6).toString(36)}`,
        chatId: String(options.chatId || ''),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: 'active',
        title: String(options.title || 'Turn-based encounter').slice(0, 140),
        description: String(options.description || '').slice(0, 4000),
        location: String(options.location || '').slice(0, 200),
        rosterSource: String(options.rosterSource || options.encounterSource || 'local'),
        turnStyle,
        grid: null,
        terrain: null,
        units,
        initiativeOrder: [],
        turnIndex: 0,
        round: 1,
        phase: 'player',
        pendingAgentUnitIds: [],
        surprise: null,
        opening: null,
        deployment: null,
        preparing: null,
        log: [],
        outcome: null,
        seed,
        rollCount: 0,
        rules: {
            allowFlee: options.allowFlee !== false,
            willpowerMaxPercent: Math.max(10, Math.min(60, Number(options.willpowerMaxPercent) || 30)),
            pacingPreset: normalizeCombatPacingPreset(options.pacingPreset),
            moraleEnabled: options.moraleEnabled !== false,
            downedEnabled: options.downedEnabled !== false,
            victory: 'Defeat every enemy unit.',
            defeat: 'All player units are downed or defeated.',
        },
        actionCatalog: catalog,
        encounterSource: String(options.encounterSource || 'local'),
        observerAutoControlAllies: Boolean(options?.observerAutoControlAllies),
        finalization: null,
    };

    rollInitiative(state, rng);
    beginRound(state, rng, { initial: true });
    addLog(state, 'start', `${state.title} begins${state.location ? ` at ${state.location}` : ''}. ${state.units.length} combatants enter the fight.`, null);
    if (state.turnStyle === 'initiative') {
        const order = state.initiativeOrder
            .map(entryId => {
                const unit = getUnitById(state, entryId);
                if (!unit) return '';
                return isBossExtraSlot(entryId)
                    ? `${unit.name} [Boss Extra] (${Math.floor(unit.initiative / 2)})`
                    : `${unit.name} (${unit.initiative})`;
            })
            .filter(Boolean)
            .join(' → ');
        addLog(state, 'initiative', `Initiative: ${order}.`, null);
        const active = getActiveUnit(state);
        if (active && isUnitAiControlled(state, active)) {
            state.phase = 'enemy';
            state.pendingAgentUnitIds = getPendingAgentUnitIds(state);
        }
    }
    return state;
}

/**
 * Hydrate a saved traditional encounter and enforce the theater invariants.
 * @param {object} state
 * @returns {object}
 */
export function hydrateTraditionalEncounterState(state) {
    if (!state || !Array.isArray(state.units)) return state;
    hydrateEncounterState(state);
    state.format = TRADITIONAL_STATE_FORMAT;
    state.version = TRADITIONAL_VERSION;
    state.mode = 'traditional';
    state.theater = true;
    state.grid = null;
    state.terrain = null;
    state.actionCatalog = cloneCatalog(state.actionCatalog || DEFAULT_TRADITIONAL_ACTION_CATALOG);
    for (const unit of state.units) {
        unit.x = 0;
        unit.y = 0;
        unit.movementUsed = 0;
    }
    return state;
}

/**
 * Interpret one player/agent action against the shared engine. Movement and
 * Dash are impossible in this mode; Front/Back Row screening and Theater AoE
 * remain enforced while grid range/LOS are ignored.
 * @param {object} state
 * @param {object} action
 * @param {{ rng?: () => number, actorSide?: 'player'|'agent', source?: string, ignoreTurn?: boolean }} [options]
 * @returns {{ ok: boolean, error?: string, log?: string, ended?: boolean }}
 */
export function applyTraditionalAction(state, action, options = {}) {
    if (!state || state.status !== 'active') return { ok: false, error: 'The encounter is over.' };
    const type = String(action?.type || '').toLowerCase();
    if (type === 'move' || type === 'dash') {
        return { ok: false, error: 'Movement is not available in traditional combat.' };
    }
    return applyAction(state, action, {
        ...options,
        ignoreRange: false,
        ignoreLineOfSight: true,
    });
}

/**
 * Build a traditional encounter from the shared memo context.
 * @param {object} context
 * @param {Record<string, any>} settings
 * @param {{ agentEncounter?: object|null, source?: string, seed?: number, actionCatalog?: object[], pcParticipation?: string, observerAutoControlAllies?: boolean }} [options]
 * @returns {{ state: object, warnings: string[] }}
 */
export function buildTraditionalEncounterFromContext(context, settings, options = {}) {
    const source = String(options.source || settings?.traditionalCombatEncounterSource || 'auto');
    const selection = selectEncounterEnemies(context, settings, { ...options, source });
    const { enemies, warnings, agentEncounter, rosterSource } = selection;
    const pcObserver = String(options.pcParticipation ?? context?.pcParticipation ?? '').trim().toLowerCase() === 'observer';
    const hasExplicitPc = (context.playerUnits || []).some(unit => unit?.isPlayerCharacter === true);
    const playerUnits = (context.playerUnits || []).map((unit, index) => {
        const isPc = hasExplicitPc ? unit?.isPlayerCharacter === true : index === 0;
        return {
            ...unit,
            side: 'player',
            source: unit.source || 'memo',
            ...(pcObserver && isPc ? { observing: true } : {}),
        };
    });
    if (!playerUnits.length) throw new Error('No living player characters are available for combat.');
    const allies = (context.allies || []).map(unit => ({ ...unit, side: 'ally', source: unit.source || 'memo' }));
    const allUnits = [...playerUnits, ...allies, ...enemies];
    const registryChanges = registerSkillsFromUnits(settings, { playerUnits, allies, enemies }, { source: 'memo' });
    if (registryChanges) markSkillRegistryDirty(context.chatId || undefined);
    const seed = Number(options.seed) || (Date.now() & 0x7fffffff);
    const title = String(agentEncounter?.title || (context.location ? `Battle at ${context.location}` : 'Turn-based Encounter')).slice(0, 140);
    const description = String(
        agentEncounter?.description
        || (context.location
            ? `The party comes to blows at ${context.location}. Steel rings out and there is no room left for words.`
            : 'The party is drawn into a fight for their lives.'),
    ).slice(0, 4000);

    const state = createTraditionalEncounterState({
        chatId: context.chatId,
        title,
        description,
        location: context.location,
        units: allUnits,
        turnStyle: settings?.traditionalCombatTurnStyle || TRADITIONAL_DEFAULT_TURN_STYLE,
        willpowerMaxPercent: context.willpowerMaxPercent ?? settings?.tacticalCombatWillpowerMaxPercent,
        pacingPreset: options.pacingPreset ?? settings?.combatPacingPreset,
        rosterSource: rosterSource || (agentEncounter?.enemies?.length ? 'architect' : (context.existingCombat && source !== 'agent' ? 'combat' : 'local')),
        seed,
        actionCatalog: options.actionCatalog || getTraditionalActionCatalog(settings).catalog,
        encounterSource: agentEncounter?.enemies?.length
            ? 'agent'
            : (context.existingCombat && source !== 'agent' ? 'existing' : 'local'),
        observerAutoControlAllies: Boolean(options.observerAutoControlAllies),
        allowFlee: true,
    });

    return { state, warnings };
}

export {
    applySpecialEffects,
    beginDeployment,
    buildOutcomeSummary,
    checkEncounterEnd,
    createStateRng,
    finishDeployment,
    getActiveUnit,
    getEncounterShapeMeta,
    getPendingAgentUnitIds,
    getUnitById,
    hasFrontlineScreen,
    hasObservingPlayer,
    isUnitAiControlled,
    livingUnits,
    prepareSpecialAction,
    removeUnitDuringDeployment,
    resolveEffectTemplate,
    restoreCombatScopedState,
    retreatEncounter,
    setObserverAutoControlAllies,
    setUnitObserving,
    setUnitRowDuringDeployment,
    surrenderEncounter,
    surrenderUnit,
    switchSidesEncounter,
    toggleUnitBossDuringDeployment,
    addLog,
    beginRound,
};
