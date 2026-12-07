/**
 * tactical-combat-engine.js — pure, framework-free tactical combat model.
 *
 * No DOM, no SillyTavern imports. Everything here is testable in Node:
 * grid generation, placement, movement, line of sight, attacks, skills, items,
 * initiative/phase turn flow, agent action interpretation, and outcomes.
 *
 * The board UI and the combat agent both treat this module as the authority.
 */

import {
    DEFAULT_TACTICAL_ACTION_CATALOG,
    TC_DEFAULT_MOVEMENT,
    TC_DEFAULT_TERRAIN_DENSITY,
    TC_AREA_MAX_RADIUS,
    TC_ENEMY_TIERS,
    TC_MAX_DIMENSION,
    TC_MAX_LOG_ENTRIES,
    TC_MIN_DIMENSION,
    TC_SIDE_COLORS,
    TC_STATE_FORMAT,
    TC_TERRAIN,
    TC_TERRAIN_CHARS,
    TC_TERRAIN_CHAR_BY_ID,
    TC_TERRAIN_KEYS,
    TC_TERRAIN_THEME_CONFIG,
    TC_UNIT_COLORS,
    TC_VERSION,
    clampInt,
    clampIntOr,
    describeArea,
    getCombatPacingConfig,
    inferEnemyTierFromStats,
    normalizeArea,
    normalizeCombatPacingPreset,
    normalizeEnemyTier,
    resolveEngagementRange,
    terrainChar,
} from './tactical-combat-constants.js';
import { describeActionCatalog, isActionEnabled, getEnabledActions } from './tactical-combat-actions.js';
import {
    deriveMaxWillpower,
    isWillpowerImmune,
    normalizeStatusBehavior,
    normalizeWillpowerOutcome,
    normalizeWillpowerResource,
    willpowerOutcomeLabel,
} from './tactical-combat-willpower.js';
import {
    consumeUse,
    describeResource,
    ensureSpellSlots,
    getResourceState,
    hasUses,
} from './tactical-combat-resources.js';
import {
    describePassiveTrigger,
    normalizePassiveTrigger,
    passiveMatchesEvent,
} from './tactical-combat-passives.js';
import {
    formatStatusCondition,
    inferStatusPolarity,
} from './tactical-combat-status.js';
import { classifySkillIntent, normalizeSkillIntent } from './tactical-combat-classifiers.js';
import {
    applyCombatScaleToEffect,
    buildCombatVariableContext,
    combatConditionMet,
    evaluateCombatFormula,
    evaluateCombatScale,
    normalizeCombatCondition,
    normalizeCombatScale,
    rollCombatExpression,
} from './tactical-combat-variables.js';

// ── RNG & dice ───────────────────────────────────────────────────────────────

/**
 * Deterministic 32-bit RNG. The state stores a seed and an incrementing roll
 * counter so a reloaded encounter produces the same sequence for the same rolls.
 * @param {number} seed
 * @returns {() => number}
 */
export function makeRng(seed) {
    let a = (Number(seed) || 1) >>> 0;
    return function next() {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * @param {number} seed
 * @returns {number}
 */
export function normalizeSeed(seed) {
    const n = Number(seed);
    if (Number.isFinite(n) && n !== 0) return Math.abs(Math.trunc(n)) >>> 0;
    return 1;
}

/**
 * RNG bound to a persistent encounter state. Every roll advances rollCount so
 * the sequence survives saving/reloading.
 * @param {object} state
 * @returns {() => number}
 */
export function createStateRng(state) {
    return function next() {
        state.rollCount = (Number(state.rollCount) || 0) + 1;
        const mixed = (normalizeSeed(state.seed) ^ Math.imul(state.rollCount + 1, 0x9e3779b1)) >>> 0;
        return makeRng(mixed)();
    };
}

/**
 * Roll XdY+Z (also accepts `d20`, plain numbers, and whitespace).
 * Invalid expressions return 0 rather than throwing.
 * @param {string|number} expression
 * @param {(() => number)|null} [rng]
 * @returns {{ total: number, rolls: number[], modifier: number, expression: string }}
 */
export function rollDice(expression, rng = Math.random) {
    const source = String(expression ?? '').trim().toLowerCase();
    if (!source) return { total: 0, rolls: [], modifier: 0, expression: source };
    if (/^[+-]?\d+(?:\.\d+)?$/.test(source)) {
        const flat = Math.trunc(Number(source));
        return { total: flat, rolls: [], modifier: flat, expression: source };
    }
    const match = source.match(/^(\d*)d(\d+)([+-]\d+)?$/);
    if (!match) {
        // Accept "2d6 + 3" and "1d8-1".
        const loose = source.replace(/\s+/g, '').match(/^(\d*)d(\d+)([+-]\d+)?$/);
        if (!loose) return { total: 0, rolls: [], modifier: 0, expression: source };
        return rollDice(loose[0], rng);
    }
    const count = Math.max(1, Math.min(20, parseInt(match[1] || '1', 10) || 1));
    const sides = Math.max(2, Math.min(1000, parseInt(match[2], 10) || 6));
    const modifier = parseInt(match[3] || '0', 10) || 0;
    const rolls = [];
    for (let i = 0; i < count; i += 1) rolls.push(1 + Math.floor(rng() * sides));
    return { total: rolls.reduce((sum, roll) => sum + roll, 0) + modifier, rolls, modifier, expression: source };
}

/**
 * @param {number} count
 * @param {number} sides
 * @param {(() => number)|null} rng
 * @returns {number}
 */
export function rollDie(sides, rng = Math.random) {
    return 1 + Math.floor(rng() * Math.max(2, Math.min(1000, Number(sides) || 20)));
}

/**
 * Roll a d20 with Advantage (`2d20` take highest), Disadvantage (`2d20` take
 * lowest), or normal (`1d20`).
 * @param {() => number} rng
 * @param {'advantage'|'disadvantage'|'normal'} [advState]
 * @returns {{ roll: number, rolls: number[], state: 'advantage'|'disadvantage'|'normal' }}
 */
export function rollD20WithAdvantage(rng = Math.random, advState = 'normal') {
    const mode = advState === 'advantage' || advState === 'disadvantage' ? advState : 'normal';
    if (mode === 'normal') {
        const roll = rollDie(20, rng);
        return { roll, rolls: [roll], state: 'normal' };
    }
    const first = rollDie(20, rng);
    const second = rollDie(20, rng);
    return {
        roll: mode === 'advantage' ? Math.max(first, second) : Math.min(first, second),
        rolls: [first, second],
        state: mode,
    };
}

/**
 * Total movement points remaining for a unit this turn, including Dash bonuses.
 * @param {object} unit
 * @returns {number}
 */
export function getUnitMovementBudget(unit) {
    if (!unit) return 0;
    const base = Number(unit.speed) || TC_DEFAULT_MOVEMENT;
    const dash = Math.max(0, Number(unit.dashBonus) || 0);
    return Math.max(0, base + dash - (Number(unit.movementUsed) || 0));
}

/**
 * Resolve resistance (0.5x), vulnerability (2x), or immunity (0x) for a damage type.
 * @param {object} unit
 * @param {string} damageType
 * @returns {{ multiplier: number, label: string }}
 */
export function getDamageAffinityMultiplier(unit, damageType = '') {
    const type = String(damageType || '').trim().toLowerCase();
    if (!type || !unit) return { multiplier: 1, label: '' };
    const isPhysical = type === 'slashing' || type === 'piercing' || type === 'bludgeoning';
    const matches = (list) => Array.isArray(list) && list.some(entry => {
        const key = String(entry || '').trim().toLowerCase();
        return key === type || (isPhysical && key === 'physical');
    });
    if (matches(unit.immunities)) return { multiplier: 0, label: 'immune' };
    const resisted = matches(unit.resistances);
    const vulnerable = matches(unit.vulnerabilities);
    if (resisted && vulnerable) return { multiplier: 1, label: '' };
    if (resisted) return { multiplier: 0.5, label: 'resistant' };
    if (vulnerable) return { multiplier: 2, label: 'vulnerable' };
    return { multiplier: 1, label: '' };
}

export function normalizeSaveKey(saveType) {
    const raw = String(saveType || '').trim().toLowerCase();
    if (raw === 'fort' || raw === 'fortitude' || raw === 'con' || raw === 'str') return 'fort';
    if (raw === 'ref' || raw === 'reflex' || raw === 'dex') return 'ref';
    if (raw === 'will' || raw === 'willpower' || raw === 'wis' || raw === 'int' || raw === 'cha') return 'will';
    return '';
}

export function getUnitSaveBonus(state, unit, saveType) {
    if (!unit) return 0;
    const key = normalizeSaveKey(saveType);
    if (!key) return 0;
    const explicit = unit.saves && Number.isFinite(Number(unit.saves[key])) ? Number(unit.saves[key]) : null;
    let base = explicit;
    if (base == null) {
        if (key === 'fort') base = Number(unit.stats?.conMod) || 0;
        else if (key === 'ref') base = Number(unit.stats?.dexMod) || 0;
        else base = Number.isFinite(Number(unit.willpowerSave)) ? Number(unit.willpowerSave) : (Number(unit.stats?.wisMod) || 0);
    }
    const statusBonus = (unit.statuses || []).reduce((sum, status) => {
        if (!status) return sum;
        const field = key === 'fort' ? 'fortSaveBonus' : key === 'ref' ? 'refSaveBonus' : 'willSaveBonus';
        return sum + (Number(status[field]) || 0);
    }, 0);
    const terrainMorale = key === 'will' && state && !state.theater
        ? (Number(getTerrain(state, unit.x, unit.y)?.moraleBonus) || 0)
        : 0;
    return base + statusBonus + terrainMorale;
}

export function getSourceSaveDC(unit, source) {
    if (Number.isFinite(Number(source?.saveDC)) && Number(source.saveDC) > 0) {
        return clampInt(source.saveDC, 5, 40);
    }
    if (Number.isFinite(Number(unit?.spellSaveDC)) && Number(unit.spellSaveDC) > 0) {
        return clampInt(unit.spellSaveDC, 5, 40);
    }
    const tier = normalizeEnemyTier(unit?.tier);
    if (tier && TC_ENEMY_TIERS[tier]) {
        const [lo, hi] = TC_ENEMY_TIERS[tier].spellDc;
        return Math.round((lo + hi) / 2);
    }
    const mental = Math.max(
        Number(unit?.stats?.intMod) || 0,
        Number(unit?.stats?.wisMod) || 0,
        Number(unit?.stats?.chaMod) || 0,
    );
    return clampInt(10 + Math.ceil((Number(unit?.level) || 1) / 3) + Math.max(0, mental), 10, 30);
}

/**
 * Canonical 1–3 attack sequence for a unit's basic Attack action.
 * @param {object} unit
 * @returns {{ bonus: number, damage: string, damageType: string, offhand: boolean }[]}
 */
export function getUnitAttackSchedule(unit) {
    if (Array.isArray(unit?.attacks) && unit.attacks.length) {
        return unit.attacks.slice(0, 3).map(entry => ({
            bonus: Number.isFinite(Number(entry?.bonus)) ? clampInt(entry.bonus, -10, 30) : (Number(unit.attackBonus) || 0),
            damage: String(entry?.damage || unit.damage || '1d6'),
            damageType: String(entry?.damageType || unit.damageType || ''),
            offhand: entry?.offhand === true,
        }));
    }
    const baseBonus = Number(unit?.attackBonus) || 0;
    const apr = clampIntOr(unit?.apr, 1, 1, 3);
    const list = [{ bonus: baseBonus, damage: String(unit?.damage || '1d6'), damageType: String(unit?.damageType || ''), offhand: false }];
    for (let i = 1; i < apr; i += 1) {
        list.push({
            bonus: clampInt(baseBonus - 5, -10, 30),
            damage: String(unit?.damage || '1d6'),
            damageType: String(unit?.damageType || ''),
            offhand: i === 2,
        });
    }
    return list;
}

/**
 * In Traditional theater combat, a back-row target is screened from melee
 * attacks while at least one standing, non-downed ally holds the front row.
 * @param {object} state
 * @param {object} target
 * @returns {boolean}
 */
export function hasFrontlineScreen(state, targetOrSide) {
    if (!state?.theater || !targetOrSide) return false;
    if (typeof targetOrSide === 'string') {
        const side = targetOrSide.toLowerCase();
        return (state.units || []).some(other =>
            other
            && isFriendlySide(other.side, side)
            && !other.defeated
            && !other.fled
            && !other.downed
            && !other.observing
            && !other.surrendered
            && (other.row || 'front') === 'front',
        );
    }
    const target = targetOrSide;
    if ((target.row || 'front') !== 'back') return false;
    return (state.units || []).some(other =>
        other
        && other.id !== target.id
        && isFriendlySide(other.side, target.side)
        && !other.defeated
        && !other.fled
        && !other.downed
        && !other.observing
        && !other.surrendered
        && (other.row || 'front') === 'front',
    );
}

/**
 * Check whether a Boss/Legendary unit is currently outnumbered 2:1 or worse.
 * @param {object} state
 * @param {object} unit
 * @returns {boolean}
 */
export function isBossOutnumbered(state, unit) {
    if (!state || !unit || !unit.isBoss || unit.defeated || unit.fled) return false;
    const friendlies = (state.units || []).filter(other =>
        other && !other.defeated && !other.fled && !other.downed && !other.observing && !other.surrendered && isFriendlySide(other.side, unit.side),
    ).length;
    const hostiles = (state.units || []).filter(other =>
        other && !other.defeated && !other.fled && !other.downed && !other.observing && !other.surrendered && isHostileSide(other.side, unit.side),
    ).length;
    return friendlies > 0 && hostiles >= Math.max(2, friendlies * 2);
}

const TIER_ORDER = ['minion', 'soldier', 'elite', 'boss', 'legendary'];

export function getEncounterTier(state) {
    const enemies = (state?.units || []).filter(unit => unit && unit.side === 'enemy' && !unit.summoned);
    if (!enemies.length) return 'soldier';
    let best = 0;
    for (const enemy of enemies) {
        const tier = normalizeEnemyTier(enemy.tier) || inferEnemyTierFromStats(enemy);
        const rank = TIER_ORDER.indexOf(tier);
        if (rank > best) best = rank;
    }
    return TIER_ORDER[best] || 'soldier';
}

export function getEncounterShapeMeta(state) {
    const real = (state?.units || []).filter(unit => unit && !unit.summoned);
    const players = real.filter(unit => (unit.originalSide || unit.side) === 'player' || unit.side === 'ally');
    const enemies = real.filter(unit => unit.side === 'enemy');
    const highestTier = getEncounterTier(state);
    const tierLabel = TC_ENEMY_TIERS[highestTier]?.label || 'Soldier';
    const isBossFight = enemies.some(unit => unit.isBoss || unit.tier === 'boss' || unit.tier === 'legendary');
    const source = String(state?.encounterSource || 'local');
    const sourceLabel = source === 'existing'
        ? '[COMBAT]'
        : source === 'lorebook'
            ? 'Lorebook'
            : source === 'agent'
                ? 'Architect'
                : 'Local';
    const ratioLabel = `${players.length}v${enemies.length}`;
    return {
        playerCount: players.length,
        enemyCount: enemies.length,
        ratioLabel,
        highestTier,
        highestEnemyTier: highestTier,
        tierLabel,
        isBossFight,
        source,
        sourceLabel,
        label: `${ratioLabel} · ${tierLabel} · ${sourceLabel}`,
        pacingPreset: normalizeCombatPacingPreset(state?.rules?.pacingPreset),
    };
}

function hasStatusLabel(unit, regex) {
    return (unit?.statuses || []).some(status => regex.test(String(status?.label || status?.id || '')));
}

/**
 * Determine Advantage / Disadvantage state for an attack roll. Advantage and
 * Disadvantage cancel each other out cleanly.
 * @param {object} state
 * @param {object} attacker
 * @param {object} target
 * @param {{ range?: number, isRanged?: boolean }} [options]
 * @returns {{ state: 'advantage'|'disadvantage'|'normal', reasons: string[] }}
 */
export function computeAttackAdvantageState(state, attacker, target, options = {}) {
    let adv = 0;
    let disadv = 0;
    const reasons = [];
    const range = Number(options.range ?? attacker?.attackRange ?? 1);
    const isRanged = options.isRanged === true || range > 1;

    if (attacker) {
        if ((attacker.statuses || []).some(s => s.attackAdvantage === true) || hasStatusLabel(attacker, /\b(invisible|hidden|blessed\s+aim|inspired|advantage)\b/i)) {
            adv += 1;
            reasons.push('attacker advantage');
        }
        if (
            (attacker.statuses || []).some(s => s.attackDisadvantage === true)
            || hasStatusLabel(attacker, /\b(poisoned|blinded|restrained|exhausted|prone)\b/i)
            || Boolean(getStatusBehavior(attacker, 'frightened'))
        ) {
            disadv += 1;
            reasons.push('attacker impaired');
        }
        if (isRanged && state && !state.theater && state.grid) {
            const threatened = (state.units || []).some(other =>
                other && other.id !== attacker.id && !other.defeated && !other.fled && !other.downed && !other.observing && !other.surrendered
                && isHostileSide(attacker.side, other.side)
                && chebyshev(attacker, other) <= 1,
            );
            if (threatened) {
                disadv += 1;
                reasons.push('ranged in melee');
            }
        }
    }

    if (target) {
        if (target.defending === true || (target.statuses || []).some(s => s.id === 'defending' || s.incomingAttackDisadvantage === true)) {
            disadv += 1;
            reasons.push('target defending');
        }
        if (hasStatusLabel(target, /\b(invisible|dodging|blur)\b/i)) {
            disadv += 1;
            reasons.push('target obscured');
        }
        if (hasStatusLabel(target, /\b(restrained|paralyzed|blinded|faerie\s+fire)\b/i) || getStatusBehavior(target, 'stunned')) {
            adv += 1;
            reasons.push('target vulnerable');
        }
        if (hasStatusLabel(target, /\bprone\b/i)) {
            if (!isRanged) {
                adv += 1;
                reasons.push('target prone (melee)');
            } else {
                disadv += 1;
                reasons.push('target prone (ranged)');
            }
        }
        if (target.downed) {
            adv += 1;
            reasons.push('target downed');
        }
        if (!isRanged && state && !state.theater && state.grid && attacker) {
            const allyAdjacent = (state.units || []).some(other =>
                other && other.id !== attacker.id && other.id !== target.id
                && !other.defeated && !other.fled && !other.downed && !other.observing && !other.surrendered
                && isFriendlySide(attacker.side, other.side)
                && chebyshev(other, target) <= 1
                && (
                    (Math.sign(attacker.x - target.x) === -Math.sign(other.x - target.x) && attacker.x !== target.x)
                    || (Math.sign(attacker.y - target.y) === -Math.sign(other.y - target.y) && attacker.y !== target.y)
                ),
            );
            if (allyAdjacent) {
                adv += 1;
                reasons.push('flanking');
            }
        }
    }

    if (adv > 0 && disadv > 0) return { state: 'normal', reasons };
    if (adv > 0) return { state: 'advantage', reasons };
    if (disadv > 0) return { state: 'disadvantage', reasons };
    return { state: 'normal', reasons };
}

/**
 * Resolve AoE targets in Traditional theater combat (where there is no grid).
 * - radius <= 1: primary target + up to 2 other eligible targets in the same row (cleave/small burst).
 * - radius === 2 (target origin): all eligible targets in the primary target's row.
 * - radius >= 3 or self-origin aura: all eligible living units on the matching side.
 * @param {object} state
 * @param {object} caster
 * @param {object} source
 * @param {object|null} primaryTarget
 * @returns {{ ok: boolean, error?: string, area?: object, targets?: object[], anchor?: {x:number,y:number}, cells?: object[] }}
 */
export function getTheaterAreaTargets(state, caster, source, primaryTarget = null) {
    const area = normalizeArea(source?.area ?? source?.aoe);
    if (!state || !caster || !area) return { ok: false, error: 'No area template is available.' };
    const eligible = (state.units || []).filter(unit =>
        unit && !unit.defeated && !unit.fled && !unit.observing && !unit.surrendered && (!unit.downed || source.kind === 'heal')
        && isAreaTargetEligible(caster, unit, source, area),
    );
    if (!eligible.length) return { ok: false, error: `No legal targets for ${source.name || 'this ability'}.` };

    let targets = [];
    if (area.origin === 'self' || area.radius >= 3) {
        targets = eligible;
    } else {
        const primary = primaryTarget && eligible.some(u => u.id === primaryTarget.id)
            ? primaryTarget
            : eligible[0];
        const primaryRow = primary.row || 'front';
        const sameRow = eligible.filter(u => (u.row || 'front') === primaryRow);
        if (area.radius === 2) {
            targets = sameRow.length ? sameRow : eligible;
        } else {
            const others = sameRow.filter(u => u.id !== primary.id).slice(0, 2);
            targets = [primary, ...others];
        }
    }
    return {
        ok: true,
        area,
        anchor: { x: 0, y: 0 },
        cells: [],
        targets,
        blocked: [],
        friendly: [],
    };
}

/**
 * Spend a Boss's Legendary Resistance charge to shrug off a hard-CC save failure
 * or lethal Willpower break.
 * @param {object} state
 * @param {object} target
 * @param {string} reason
 * @returns {boolean}
 */
export function tryUseLegendaryResistance(state, target, reason = 'effect') {
    if (!target?.isBoss || !target.bossMeta) return false;
    const left = Math.max(0, Number(target.bossMeta.legendaryResistances) || 0);
    if (left <= 0) return false;
    target.bossMeta.legendaryResistances = left - 1;
    addLog(
        state,
        'boss',
        `${target.name} expends Legendary Resistance to shrug off ${reason} (${target.bossMeta.legendaryResistances} left)!`,
        target.id,
    );
    return true;
}

/**
 * Trigger a Boss's one-time Bloodied / Phase 2 shift when dropping to <= 50% HP.
 * @param {object} state
 * @param {object} boss
 * @param {() => number} [rng]
 * @returns {boolean}
 */
export function triggerBossBloodiedPhase(state, boss, rng = Math.random) {
    if (!boss?.isBoss || boss.defeated || boss.fled) return false;
    boss.bossMeta = boss.bossMeta || {
        legendaryResistances: TC_ENEMY_TIERS[boss.tier]?.legendaryResistances ?? 2,
        maxLegendaryResistances: TC_ENEMY_TIERS[boss.tier]?.legendaryResistances ?? 2,
        bloodiedTriggered: false,
        extraActionUsedRound: 0,
        activeTelegraph: null,
    };
    if (boss.bossMeta.bloodiedTriggered) return false;
    boss.bossMeta.bloodiedTriggered = true;

    const cleansed = [];
    if (Array.isArray(boss.statuses) && boss.statuses.length) {
        const idx = boss.statuses.findIndex(s => s && (s.polarity === 'negative' || s.kind === 'debuff' || Boolean(s.behavior)));
        if (idx >= 0) {
            const [removed] = boss.statuses.splice(idx, 1);
            cleansed.push(removed.label || removed.id);
        }
    }

    let recharged = '';
    const spentSkill = (boss.skills || []).find(s => !s.passive && !s.unlimited && Number(s.maxUses) > 0 && Number(s.uses) < Number(s.maxUses));
    if (spentSkill) {
        spentSkill.uses = Math.min(Number(spentSkill.maxUses), (Number(spentSkill.uses) || 0) + 1);
        recharged = spentSkill.name;
    }

    addStatus(state, boss, {
        id: 'boss-bloodied-phase',
        label: 'Bloodied Fury (Phase 2)',
        rounds: 3,
        attackBonus: 1,
        damageBonus: 2,
        polarity: 'positive',
        description: 'Phase 2 surge: +1 attack, +2 damage.',
    });
    const extras = [
        cleansed.length ? `shrugs off ${cleansed[0]}` : '',
        recharged ? `recharges ${recharged}` : '',
    ].filter(Boolean).join(' and ');
    addLog(
        state,
        'boss',
        `${boss.name} enters Phase 2 (Bloodied)!${extras ? ` ${boss.name} ${extras}.` : ''}`,
        boss.id,
    );
    void rng;
    return true;
}

/**
 * Declare a visible Telegraphed Heavy/AoE Strike at the end of a Boss's turn.
 * @param {object} state
 * @param {object} boss
 * @param {object} [options]
 * @returns {object|null}
 */
export function declareBossTelegraph(state, boss, options = {}) {
    if (!state || !boss || boss.defeated || boss.fled) return null;
    boss.bossMeta = boss.bossMeta || {
        legendaryResistances: 2,
        maxLegendaryResistances: 2,
        bloodiedTriggered: false,
        extraActionUsedRound: 0,
        activeTelegraph: null,
    };
    const telegraph = {
        unitId: boss.id,
        casterId: boss.id,
        casterName: boss.name,
        name: String(options.name || options.label || 'Crushing Slam').slice(0, 80),
        label: String(options.label || options.name || 'Crushing Slam').slice(0, 80),
        damage: String(options.damage || boss.damage || '2d8+4').slice(0, 40),
        damageType: String(options.damageType || boss.damageType || 'Bludgeoning').slice(0, 20),
        save: normalizeSaveKey(options.save || 'ref') || 'ref',
        saveDC: getSourceSaveDC(boss, options),
        cells: Array.isArray(options.cells) ? options.cells.map(c => ({ x: Number(c.x), y: Number(c.y) })) : [],
        row: options.row === 'back' ? 'back' : (options.row === 'front' ? 'front' : ''),
        targetIds: Array.isArray(options.targetIds) ? options.targetIds.map(String) : [],
        declaredRound: Number(state.round) || 1,
    };
    boss.bossMeta.activeTelegraph = telegraph;
    if (!Array.isArray(state.telegraphs)) state.telegraphs = [];
    state.telegraphs = state.telegraphs.filter(t => t && t.unitId !== boss.id && t.casterId !== boss.id);
    state.telegraphs.push(telegraph);
    const zoneLabel = state.theater
        ? (telegraph.row ? `the ${telegraph.row} row` : 'marked targets')
        : `${telegraph.cells.length} marked tile${telegraph.cells.length === 1 ? '' : 's'}`;
    addLog(
        state,
        'telegraph',
        `${boss.name} telegraphs ${telegraph.name} targeting ${zoneLabel}! Move, Switch Row, or Defend before its next turn.`,
        boss.id,
    );
    return telegraph;
}

/**
 * Detonate any pending telegraphed strike declared by `boss` on its previous turn.
 * @param {object} state
 * @param {object} boss
 * @param {() => number} [rng]
 * @returns {boolean}
 */
export function resolveBossTelegraphsForUnit(state, boss, rng = Math.random) {
    const telegraph = boss?.bossMeta?.activeTelegraph;
    if (!telegraph || boss.defeated || boss.fled || isStunned(boss)) {
        if (boss?.bossMeta) boss.bossMeta.activeTelegraph = null;
        if (Array.isArray(state?.telegraphs) && boss) {
            state.telegraphs = state.telegraphs.filter(t => t && t.unitId !== boss.id && t.casterId !== boss.id);
        }
        return false;
    }
    boss.bossMeta.activeTelegraph = null;
    if (Array.isArray(state?.telegraphs)) {
        state.telegraphs = state.telegraphs.filter(t => t && t.unitId !== boss.id && t.casterId !== boss.id);
    }
    const cellSet = new Set((telegraph.cells || []).map(c => cellKey(c.x, c.y)));
    const targets = (state.units || []).filter(unit => {
        if (!unit || unit.id === boss.id || unit.defeated || unit.fled || unit.downed || unit.observing || unit.surrendered) return false;
        if (!isHostileSide(boss.side, unit.side)) return false;
        if (state.theater) {
            if (telegraph.row) return (unit.row || 'front') === telegraph.row;
            return telegraph.targetIds.includes(unit.id);
        }
        return cellSet.has(cellKey(unit.x, unit.y));
    });
    if (!targets.length) {
        addLog(state, 'telegraph', `${boss.name}'s ${telegraph.name} detonates harmlessly — everyone cleared the danger zone!`, boss.id);
        return true;
    }
    addLog(state, 'telegraph', `${boss.name}'s telegraphed ${telegraph.name} strikes ${targets.length} target${targets.length === 1 ? '' : 's'}!`, boss.id);
    for (const target of targets) {
        const saveBonus = getUnitSaveBonus(state, target, telegraph.save);
        const defending = (target.statuses || []).some(s => s.id === 'defending');
        const rollInfo = rollD20WithAdvantage(rng, defending ? 'advantage' : 'normal');
        const total = rollInfo.roll + saveBonus;
        const saved = total >= telegraph.saveDC;
        const rawDamage = rollDice(telegraph.damage, rng).total;
        const finalDamage = saved ? Math.floor(rawDamage / 2) : rawDamage;
        addLog(
            state,
            'save',
            `${target.name} ${telegraph.save.toUpperCase()} save: d20(${rollInfo.roll}) + ${saveBonus} = ${total} vs DC ${telegraph.saveDC} — ${saved ? 'saved (half damage).' : 'failed!'}`,
            target.id,
        );
        applyDamageToUnit(state, target, finalDamage, `${boss.name}'s ${telegraph.name}`, {
            rng,
            attackerId: boss.id,
            damageType: telegraph.damageType,
        });
    }
    checkEncounterEnd(state);
    return true;
}

/**
 * Morale / rout check for non-boss enemies when their leader falls or their side
 * is heavily depleted while outnumbered.
 * @param {object} state
 * @param {() => number} [rng]
 * @param {{ leaderFell?: boolean }} [options]
 * @returns {number}
 */
export function checkEnemyMorale(state, rng = Math.random, options = {}) {
    if (!state || state.status !== 'active' || state.rules?.moraleEnabled === false) return 0;
    const pacing = getCombatPacingConfig(state.rules?.pacingPreset);
    const allEnemies = (state.units || []).filter(u => u && u.side === 'enemy' && !u.summoned);
    const livingEnemies = allEnemies.filter(u => !u.defeated && !u.fled && !u.downed && !u.surrendered);
    if (!livingEnemies.length) return 0;
    const standingParty = (state.units || []).filter(u => u && (u.side === 'player' || u.side === 'ally') && !u.defeated && !u.fled && !u.downed && !u.observing && !u.surrendered);
    const totalMaxHp = allEnemies.reduce((sum, u) => sum + Math.max(1, Number(u.maxHp) || 1), 0);
    const totalCurHp = livingEnemies.reduce((sum, u) => sum + Math.max(0, Number(u.hp) || 0), 0);
    const hpRatio = totalMaxHp > 0 ? totalCurHp / totalMaxHp : 1;
    const depletedAndOutnumbered = hpRatio <= pacing.moraleHpPct && standingParty.length > livingEnemies.length;
    if (!options.leaderFell && !depletedAndOutnumbered) return 0;

    let brokenCount = 0;
    for (const enemy of livingEnemies) {
        if (enemy.isBoss || enemy.tier === 'boss' || enemy.tier === 'legendary' || isWillpowerImmune(enemy)) continue;
        if (Number(enemy.moraleCheckedRound) === Number(state.round)) continue;
        enemy.moraleCheckedRound = Number(state.round) || 1;
        const tier = normalizeEnemyTier(enemy.tier) || inferEnemyTierFromStats(enemy);
        const baseDc = TC_ENEMY_TIERS[tier]?.moraleDc ?? 11;
        if (!baseDc) continue;
        const dc = Math.max(6, baseDc + pacing.moraleDcMod + (options.leaderFell ? 2 : 0));
        const saveBonus = getUnitSaveBonus(state, enemy, 'will');
        const roll = rollDie(20, rng);
        if (roll + saveBonus < dc) {
            brokenCount += 1;
            if (state.rules?.allowFlee !== false && enemy.hp > Math.ceil(enemy.maxHp * 0.2)) {
                enemy.fled = true;
                enemy.doneForRound = true;
                addLog(state, 'morale', `${enemy.name}'s morale breaks (${roll}+${saveBonus} vs DC ${dc}) and they flee the field!`, enemy.id);
            } else {
                enemy.defeated = true;
                enemy.surrendered = true;
                enemy.defeatCause = 'morale';
                enemy.doneForRound = true;
                addLog(state, 'morale', `${enemy.name}'s morale breaks (${roll}+${saveBonus} vs DC ${dc}) and they surrender!`, enemy.id);
            }
        }
    }
    if (brokenCount > 0) checkEncounterEnd(state);
    return brokenCount;
}

// ── Grid helpers ─────────────────────────────────────────────────────────────

export function cellKey(x, y) {
    return `${x},${y}`;
}

export function inBounds(state, x, y) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) return false;
    // Theater combat (the traditional turn-based mode) has no grid. Units all
    // live at an abstract (0,0) position, so coordinates are always "in bounds"
    // for the shared attack/status/special-effect paths.
    if (!state?.grid) return true;
    return x < state.grid.cols && y < state.grid.rows;
}

export function getTerrain(state, x, y) {
    if (!inBounds(state, x, y)) return TC_TERRAIN.wall;
    const id = state.terrain?.[y]?.[x];
    return TC_TERRAIN[id] || TC_TERRAIN.floor;
}

export function isWalkableTerrain(state, x, y) {
    return getTerrain(state, x, y).walkable !== false;
}

export function movementCost(state, x, y) {
    const terrain = getTerrain(state, x, y);
    return Math.max(1, Number(terrain.moveCost) || 1);
}

export function chebyshev(a, b) {
    return Math.max(Math.abs(Number(a.x) - Number(b.x)), Math.abs(Number(a.y) - Number(b.y)));
}

export function manhattan(a, b) {
    return Math.abs(Number(a.x) - Number(b.x)) + Math.abs(Number(a.y) - Number(b.y));
}

/**
 * @param {object} state
 * @param {object} unit
 * @param {{ includeSelf?: boolean }} [options]
 * @returns {Map<string, number>}
 */
export function computeReachableCells(state, unit, options = {}) {
    const result = new Map();
    if (!unit || unit.defeated || unit.fled || unit.downed || unit.observing || unit.surrendered) return result;
    const budget = getUnitMovementBudget(unit);
    if (budget <= 0) return result;

    /** @type {Map<string, number>} */
    const costs = new Map([[cellKey(unit.x, unit.y), 0]]);
    const queue = [{ x: unit.x, y: unit.y, cost: 0 }];
    const blocked = new Set(
        state.units
            .filter(other => other !== unit && !other.defeated && !other.fled && !other.observing && !other.surrendered)
            .map(other => cellKey(other.x, other.y)),
    );

    while (queue.length) {
        queue.sort((a, b) => a.cost - b.cost);
        const current = queue.shift();
        if (!current || current.cost > budget) continue;
        if (costs.get(cellKey(current.x, current.y)) < current.cost) continue;
        if (current.x !== unit.x || current.y !== unit.y) result.set(cellKey(current.x, current.y), current.cost);

        for (let dy = -1; dy <= 1; dy += 1) {
            for (let dx = -1; dx <= 1; dx += 1) {
                if (!dx && !dy) continue;
                const nx = current.x + dx;
                const ny = current.y + dy;
                if (!inBounds(state, nx, ny)) continue;
                if (!isWalkableTerrain(state, nx, ny)) continue;
                const key = cellKey(nx, ny);
                if (blocked.has(key)) continue;
                const nextCost = current.cost + movementCost(state, nx, ny);
                if (nextCost > budget) continue;
                if (costs.has(key) && costs.get(key) <= nextCost) continue;
                costs.set(key, nextCost);
                // Track the cheapest way to stand on this cell.
                if (nextCost > 0) result.set(key, nextCost);
                queue.push({ x: nx, y: ny, cost: nextCost });
            }
        }
    }

    if (options.includeSelf) result.set(cellKey(unit.x, unit.y), 0);
    return result;
}

/**
 * Shortest legal path using terrain costs. Returns cells excluding the start,
 * or null when the destination is unreachable.
 * @param {object} state
 * @param {object} unit
 * @param {{x:number,y:number}} target
 * @returns {{x:number,y:number}[]|null}
 */
export function findPath(state, unit, target) {
    if (!unit || !inBounds(state, target?.x, target?.y)) return null;
    if (unit.x === target.x && unit.y === target.y) return [];
    if (!isWalkableTerrain(state, target.x, target.y)) return null;
    const occupied = new Set(
        state.units
            .filter(other => other !== unit && !other.defeated && !other.fled && !other.observing && !other.surrendered)
            .map(other => cellKey(other.x, other.y)),
    );
    if (occupied.has(cellKey(target.x, target.y))) return null;

    /** @type {Map<string, {cost:number, prev:string|null, x:number, y:number}>} */
    const best = new Map([[cellKey(unit.x, unit.y), { cost: 0, prev: null, x: unit.x, y: unit.y }]]);
    /** @type {{x:number,y:number,cost:number}[]} */
    const queue = [{ x: unit.x, y: unit.y, cost: 0 }];
    while (queue.length) {
        queue.sort((a, b) => a.cost - b.cost);
        const current = queue.shift();
        if (!current) continue;
        const currentKey = cellKey(current.x, current.y);
        if (best.get(currentKey)?.cost < current.cost) continue;
        if (current.x === target.x && current.y === target.y) break;
        for (let dy = -1; dy <= 1; dy += 1) {
            for (let dx = -1; dx <= 1; dx += 1) {
                if (!dx && !dy) continue;
                const nx = current.x + dx;
                const ny = current.y + dy;
                if (!inBounds(state, nx, ny) || !isWalkableTerrain(state, nx, ny)) continue;
                const key = cellKey(nx, ny);
                if (occupied.has(key) && key !== cellKey(target.x, target.y)) continue;
                const nextCost = current.cost + movementCost(state, nx, ny);
                if (best.has(key) && best.get(key).cost <= nextCost) continue;
                best.set(key, { cost: nextCost, prev: currentKey, x: nx, y: ny });
                queue.push({ x: nx, y: ny, cost: nextCost });
            }
        }
    }

    const destination = best.get(cellKey(target.x, target.y));
    if (!destination) return null;
    const path = [];
    let key = cellKey(target.x, target.y);
    while (key && key !== cellKey(unit.x, unit.y)) {
        const node = best.get(key);
        if (!node) return null;
        path.push({ x: node.x, y: node.y });
        key = node.prev;
    }
    path.reverse();
    return path;
}

export function pathCost(state, path) {
    return (path || []).reduce((sum, cell) => sum + movementCost(state, cell.x, cell.y), 0);
}

/**
 * Bresenham line of sight. Walls and out-of-bounds cells block sight.
 * @returns {boolean}
 */
export function hasLineOfSight(state, from, to) {
    let x0 = Number(from.x);
    let y0 = Number(from.y);
    const x1 = Number(to.x);
    const y1 = Number(to.y);
    const dx = Math.abs(x1 - x0);
    const dy = Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let error = dx - dy;
    let guard = 0;
    while (guard++ < 500) {
        if (x0 === x1 && y0 === y1) return true;
        const e2 = error * 2;
        if (e2 > -dy) { error -= dy; x0 += sx; }
        if (e2 < dx) { error += dx; y0 += sy; }
        if (x0 === x1 && y0 === y1) return true;
        if (!inBounds(state, x0, y0)) return false;
        if (getTerrain(state, x0, y0).blocksLos) return false;
    }
    return false;
}

// ── Area templates ───────────────────────────────────────────────────────────

/**
 * Whether a source has a supported area template.
 * @param {object|null} source
 * @returns {boolean}
 */
export function isAreaSource(source) {
    return Boolean(normalizeArea(source?.area ?? source?.aoe));
}

/**
 * Cells covered by a burst. Radius uses Chebyshev distance, matching the
 * engine's movement and range rules. Results are row-major for deterministic
 * tests and rendering.
 *
 * @param {object} state
 * @param {{x:number,y:number}} anchor
 * @param {object} area
 * @returns {{x:number,y:number}[]}
 */
export function getAreaCells(state, anchor, area) {
    const normalized = normalizeArea(area);
    if (!normalized || !state?.grid) return [];
    const ax = Number(anchor?.x);
    const ay = Number(anchor?.y);
    if (!Number.isInteger(ax) || !Number.isInteger(ay)) return [];
    const cells = [];
    for (let dy = -normalized.radius; dy <= normalized.radius; dy += 1) {
        for (let dx = -normalized.radius; dx <= normalized.radius; dx += 1) {
            const x = ax + dx;
            const y = ay + dy;
            if (inBounds(state, x, y)) cells.push({ x, y });
        }
    }
    return cells;
}

function blockedByMentalLink(caster, target) {
    const charmed = getStatusBehavior(caster, 'charmed');
    const frightened = getStatusBehavior(caster, 'frightened');
    return Boolean(
        (charmed?.sourceId && charmed.sourceId === target.id)
        || (frightened?.sourceId && frightened.sourceId === target.id),
    );
}

function isAreaTargetEligible(caster, target, source, area) {
    if (!target || target.defeated || target.fled || target.observing || target.surrendered) return false;
    if (source.kind === 'attack') {
        if (target.id === caster.id) return false;
        if (blockedByMentalLink(caster, target)) return false;
        if (getStatusBehavior(caster, 'berserk')) return true;
        return isHostile(caster.side, target.side) || area.friendlyFire === true;
    }
    if (source.kind === 'heal' || source.kind === 'buff') {
        return target.id === caster.id || isFriendly(caster.side, target.side);
    }
    const mode = String(source.target || 'any').toLowerCase();
    if (mode === 'enemy') return target.id !== caster.id && isHostile(caster.side, target.side);
    if (mode === 'self') return target.id === caster.id;
    if (mode === 'ally') return target.id === caster.id || isFriendly(caster.side, target.side);
    // Special "any" areas still honour friendlyFire: a hostile freeform burst
    // must not catch the caster or allies unless the ability explicitly says it
    // does. Utility auras that should include allies are authored with target
    // "ally"/"self", which were handled above.
    if (target.id === caster.id) return false;
    if (area.friendlyFire === true) return true;
    return isHostile(caster.side, target.side);
}

/**
 * Resolve an area template into its affected cells and eligible combatants.
 * This is the single source of truth used by the engine, the agent payload, and
 * the board preview.
 *
 * @param {object} state
 * @param {object} caster
 * @param {object} source
 * @param {{x:number,y:number}|null} anchor
 * @param {{ ignoreRange?: boolean, ignoreLineOfSight?: boolean, allowEmpty?: boolean }} [options]
 * @returns {{
 *   ok: boolean,
 *   error?: string,
 *   anchor?: {x:number,y:number},
 *   area?: object,
 *   cells?: {x:number,y:number}[],
 *   targets?: object[],
 *   blocked?: {id:string,name:string,reason:string}[],
 *   friendly?: {id:string,name:string}[]
 * }}
 */
export function getAreaTargets(state, caster, source, anchor, options = {}) {
    const area = normalizeArea(source?.area ?? source?.aoe);
    if (!state?.grid || !caster || !area) return { ok: false, error: 'No area template is available.' };
    const origin = area.origin === 'self' ? { x: caster.x, y: caster.y } : anchor;
    if (!origin || !Number.isInteger(Number(origin.x)) || !Number.isInteger(Number(origin.y))) {
        return { ok: false, error: 'Area action needs a target cell.' };
    }
    const resolvedAnchor = { x: Number(origin.x), y: Number(origin.y) };
    if (!inBounds(state, resolvedAnchor.x, resolvedAnchor.y)) {
        return { ok: false, error: 'The area center is outside the grid.' };
    }
    const range = Math.max(0, Number(source.range) || 0);
    if (area.origin !== 'self' && !options.ignoreRange) {
        const distance = chebyshev(caster, resolvedAnchor);
        if (distance > range) {
            return {
                ok: false,
                error: `That area center is out of ${source.name || 'the ability'}'s range (${distance} cells, range ${range}).`,
            };
        }
    }
    const needsLos = source.kind === 'attack' && !options.ignoreLineOfSight;
    if (needsLos && area.origin !== 'self' && !hasLineOfSight(state, caster, resolvedAnchor)) {
        return { ok: false, error: 'Line of sight to the area center is blocked.' };
    }
    const rawCells = getAreaCells(state, resolvedAnchor, area);
    const cells = needsLos
        ? rawCells.filter(cell => hasLineOfSight(state, caster, cell))
        : rawCells;
    const cellKeys = new Set(cells.map(cell => cellKey(cell.x, cell.y)));
    const rawKeys = new Set(rawCells.map(cell => cellKey(cell.x, cell.y)));
    const targets = [];
    const blocked = [];
    const friendly = [];
    for (const unit of state.units) {
        if (unit.defeated || unit.fled || unit.observing || unit.surrendered) continue;
        const key = cellKey(unit.x, unit.y);
        const rawHit = rawKeys.has(key);
        const losHit = cellKeys.has(key);
        const friendlyUnit = unit.id === caster.id || isFriendly(caster.side, unit.side);
        if (rawHit && friendlyUnit) friendly.push({ id: unit.id, name: unit.name });
        if (!rawHit) continue;
        if (!losHit) {
            blocked.push({ id: unit.id, name: unit.name, reason: 'line of sight' });
            continue;
        }
        if (!isAreaTargetEligible(caster, unit, source, area)) {
            if (unit.id !== caster.id) {
                blocked.push({ id: unit.id, name: unit.name, reason: 'target rule' });
            }
            continue;
        }
        targets.push(unit);
    }
    targets.sort((a, b) => a.id.localeCompare(b.id));
    const ok = targets.length > 0 || options.allowEmpty === true;
    return {
        ok,
        error: ok ? '' : `No legal targets in ${describeArea(area)}.`,
        anchor: resolvedAnchor,
        area,
        cells,
        targets,
        blocked,
        friendly,
    };
}

/**
 * All cells that can be targeted by an action. For burst abilities these are
 * valid anchor cells; for self-origin auras they are the affected aura cells.
 * Attack ranges require line of sight; heals/buffs do not, matching the
 * single-target rules.
 *
 * @param {object} state
 * @param {object} caster
 * @param {{kind?:string,range?:number,area?:object}} source
 * @param {{ ignoreRange?: boolean, ignoreLineOfSight?: boolean }} [options]
 * @returns {{x:number,y:number}[]}
 */
export function getAbilityRangeCells(state, caster, source, options = {}) {
    if (!state?.grid || !caster || !source) return [];
    const area = normalizeArea(source.area ?? source.aoe);
    const range = Math.max(0, Number(source.range) || 0);
    if (area) {
        if (area.origin === 'self') {
            const cells = getAreaCells(state, caster, area);
            return source.kind === 'attack' && !options.ignoreLineOfSight
                ? cells.filter(cell => hasLineOfSight(state, caster, cell))
                : cells;
        }
        if (options.ignoreRange) {
            const cells = [];
            for (let y = 0; y < state.grid.rows; y += 1) {
                for (let x = 0; x < state.grid.cols; x += 1) cells.push({ x, y });
            }
            return cells;
        }
    }
    const cells = [];
    for (let y = 0; y < state.grid.rows; y += 1) {
        for (let x = 0; x < state.grid.cols; x += 1) {
            if (chebyshev(caster, { x, y }) > range) continue;
            if (source.kind === 'attack' && !options.ignoreLineOfSight && (area || range > 1)
                && !hasLineOfSight(state, caster, { x, y })) continue;
            cells.push({ x, y });
        }
    }
    return cells;
}

// ── Terrain generation ───────────────────────────────────────────────────────

function weightedTerrainPick(pools, rng) {
    const entries = Object.entries(pools || {}).filter(([, weight]) => Number(weight) > 0);
    if (!entries.length) return 'floor';
    const total = entries.reduce((sum, [, weight]) => sum + Number(weight), 0);
    let roll = rng() * total;
    for (const [id, weight] of entries) {
        roll -= Number(weight);
        if (roll <= 0) return id;
    }
    return entries[entries.length - 1][0];
}

/**
 * Procedural, deterministic terrain with a clear player/enemy deployment strip.
 * @param {{ rows?: number, cols?: number, theme?: string, density?: number, seed?: number }} options
 * @returns {{ rows: number, cols: number, terrain: string[][], theme: string }}
 */
export function createProceduralTerrain(options = {}) {
    const rows = clampIntOr(options.rows, 15, TC_MIN_DIMENSION, TC_MAX_DIMENSION);
    const cols = clampIntOr(options.cols, 15, TC_MIN_DIMENSION, TC_MAX_DIMENSION);
    const themeId = TC_TERRAIN_THEME_CONFIG[options.theme] ? options.theme : 'dungeon';
    const theme = TC_TERRAIN_THEME_CONFIG[themeId];
    const density = clampIntOr(options.density, TC_DEFAULT_TERRAIN_DENSITY, 0, 100);
    const rng = makeRng(options.seed || 1);

    /** @type {string[][]} */
    const terrain = Array.from({ length: rows }, () => Array.from({ length: cols }, () => theme.base));
    const area = rows * cols;
    const clusterCount = Math.max(0, Math.round((area * density) / 100 / 4.5));

    const protectedCell = (x, y) => {
        // Keep deployment strips and a central lane usable.
        const left = x <= 1;
        const right = x >= cols - 2;
        const lane = Math.abs(y - Math.floor(rows / 2)) <= 1;
        return (left || right) && (lane || x === 0 || x === cols - 1);
    };

    const paintCluster = (startX, startY, terrainId, size) => {
        let x = startX;
        let y = startY;
        for (let i = 0; i < size; i += 1) {
            if (inBounds({ grid: { rows, cols } }, x, y) && !protectedCell(x, y)) {
                terrain[y][x] = terrainId;
            }
            const dir = Math.floor(rng() * 4);
            if (dir === 0) x += 1;
            else if (dir === 1) x -= 1;
            else if (dir === 2) y += 1;
            else y -= 1;
        }
    };

    for (let i = 0; i < clusterCount; i += 1) {
        const id = weightedTerrainPick(theme.pools, rng);
        const size = 1 + Math.floor(rng() * 4);
        paintCluster(
            1 + Math.floor(rng() * Math.max(1, cols - 2)),
            1 + Math.floor(rng() * Math.max(1, rows - 2)),
            id,
            size,
        );
    }

    // A handful of deliberate tactical features makes the board readable.
    const featureCount = density <= 0 ? 0 : density >= 55 ? 3 : density >= 25 ? 2 : 1;
    for (let i = 0; i < featureCount; i += 1) {
        const fx = 3 + Math.floor(rng() * Math.max(1, cols - 6));
        const fy = 2 + Math.floor(rng() * Math.max(1, rows - 4));
        const featureId = i === 0 ? 'cover' : i === 1 ? 'high' : 'hazard';
        if (!protectedCell(fx, fy)) terrain[fy][fx] = featureId;
    }
    if (rows >= 8 && cols >= 8) {
        terrain[Math.floor(rows / 2)][Math.floor(cols / 2)] = 'objective';
    }

    // Guarantee the deployment strips are walkable.
    for (let y = 0; y < rows; y += 1) {
        for (const x of [0, 1, cols - 2, cols - 1]) {
            if (x >= 0 && x < cols && !TC_TERRAIN[terrain[y][x]]?.walkable) terrain[y][x] = theme.base;
        }
    }

    return { rows, cols, terrain, theme: themeId };
}

/**
 * Decode agent-authored terrain rows. Returns null if dimensions or content are
 * invalid so the caller can fall back to procedural terrain.
 * @param {string[]|string[][]|null|undefined} rows
 * @param {number} expectedRows
 * @param {number} expectedCols
 * @returns {{ terrain: string[][], errors: string[] }|null}
 */
export function decodeTerrainRows(rows, expectedRows, expectedCols) {
    if (!Array.isArray(rows) || rows.length !== expectedRows) return null;
    /** @type {string[][]} */
    const terrain = [];
    for (const row of rows) {
        const chars = Array.isArray(row) ? row : String(row || '').split('');
        if (chars.length !== expectedCols) return null;
        const decoded = chars.map(char => {
            const id = TC_TERRAIN_CHARS[char] || (TC_TERRAIN[char] ? char : null);
            return id && TC_TERRAIN[id] ? id : 'floor';
        });
        terrain.push(decoded);
    }
    return { terrain, errors: [] };
}

// ── Units ────────────────────────────────────────────────────────────────────

function slug(value, fallback = 'unit') {
    const out = String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40);
    return out || fallback;
}

/** Two-letter token mark: "Goblin Archer" -> GA, "Sera the Guide" -> SG. */
function makeUnitGlyph(name) {
    const stopWords = new Set(['the', 'of', 'a', 'an', 'and', 'de', 'von', 'van', 'el', 'la', 'le', 'da', 'di']);
    const words = String(name || '').trim().split(/\s+/).filter(Boolean);
    const meaningful = words.filter(word => !stopWords.has(word.toLowerCase()));
    if (meaningful.length >= 2) {
        return `${meaningful[0][0] || ''}${meaningful[1][0] || ''}`.toUpperCase();
    }
    if (words.length >= 2) {
        return `${words[0][0] || ''}${words[1][0] || ''}`.toUpperCase();
    }
    return String(name || '??').slice(0, 2).toUpperCase();
}

function safeUnitColor(value, fallback) {
    const color = String(value || '').trim();
    if (/^#[0-9a-f]{3,8}$/i.test(color)) return color;
    if (/^[a-z]{3,20}$/i.test(color)) return color;
    return fallback;
}

function normalizeStatus(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const hasTimedDuration = raw.permanent === true || Number(raw.durationMinutes) > 0;
    const rounds = raw.rounds == null
        ? (hasTimedDuration ? 0 : 1)
        : clampInt(raw.rounds, 0, 99);
    const maxStacks = clampInt(raw.maxStacks ?? 1, 1, 10) || 1;
    const status = {
        id: slug(raw.id || raw.name || raw.label || 'status'),
        label: String(raw.label || raw.name || raw.id || 'Status').slice(0, 60),
        rounds,
        acBonus: Number(raw.acBonus) || 0,
        attackBonus: Number(raw.attackBonus) || 0,
        damageBonus: Number(raw.damageBonus) || 0,
        damageReduction: Math.max(0, Number(raw.damageReduction) || 0),
        fortSaveBonus: Number(raw.fortSaveBonus) || 0,
        refSaveBonus: Number(raw.refSaveBonus) || 0,
        willSaveBonus: Number(raw.willSaveBonus) || 0,
        attackAdvantage: raw.attackAdvantage === true,
        attackDisadvantage: raw.attackDisadvantage === true,
        incomingAttackDisadvantage: raw.incomingAttackDisadvantage === true,
        damage: String(raw.damage || '').trim(),
        damageResource: normalizeWillpowerResource(raw.damageResource || raw.resource, 'hp'),
        damageType: String(raw.damageType || '').slice(0, 20),
        willpowerOutcome: normalizeWillpowerOutcome(raw.willpowerOutcome ?? raw.willOutcome, 'defeat'),
        behavior: normalizeStatusBehavior(raw.behavior),
        sourceId: String(raw.sourceId || raw.casterId || '').slice(0, 60),
        stacks: clampInt(raw.stacks ?? 1, 1, maxStacks) || 1,
        maxStacks,
        description: String(raw.description || '').slice(0, 300),
        polarity: String(raw.polarity || '').toLowerCase(),
        durationMinutes: raw.durationMinutes == null ? 0 : clampInt(raw.durationMinutes, 0, 99999) || 0,
        permanent: raw.permanent === true,
        carriedOver: raw.carriedOver === true,
        expiresAfterTurn: raw.expiresAfterTurn === true,
        scale: normalizeCombatScale(raw.scale),
        condition: normalizeCombatCondition(raw.condition),
    };
    if (!status.scale) delete status.scale;
    if (!status.condition) delete status.condition;
    if (status.polarity !== 'positive' && status.polarity !== 'negative') {
        status.polarity = inferStatusPolarity(status);
    }
    return status;
}

function normalizeSkill(raw, index, side) {
    if (!raw || typeof raw !== 'object') return null;
    const name = String(raw.name || raw.label || `Skill ${index + 1}`).trim().slice(0, 80);
    const explicitIntent = normalizeSkillIntent(raw.intent);
    const inferred = !explicitIntent && !raw.kind && !raw.type
        ? classifySkillIntent(name, String(raw.description || raw.effect || ''), { type: 'ability' })
        : null;
    const intent = explicitIntent || inferred?.intent || '';
    const passive = raw.passive === true || intent === 'passive';
    const utility = raw.utility === true || intent === 'utility' || intent === 'unknown';
    const noncombat = raw.noncombat === true || intent === 'noncombat';
    const kindRaw = String(raw.kind || raw.type || '').toLowerCase();
    let kind;
    if (['attack', 'heal', 'buff', 'special'].includes(kindRaw)) kind = kindRaw;
    else if (passive || utility || noncombat) kind = 'special';
    else if (raw.damage || raw.willpowerDamage || raw.willDamage) kind = 'attack';
    else if (raw.heal) kind = 'heal';
    else if (raw.acBonus || raw.attackBonus) kind = 'buff';
    else if (intent === 'attack') kind = 'attack';
    else if (intent === 'heal') kind = 'heal';
    else if (intent === 'buff') kind = 'buff';
    else kind = 'special';
    if (passive || noncombat) kind = 'special';
    if (utility) kind = 'special';
    const unlimited = passive || raw.unlimited === true;
    const maxUses = clampInt(raw.maxUses ?? raw.uses ?? 1, 0, 99);
    const resource = normalizeWillpowerResource(raw.resource ?? raw.targetResource ?? raw.stat, 'hp');
    const target = String(raw.target || (kind === 'attack' ? 'enemy' : kind === 'special' ? 'any' : 'ally')).toLowerCase();
    const area = normalizeArea(raw.area ?? raw.aoe ?? raw.areaTemplate, {
        defaultOrigin: target === 'self' ? 'self' : 'target',
        maxRadius: TC_AREA_MAX_RADIUS,
    });
    const range = area && area.origin === 'target' && raw.range == null
        ? 6
        : kind === 'buff' ? clampInt(raw.range, 0, 24)
            : kind === 'special' ? (raw.range == null ? 6 : clampInt(raw.range, 1, 24))
                : clampInt(raw.range, 1, 24) || 1;
    const safeDamage = passive || noncombat || utility ? '' : String(raw.damage || '').trim().slice(0, 40);
    const safeWillpowerDamage = passive || noncombat || utility
        ? ''
        : String(raw.willpowerDamage ?? raw.willDamage ?? '').trim().slice(0, 40);
    const safeHeal = passive || noncombat || utility
        ? ''
        : String(raw.heal || (kind === 'heal' ? '1d8+2' : '')).trim().slice(0, 40);
    const descDamageType = String(raw.damageType || '').trim()
        || (String(raw.description || '').match(/\b(slashing|piercing|bludgeoning|fire|cold|acid|lightning|necrotic|radiant|force|psychic|poison|thunder|arts)\b/i)?.[1] || '');
    return {
        id: String(raw.id || `skill-${slug(name, `skill-${index + 1}`)}`).slice(0, 60),
        name,
        description: String(raw.description || raw.effect || '').slice(0, 500),
        kind,
        intent: intent || kind,
        intentSource: String(raw.intentSource || (explicitIntent ? 'explicit' : inferred ? inferred.confidence : '')).slice(0, 20),
        resource,
        target,
        range,
        area,
        damage: safeDamage,
        damageType: descDamageType.slice(0, 20),
        willpowerDamage: safeWillpowerDamage,
        willpowerOutcome: normalizeWillpowerOutcome(raw.willpowerOutcome ?? raw.willOutcome, 'defeat'),
        heal: safeHeal,
        acBonus: Number(raw.acBonus) || 0,
        attackBonus: Number(raw.attackBonus) || 0,
        damageBonus: Number(raw.damageBonus) || 0,
        damageReduction: Math.max(0, Number(raw.damageReduction) || 0),
        scale: normalizeCombatScale(raw.scale),
        condition: normalizeCombatCondition(raw.condition),
        bonusAction: !!raw.bonusAction,
        rounds: clampInt(raw.rounds, 1, 10) || 2,
        save: String(raw.save || '').toLowerCase().slice(0, 12),
        saveDC: raw.saveDC == null ? null : clampInt(raw.saveDC, 5, 40),
        saveEffect: String(raw.saveEffect || (safeDamage ? 'half' : 'negate')).toLowerCase() === 'negate' ? 'negate' : 'half',
        telegraphed: raw.telegraphed === true,
        spell: raw.spell === true,
        slotLevel: raw.slotLevel == null ? null : clampInt(raw.slotLevel, 0, 9),
        slotKey: String(raw.slotKey || ''),
        utility,
        noncombat,
        passive,
        trigger: passive ? normalizePassiveTrigger(raw.trigger) : null,
        unlimited,
        maxUses: unlimited ? 0 : maxUses,
        uses: unlimited ? 0 : (raw.uses == null ? maxUses : clampInt(raw.uses, 0, maxUses)),
        effectTemplate: Array.isArray(raw.effectTemplate)
            ? raw.effectTemplate.filter(entry => entry && typeof entry === 'object').slice(0, 16)
            : null,
        registryId: String(raw.registryId || '').slice(0, 80),
        registryStatus: String(raw.registryStatus || '').slice(0, 20),
        source: String(raw.source || ''),
        synthetic: raw.synthetic === true,
        side,
    };
}

/**
 * Normalize an arbitrary skill list through the same rules used by the engine.
 * Exported for resolver/transformation loadout validation and tests.
 * @param {unknown} rawSkills
 * @param {'player'|'enemy'|'ally'} side
 * @returns {object[]}
 */
export function normalizeSkillList(rawSkills, side) {
    return (Array.isArray(rawSkills) ? rawSkills : [])
        .filter(skill => skill && skill.noncombat !== true && skill.intent !== 'noncombat')
        .slice(0, 8)
        .map((skill, index) => normalizeSkill(skill, index, side))
        .filter(skill => skill && skill.noncombat !== true);
}

function normalizeItem(raw, index) {
    if (!raw || typeof raw !== 'object') return null;
    const name = String(raw.name || `Item ${index + 1}`).trim().slice(0, 80);
    const maxUses = clampInt(raw.maxUses ?? raw.uses ?? 1, 0, 99);
    const kind = ['heal', 'buff', 'special'].includes(String(raw.kind || '').toLowerCase())
        ? String(raw.kind).toLowerCase()
        : 'heal';
    const rawTarget = String(raw.target || (kind === 'special' ? 'any' : 'ally')).toLowerCase();
    const target = ['ally', 'enemy', 'any'].includes(rawTarget) ? rawTarget : (kind === 'special' ? 'any' : 'ally');
    const area = normalizeArea(raw.area ?? raw.aoe ?? raw.areaTemplate, {
        defaultOrigin: target === 'self' ? 'self' : 'target',
        maxRadius: TC_AREA_MAX_RADIUS,
    });
    return {
        id: String(raw.id || `item-${slug(name, `item-${index + 1}`)}`).slice(0, 60),
        name,
        description: String(raw.description || '').slice(0, 300),
        kind,
        resource: normalizeWillpowerResource(raw.resource ?? raw.stat, 'hp'),
        target,
        amount: String(raw.amount || raw.heal || ((raw.kind || 'heal') === 'heal' ? '2d4+2' : '')).slice(0, 40),
        acBonus: Number(raw.acBonus) || 0,
        attackBonus: Number(raw.attackBonus) || 0,
        damageBonus: Number(raw.damageBonus) || 0,
        damageReduction: Math.max(0, Number(raw.damageReduction) || 0),
        scale: normalizeCombatScale(raw.scale),
        condition: normalizeCombatCondition(raw.condition),
        rounds: clampInt(raw.rounds, 1, 10) || 2,
        maxUses,
        uses: raw.uses == null ? maxUses : clampInt(raw.uses, 0, maxUses),
        range: raw.range == null ? (area && area.origin === 'target' ? 6 : 0) : clampInt(raw.range, 0, 12),
        area,
        effectTemplate: Array.isArray(raw.effectTemplate)
            ? raw.effectTemplate.filter(entry => entry && typeof entry === 'object').slice(0, 16)
            : null,
        registryId: String(raw.registryId || '').slice(0, 80),
        source: String(raw.source || ''),
    };
}

function normalizeAffinityList(raw) {
    return [...new Set(
        (Array.isArray(raw) ? raw : [])
            .map(entry => String(entry || '').trim().toLowerCase())
            .filter(Boolean),
    )].slice(0, 16);
}

/**
 * Normalize a unit seed (from the memo parser, encounter agent, or tests).
 * @param {object} seed
 * @param {{ index: number, side: string, idPrefix?: string }} meta
 * @returns {object}
 */
export function normalizeUnitSeed(seed, meta) {
    const side = ['player', 'enemy', 'ally'].includes(seed?.side) ? seed.side : meta.side;
    const index = meta.index;
    const name = String(seed?.name || `Combatant ${index + 1}`).trim().slice(0, 80);
    const maxHp = clampIntOr(seed?.maxHp ?? seed?.hp, 12, 1, 999);
    const hp = Math.max(1, clampIntOr(seed?.hp, maxHp, 0, maxHp));
    const dexMod = Number(seed?.stats?.dexMod);
    const statMod = Number.isFinite(dexMod) ? dexMod : 0;
    const initiativeBonus = Number.isFinite(Number(seed?.initiativeBonus))
        ? clampInt(seed.initiativeBonus, -10, 20)
        : clampInt(statMod, -10, 20);
    const attackBonus = Number.isFinite(Number(seed?.attackBonus))
        ? clampInt(seed.attackBonus, -10, 30)
        : 3;
    const attackRange = clampInt(seed?.attackRange, 1, 24) || 1;
    const speed = clampIntOr(seed?.speed, clampIntOr(meta?.defaultSpeed, TC_DEFAULT_MOVEMENT, 1, 30), 1, 30);
    const skills = (Array.isArray(seed?.skills) ? seed.skills : [])
        .filter(skill => skill && skill.noncombat !== true && skill.intent !== 'noncombat')
        .map((skill, skillIndex) => normalizeSkill(skill, skillIndex, side))
        .filter(skill => skill && skill.noncombat !== true);
    const items = (Array.isArray(seed?.items) ? seed.items : [])
        .map((item, itemIndex) => normalizeItem(item, itemIndex))
        .filter(Boolean);
    const prefix = meta.idPrefix || (side === 'player' ? 'pc' : side === 'ally' ? 'ally' : 'enemy');
    const stats = {
        str: clampIntOr(seed?.stats?.str, 10, 1, 30),
        dex: clampIntOr(seed?.stats?.dex, 10, 1, 30),
        con: clampIntOr(seed?.stats?.con, 10, 1, 30),
        int: clampIntOr(seed?.stats?.int, 10, 1, 30),
        wis: clampIntOr(seed?.stats?.wis, 10, 1, 30),
        cha: clampIntOr(seed?.stats?.cha, 10, 1, 30),
        dexMod: Number.isFinite(dexMod) ? clampInt(dexMod, -10, 20) : Math.floor((clampIntOr(seed?.stats?.dex, 10, 1, 30) - 10) / 2),
    };
    for (const key of ['str', 'con', 'int', 'wis', 'cha']) {
        const explicit = Number(seed?.stats?.[`${key}Mod`]);
        stats[`${key}Mod`] = Number.isFinite(explicit)
            ? clampInt(explicit, -10, 20)
            : Math.floor((stats[key] - 10) / 2);
    }
    const fortSave = Number.isFinite(Number(seed?.saves?.fort ?? seed?.fortSave))
        ? clampInt(seed?.saves?.fort ?? seed?.fortSave, -10, 30)
        : stats.conMod;
    const refSave = Number.isFinite(Number(seed?.saves?.ref ?? seed?.refSave))
        ? clampInt(seed?.saves?.ref ?? seed?.refSave, -10, 30)
        : stats.dexMod;
    const willSave = Number.isFinite(Number(seed?.saves?.will ?? seed?.willpowerSave ?? seed?.willSave ?? seed?.stats?.willSave))
        ? clampInt(seed?.saves?.will ?? seed?.willpowerSave ?? seed?.willSave ?? seed?.stats?.willSave, -10, 30)
        : 0;
    const hasExplicitMaxWillpower = seed?.maxWillpower != null || seed?.maxWill != null;
    const explicitMaxWillpower = Number(seed?.maxWillpower ?? seed?.maxWill);
    const maxWillpower = hasExplicitMaxWillpower && Number.isFinite(explicitMaxWillpower)
        ? clampInt(explicitMaxWillpower, 0, 250)
        : deriveMaxWillpower(maxHp, stats.wisMod, willSave, meta?.willpowerMaxPercent);
    const explicitWillpower = Number(seed?.willpower ?? seed?.will);
    const willpower = Number.isFinite(explicitWillpower)
        ? clampInt(explicitWillpower, 0, maxWillpower)
        : maxWillpower;
    const attackResource = normalizeWillpowerResource(seed?.attackResource, 'hp');
    const damage = String(seed?.damage || '1d6').slice(0, 40);
    const damageType = String(seed?.damageType || '').slice(0, 20);
    const explicitTier = normalizeEnemyTier(seed?.tier);
    const tier = explicitTier || (side === 'enemy' ? inferEnemyTierFromStats({ ...seed, maxHp, attackBonus }) : '');
    const isBoss = seed?.isBoss === true || (side === 'enemy' && (tier === 'boss' || tier === 'legendary'));
    const rawAttacks = Array.isArray(seed?.attacks) && seed.attacks.length
        ? seed.attacks.slice(0, 3).map(entry => ({
            bonus: Number.isFinite(Number(entry?.bonus)) ? clampInt(entry.bonus, -10, 30) : attackBonus,
            damage: String(entry?.damage || damage).slice(0, 40),
            damageType: String(entry?.damageType || damageType).slice(0, 20),
            offhand: entry?.offhand === true,
        }))
        : (() => {
            const explicitApr = clampIntOr(seed?.apr, 0, 0, 3);
            const count = explicitApr || 1;
            const list = [{ bonus: attackBonus, damage, damageType, offhand: false }];
            for (let i = 1; i < count; i += 1) {
                list.push({ bonus: clampInt(attackBonus - 5, -10, 30), damage, damageType, offhand: i === 2 });
            }
            return list;
        })();
    const rowRaw = String(seed?.row || '').trim().toLowerCase();
    const row = rowRaw === 'back' || rowRaw === 'front' ? rowRaw : (attackRange > 1 ? 'back' : 'front');
    const defaultLegRes = isBoss ? (TC_ENEMY_TIERS[tier]?.legendaryResistances ?? 2) : 0;
    const maxLegRes = clampIntOr(seed?.bossMeta?.maxLegendaryResistances ?? seed?.legendaryResistances, defaultLegRes, 0, 5);
    const curLegRes = clampIntOr(seed?.bossMeta?.legendaryResistances, maxLegRes, 0, maxLegRes);

    const unit = {
        id: String(seed?.id || `${prefix}-${index + 1}`).slice(0, 60),
        name,
        classLabel: String(seed?.classLabel || seed?.className || '').slice(0, 80),
        side,
        originalSide: side,
        sideChanged: false,
        tier,
        isBoss,
        row,
        isPlayerCharacter: seed?.isPlayerCharacter === true,
        x: 0,
        y: 0,
        hp,
        maxHp,
        willpower,
        maxWillpower,
        saves: { fort: fortSave, ref: refSave, will: willSave },
        willpowerSave: willSave,
        willpowerImmune: maxWillpower === 0,
        willpowerBroken: false,
        willpowerOutcome: '',
        willpowerBreakSource: '',
        willpowerBreakAt: 0,
        resistances: normalizeAffinityList(seed?.resistances),
        vulnerabilities: normalizeAffinityList(seed?.vulnerabilities),
        immunities: normalizeAffinityList(seed?.immunities),
        downed: false,
        stabilized: false,
        deathSaves: { successes: 0, failures: 0 },
        defeatCause: '',
        incapacitated: false,
        surrendered: Boolean(seed?.surrendered),
        observing: Boolean(seed?.observing),
        switchedSides: Boolean(seed?.switchedSides),
        transform: null,
        ac: clampIntOr(seed?.ac, 12, 1, 40),
        attackBonus,
        attackRange,
        weaponName: String(seed?.weaponName || '').slice(0, 60),
        attacks: rawAttacks,
        apr: rawAttacks.length,
        damage,
        damageType,
        attackResource,
        willpowerDamage: String(seed?.willpowerDamage ?? seed?.willDamage ?? '').trim().slice(0, 40),
        attackWillpowerOutcome: normalizeWillpowerOutcome(seed?.attackWillpowerOutcome ?? seed?.willOutcome, 'defeat'),
        spellAttackBonus: seed?.spellAttackBonus == null
            || String(seed.spellAttackBonus).trim() === ''
            || !Number.isFinite(Number(seed.spellAttackBonus))
            ? null
            : clampInt(seed.spellAttackBonus, -10, 30),
        spellSaveDC: seed?.spellSaveDC == null
            || String(seed.spellSaveDC).trim() === ''
            || !Number.isFinite(Number(seed.spellSaveDC))
            ? null
            : clampInt(seed.spellSaveDC, 1, 40),
        initiativeBonus,
        initiative: 0,
        speed,
        dashBonus: 0,
        movementUsed: 0,
        actionUsed: false,
        bonusUsed: false,
        reactionUsed: false,
        doneForRound: Boolean(seed?.observing || seed?.surrendered),
        defending: false,
        surprised: false,
        defeated: Boolean(seed?.defeated),
        fled: Boolean(seed?.fled),
        moraleCheckedRound: 0,
        bossMeta: isBoss ? {
            legendaryResistances: curLegRes,
            maxLegendaryResistances: maxLegRes,
            bloodiedTriggered: seed?.bossMeta?.bloodiedTriggered === true,
            extraActionUsedRound: Number(seed?.bossMeta?.extraActionUsedRound) || 0,
            activeTelegraph: seed?.bossMeta?.activeTelegraph || null,
        } : null,
        statuses: (Array.isArray(seed?.statuses) ? seed.statuses : [])
            .map(status => normalizeStatus({ ...status, carriedOver: status?.carriedOver !== false }))
            .filter(Boolean),
        passiveUsage: {},
        skills,
        spellSlots: seed?.spellSlots && typeof seed.spellSlots === 'object' && !Array.isArray(seed.spellSlots)
            ? Object.fromEntries(Object.entries(seed.spellSlots).map(([key, pool]) => [key, {
                current: Math.max(0, Number(pool?.current) || 0),
                max: Math.max(0, Number(pool?.max) || 0),
            }]))
            : {},
        items,
        inventory: (Array.isArray(seed?.inventory) ? seed.inventory : [])
            .filter(entry => entry && typeof entry === 'object')
            .slice(0, 30)
            .map(entry => ({
                name: String(entry.name || '').slice(0, 80),
                description: String(entry.description || '').slice(0, 300),
                section: String(entry.section || '').slice(0, 20),
                equipped: !!entry.equipped,
                rarity: String(entry.rarity || '').slice(0, 20),
                quantity: clampIntOr(entry.quantity, 1, 1, 99),
            }))
            .filter(entry => entry.name),
        stats,
        level: clampInt(seed?.level, 1, 30) || 1,
        notes: String(seed?.notes || '').slice(0, 500),
        color: safeUnitColor(seed?.color, TC_SIDE_COLORS[side] || TC_SIDE_COLORS.enemy),
        glyph: String(seed?.glyph || makeUnitGlyph(name)).slice(0, 3),
        source: seed?.source || '',
    };
    ensureSpellSlots(unit);
    return unit;
}

/**
 * Find a free walkable cell near an anchor. Used for deployment and tests.
 * @param {object} state
 * @param {number} anchorX
 * @param {number} anchorY
 * @param {Set<string>} occupied
 * @returns {{x:number,y:number}|null}
 */
export function findFreeCell(state, anchorX, anchorY, occupied = new Set()) {
    const startX = clampInt(anchorX, 0, state.grid.cols - 1);
    const startY = clampInt(anchorY, 0, state.grid.rows - 1);
    if (!occupied.has(cellKey(startX, startY)) && isWalkableTerrain(state, startX, startY)) {
        return { x: startX, y: startY };
    }
    const maxRadius = Math.max(state.grid.rows, state.grid.cols);
    for (let radius = 1; radius <= maxRadius; radius += 1) {
        for (let dy = -radius; dy <= radius; dy += 1) {
            for (let dx = -radius; dx <= radius; dx += 1) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
                const x = startX + dx;
                const y = startY + dy;
                if (!inBounds(state, x, y)) continue;
                if (!isWalkableTerrain(state, x, y)) continue;
                const key = cellKey(x, y);
                if (occupied.has(key)) continue;
                return { x, y };
            }
        }
    }
    return null;
}

/**
 * Deploy players/allies on the left band and enemies on the right band using
 * context-aware engagement distance so melee units aren't stranded 13+ cells apart.
 * @param {object} state
 * @param {object[]} units
 * @param {() => number} rng
 */
export function placeUnits(state, units, rng = Math.random) {
    const occupied = new Set();
    const groups = [
        units.filter(unit => unit.side === 'player'),
        units.filter(unit => unit.side === 'ally'),
        units.filter(unit => unit.side === 'enemy'),
    ];
    const placeGroup = (group, xCandidates) => {
        const center = Math.floor(state.grid.rows / 2);
        group.forEach((unit, index) => {
            const preferredY = center + (index % 2 === 0 ? Math.ceil(index / 2) : -Math.ceil(index / 2));
            let placed = null;
            for (const x of xCandidates) {
                placed = findFreeCell(state, x, preferredY, occupied);
                if (placed) break;
            }
            if (!placed) {
                for (let y = 0; y < state.grid.rows && !placed; y += 1) {
                    for (let x = 0; x < state.grid.cols && !placed; x += 1) {
                        if (isWalkableTerrain(state, x, y) && !occupied.has(cellKey(x, y))) placed = { x, y };
                    }
                }
            }
            if (!placed) {
                unit.x = 0;
                unit.y = 0;
                unit.fled = true;
                return;
            }
            unit.x = placed.x;
            unit.y = placed.y;
            occupied.add(cellKey(placed.x, placed.y));
            void rng;
        });
    };

    const cols = Math.max(5, Number(state.grid?.cols) || 15);
    const rangeCfg = resolveEngagementRange(state.terrainTheme, state.engagementRange, Boolean(state.surprise));
    const idealSpan = Math.min(cols - 3, Math.round((rangeCfg.min + rangeCfg.max) / 2));
    const mid = Math.floor((cols - 1) / 2);
    const playerX = clampInt(mid - Math.ceil(idealSpan / 2), 1, Math.max(1, cols - 4));
    const enemyX = clampInt(playerX + idealSpan, Math.min(cols - 2, playerX + 2), cols - 2);
    const allyX = clampInt(playerX + 1, 0, Math.max(0, enemyX - 2));

    placeGroup(groups[0], [playerX, Math.max(0, playerX - 1), Math.min(cols - 1, playerX + 1)]);
    placeGroup(groups[1], [allyX, playerX, Math.max(0, playerX - 1)]);
    placeGroup(groups[2], [enemyX, Math.min(cols - 1, enemyX + 1), Math.max(0, enemyX - 1)]);
}

// ── Deployment / Pre-Battle Roster Review phase ──────────────────────────────

/**
 * Start a pre-battle deployment & roster review phase. Player units may be
 * repositioned inside the left deployment lane (Tactical) or switched between
 * Front/Back rows (Traditional), and stray enemies can be removed or marked Boss
 * before Round 1 begins.
 * @param {object} state
 * @param {{ columns?: number }} [options]
 * @returns {boolean}
 */
export function beginDeployment(state, options = {}) {
    if (!state || state.status !== 'active') return false;
    const players = state.units.filter(unit => unit.side === 'player' && !unit.defeated && !unit.fled);
    if (!players.length) return false;
    const maxPlayerX = players.reduce((best, unit) => Math.max(best, Number(unit.x) || 0), 1);
    const gridCols = Number(state.grid?.cols) || 4;
    const configured = Number(options.columns);
    const columns = Number.isFinite(configured)
        ? clampInt(configured, 1, Math.max(1, gridCols - 1))
        : Math.max(2, Math.min(Math.max(2, gridCols - 2), Math.max(Math.ceil(gridCols * 0.25), maxPlayerX + 2)));
    state.deployment = {
        active: true,
        maxX: columns - 1,
        columns,
        startedAt: Date.now(),
    };
    state.phase = 'player';
    state.pendingAgentUnitIds = [];
    state.turnIndex = 0;
    addLog(
        state,
        'deployment',
        state.theater
            ? 'Pre-battle review: confirm the enemy roster and Front/Back rows, then start battle.'
            : `Deployment: review the roster and position player units within the left ${columns} column${columns === 1 ? '' : 's'}.`,
        null,
    );
    return true;
}

/**
 * Pre-Battle Roster Review helper: remove a stray/unwanted enemy before battle starts.
 * @param {object} state
 * @param {string} unitId
 * @returns {{ ok: boolean, error?: string }}
 */
export function removeUnitDuringDeployment(state, unitId) {
    if (!state || state.status !== 'active') return { ok: false, error: 'The encounter is over.' };
    if (!state.deployment?.active) return { ok: false, error: 'Roster edits are only allowed before Round 1 starts.' };
    const idx = state.units.findIndex(u => u.id === unitId);
    if (idx < 0) return { ok: false, error: 'Unit not found.' };
    const target = state.units[idx];
    if (target.side === 'player') return { ok: false, error: 'Player units cannot be removed from the roster.' };
    const remainingEnemies = state.units.filter(u => u.side === 'enemy' && u.id !== unitId);
    if (target.side === 'enemy' && remainingEnemies.length === 0) {
        return { ok: false, error: 'At least one enemy must remain in the encounter.' };
    }
    state.units.splice(idx, 1);
    state.initiativeOrder = (state.initiativeOrder || []).filter(entry => entry !== unitId && entry !== `${unitId}::boss-extra`);
    addLog(state, 'deployment', `Removed ${target.name} from the pre-battle roster.`, null);
    return { ok: true };
}

/**
 * Pre-Battle Roster Review helper: toggle Boss mechanics on an enemy unit.
 * @param {object} state
 * @param {string} unitId
 * @param {boolean} [forceValue]
 * @returns {{ ok: boolean, isBoss?: boolean, error?: string }}
 */
export function toggleUnitBossDuringDeployment(state, unitId, forceValue) {
    if (!state || state.status !== 'active') return { ok: false, error: 'The encounter is over.' };
    if (!state.deployment?.active) return { ok: false, error: 'Roster edits are only allowed before Round 1 starts.' };
    const unit = getUnitById(state, unitId);
    if (!unit || unit.side !== 'enemy') return { ok: false, error: 'Only enemy units can be marked as Boss.' };
    const next = typeof forceValue === 'boolean' ? forceValue : !unit.isBoss;
    unit.isBoss = next;
    if (next) {
        if (unit.tier !== 'boss' && unit.tier !== 'legendary') unit.tier = 'boss';
        const charges = TC_ENEMY_TIERS[unit.tier]?.legendaryResistances ?? 2;
        unit.bossMeta = unit.bossMeta || {
            legendaryResistances: charges,
            maxLegendaryResistances: charges,
            bloodiedTriggered: false,
            extraActionUsedRound: 0,
            activeTelegraph: null,
        };
    } else {
        if (unit.tier === 'boss') unit.tier = 'elite';
        unit.bossMeta = null;
    }
    addLog(state, 'deployment', `${unit.name} is now ${next ? 'marked as a Boss' : 'a standard enemy'}.`, unit.id);
    return { ok: true, isBoss: next };
}

/**
 * Pre-Battle Roster Review helper: place a player unit in Front or Back row (Traditional).
 * @param {object} state
 * @param {string} unitId
 * @param {'front'|'back'} row
 * @returns {{ ok: boolean, row?: string, error?: string }}
 */
export function setUnitRowDuringDeployment(state, unitId, row) {
    if (!state || state.status !== 'active') return { ok: false, error: 'The encounter is over.' };
    if (!state.deployment?.active) return { ok: false, error: 'Row deployment edits are only allowed before Round 1 starts.' };
    const unit = getUnitById(state, unitId);
    if (!unit || unit.side !== 'player') return { ok: false, error: 'Only player units can change starting row.' };
    const nextRow = row === 'back' ? 'back' : 'front';
    unit.row = nextRow;
    addLog(state, 'deployment', `${unit.name} deploys to the ${nextRow} row.`, unit.id);
    return { ok: true, row: nextRow };
}

/**
 * @param {object} state
 * @returns {{ x: number, y: number }[]}
 */
export function getDeploymentCells(state) {
    const cells = [];
    if (!state?.deployment?.active) return cells;
    const maxX = clampInt(state.deployment.maxX, 0, state.grid.cols - 1);
    for (let y = 0; y < state.grid.rows; y += 1) {
        for (let x = 0; x <= maxX; x += 1) {
            if (isWalkableTerrain(state, x, y)) cells.push({ x, y });
        }
    }
    return cells;
}

/**
 * Move one player unit to a deployment cell.
 * @param {object} state
 * @param {string} unitId
 * @param {number} x
 * @param {number} y
 * @returns {{ ok: boolean, error?: string }}
 */
export function deployUnit(state, unitId, x, y) {
    if (!state || state.status !== 'active') return { ok: false, error: 'The encounter is over.' };
    if (!state.deployment?.active) return { ok: false, error: 'Deployment is not active.' };
    const unit = getUnitById(state, unitId);
    if (!unit || unit.side !== 'player') return { ok: false, error: 'Only player units can be deployed.' };
    if (unit.defeated || unit.fled) return { ok: false, error: `${unit.name} cannot deploy.` };
    if (!inBounds(state, x, y)) return { ok: false, error: 'That cell is outside the grid.' };
    if (x > Number(state.deployment.maxX)) return { ok: false, error: 'That cell is outside the deployment lane.' };
    if (!isWalkableTerrain(state, x, y)) return { ok: false, error: 'That cell is impassable terrain.' };
    const occupant = state.units.find(other => other.id !== unit.id && !other.defeated && !other.fled && other.x === x && other.y === y);
    if (occupant) return { ok: false, error: `${occupant.name} is standing there.` };
    const from = { x: unit.x, y: unit.y };
    unit.x = x;
    unit.y = y;
    addLog(state, 'deployment', `${unit.name} deploys from (${from.x},${from.y}) to (${x},${y}).`, unit.id);
    return { ok: true };
}

/**
 * End deployment and hand the first turn to the normal turn-order logic.
 * @param {object} state
 * @returns {boolean}
 */
export function finishDeployment(state) {
    if (!state?.deployment?.active) return false;
    state.deployment.active = false;
    state.deployment.finishedAt = Date.now();
    if (state.turnStyle === 'initiative') {
        syncBossExtraInitiativeSlots(state);
        state.turnIndex = 0;
        state.pendingAgentUnitIds = [];
        advanceTurnPointerToLiving(state);
        const active = getActiveUnit(state);
        state.phase = active && isUnitAiControlled(state, active) ? 'enemy' : 'player';
        state.pendingAgentUnitIds = state.phase === 'enemy' ? collectConsecutiveAgentUnits(state) : [];
    } else {
        const humanPlayers = getPlayerControlledUnits(state);
        const aiFriendlies = state.units.filter(u =>
            (u.side === 'ally' || (u.side === 'player' && isUnitAiControlled(state, u)))
            && !u.summoned && !u.defeated && !u.fled && !u.downed && !u.observing && !u.surrendered,
        );
        if (!humanPlayers.length && aiFriendlies.length) {
            state.phase = 'enemy';
            state.pendingAgentUnitIds = getAgentControlledUnits(state)
                .filter(unit => !isSurprisedThisRound(state, unit) && !unit.doneForRound && !isStunned(unit))
                .map(unit => unit.id);
        } else {
            state.phase = 'player';
            state.pendingAgentUnitIds = [];
        }
    }
    addLog(state, 'deployment', 'Deployment complete. Battle begins.', null);
    return true;
}

// ── Initiative & turn flow ───────────────────────────────────────────────────

const BOSS_EXTRA_SUFFIX = '::boss-extra';

export function isBossExtraSlot(entryId) {
    return String(entryId || '').endsWith(BOSS_EXTRA_SUFFIX);
}

export function baseSlotUnitId(entryId) {
    return String(entryId || '').replace(/::boss-extra$/, '');
}

/**
 * True when the player character (or any player unit if no explicit PC flag is
 * present) is currently standing back as a non-combatant observer.
 * @param {object} state
 * @returns {boolean}
 */
export function hasObservingPlayer(state) {
    if (!state || !Array.isArray(state.units)) return false;
    const hasExplicitPc = state.units.some(unit => unit && unit.isPlayerCharacter === true);
    if (hasExplicitPc) return state.units.some(unit => unit && unit.isPlayerCharacter === true && unit.observing === true);
    return state.units.some(unit => unit && unit.side === 'player' && unit.observing === true);
}

/**
 * True when a unit should be driven by the combat agent / AI runner instead of
 * direct player input. Enemies and non-party allies are always AI-controlled;
 * non-PC party members become AI-controlled when Observer Mode auto-control is
 * enabled while the PC is observing.
 * @param {object} state
 * @param {object} unit
 * @returns {boolean}
 */
export function isUnitAiControlled(state, unit) {
    if (!unit) return false;
    if (unit.side === 'enemy' || unit.side === 'ally') return true;
    if (unit.side === 'player'
        && state?.observerAutoControlAllies === true
        && hasObservingPlayer(state)
        && !unit.isPlayerCharacter
        && !unit.observing) {
        return true;
    }
    return false;
}

function syncBossExtraInitiativeSlots(state) {
    if (!state || !Array.isArray(state.initiativeOrder)) return;
    const baseEntries = state.initiativeOrder.filter(id => !isBossExtraSlot(id));
    const entries = baseEntries.map(id => {
        const unit = getUnitById(state, id);
        return {
            id,
            init: Number(unit?.initiative) || 0,
            sideOrder: unit?.side === 'player' ? 0 : unit?.side === 'ally' ? 1 : 2,
            name: unit?.name || id,
        };
    });
    for (const unit of state.units || []) {
        if (unit.defeated || unit.fled || unit.downed || unit.observing || unit.surrendered) continue;
        if (isBossOutnumbered(state, unit)) {
            entries.push({
                id: `${unit.id}${BOSS_EXTRA_SUFFIX}`,
                init: Math.floor((Number(unit.initiative) || 0) / 2),
                sideOrder: 2.5,
                name: `${unit.name} (Extra)`,
            });
        }
    }
    entries.sort((a, b) => (b.init - a.init)
        || (a.sideOrder - b.sideOrder)
        || a.name.localeCompare(b.name));
    state.initiativeOrder = entries.map(e => e.id);
}

export function getUnitById(state, unitId) {
    const cleanId = baseSlotUnitId(unitId);
    return state.units.find(unit => unit.id === cleanId) || null;
}

export function livingUnits(state, side = null) {
    return state.units.filter(unit =>
        !unit.defeated && !unit.fled && !unit.downed && !unit.observing && !unit.surrendered
        && (side == null || unit.side === side),
    );
}

export function getActiveUnit(state) {
    if (state.turnStyle === 'phase') return null;
    const id = state.initiativeOrder?.[state.turnIndex];
    return id ? getUnitById(state, id) : null;
}

export function getPlayerControlledUnits(state) {
    return livingUnits(state, 'player').filter(unit => !isUnitAiControlled(state, unit));
}

export function getAgentControlledUnits(state) {
    return state.units
        .filter(unit => isUnitAiControlled(state, unit))
        .filter(unit => !unit.defeated && !unit.fled && !unit.downed && !unit.observing && !unit.surrendered);
}

export function rollInitiative(state, rng = Math.random) {
    for (const unit of state.units) {
        unit.initiative = rollDie(20, rng) + (Number(unit.initiativeBonus) || 0);
    }
    const sideOrder = { player: 0, ally: 1, enemy: 2 };
    const entries = [];
    for (const unit of state.units) {
        if (unit.defeated || unit.observing || unit.surrendered) continue;
        entries.push({
            id: unit.id,
            init: unit.initiative,
            sideOrder: sideOrder[unit.side] ?? 9,
            name: unit.name,
        });
        if (isBossOutnumbered(state, unit)) {
            entries.push({
                id: `${unit.id}${BOSS_EXTRA_SUFFIX}`,
                init: Math.floor(unit.initiative / 2),
                sideOrder: 2.5,
                name: `${unit.name} (Extra)`,
            });
        }
    }
    state.initiativeOrder = entries
        .sort((a, b) => (b.init - a.init)
            || (a.sideOrder - b.sideOrder)
            || a.name.localeCompare(b.name))
        .map(entry => entry.id);
    return state.initiativeOrder;
}

function resolveDeathSave(unit, state, rng) {
    if (!unit || !unit.downed || unit.defeated || unit.fled) return;
    unit.deathSaves = unit.deathSaves && typeof unit.deathSaves === 'object'
        ? unit.deathSaves
        : { successes: 0, failures: 0 };
    if (unit.stabilized) {
        unit.actionUsed = true;
        unit.bonusUsed = true;
        unit.doneForRound = true;
        return;
    }
    const pacing = getCombatPacingConfig(state?.rules?.pacingPreset);
    const roll = rollDie(20, rng);
    if (roll === 20) {
        unit.downed = false;
        unit.stabilized = false;
        unit.hp = 1;
        unit.deathSaves = { successes: 0, failures: 0 };
        addLog(state, 'death-save', `${unit.name} rolls a Natural 20 on their death save and regains consciousness with 1 HP!`, unit.id);
        return;
    }
    if (roll === 1) {
        unit.deathSaves.failures = Math.min(pacing.deathSaveMaxFails, (Number(unit.deathSaves.failures) || 0) + 2);
        addLog(state, 'death-save', `${unit.name} rolls a Natural 1 on their death save (2 failures: ${unit.deathSaves.failures}/${pacing.deathSaveMaxFails})!`, unit.id);
    } else if (roll >= pacing.deathSaveDc) {
        unit.deathSaves.successes = Math.min(3, (Number(unit.deathSaves.successes) || 0) + 1);
        addLog(state, 'death-save', `${unit.name} passes a death save (${roll} vs DC ${pacing.deathSaveDc}: ${unit.deathSaves.successes}/3 successes).`, unit.id);
        if (unit.deathSaves.successes >= 3) {
            unit.stabilized = true;
            addLog(state, 'death-save', `${unit.name} stabilizes and is no longer bleeding out.`, unit.id);
        }
    } else {
        unit.deathSaves.failures = Math.min(pacing.deathSaveMaxFails, (Number(unit.deathSaves.failures) || 0) + 1);
        addLog(state, 'death-save', `${unit.name} fails a death save (${roll} vs DC ${pacing.deathSaveDc}: ${unit.deathSaves.failures}/${pacing.deathSaveMaxFails} failures).`, unit.id);
    }
    if (unit.deathSaves.failures >= pacing.deathSaveMaxFails) {
        unit.defeated = true;
        unit.downed = false;
        unit.defeatCause = 'death_saves';
        addLog(state, 'defeat', `${unit.name} succumbs to their wounds.`, unit.id);
    } else if (unit.downed) {
        unit.actionUsed = true;
        unit.bonusUsed = true;
        unit.doneForRound = true;
    }
}

/**
 * @param {object} unit
 * @param {object} state
 * @param {() => number} rng
 * @param {{ initial?: boolean }} [options]
 */
export function resetUnitForTurn(unit, state, rng, options = {}) {
    unit.movementUsed = 0;
    unit.dashBonus = 0;
    unit.actionUsed = false;
    unit.bonusUsed = false;
    unit.reactionUsed = false;
    unit.doneForRound = Boolean(unit.observing || unit.surrendered);
    unit.defending = false;
    if (!options.initial && !unit.observing && !unit.surrendered) {
        if (unit.downed) {
            resolveDeathSave(unit, state, rng);
        } else {
            tickStatuses(unit, state, rng);
        }
    }
}

function scaledStatusDamageExpression(status, state, unit) {
    if (!status?.scale) return String(status?.damage || '').trim();
    const context = buildCombatVariableContext(state, {
        unit,
        target: unit,
        statusId: status.scale.statusId || status.id,
    });
    const scaled = applyCombatScaleToEffect({
        type: 'damage',
        damage: status.damage || '',
        scale: status.scale,
    }, context);
    return String(scaled?.damage || status.damage || '').trim();
}

function tickStatuses(unit, state, rng) {
    if (!Array.isArray(unit.statuses) || !unit.statuses.length) return;
    const remaining = [];
    for (const status of unit.statuses) {
        const damageExpression = scaledStatusDamageExpression(status, state, unit);
        if (damageExpression && status.expiresAfterTurn !== true) {
            const stacks = Math.max(1, Number(status.stacks) || 1);
            const source = status.sourceId ? getUnitById(state, status.sourceId) : null;
            const rolled = rollCombatExpression(state, damageExpression, {
                unit: source || unit,
                target: unit,
                statusId: status.scale?.statusId || status.id,
                rng,
            }).total;
            const outgoing = rolled + getStatusDamageBonus(source, state, unit);
            const damage = Math.max(0, outgoing - getStatusDamageReduction(unit, state, source)) * stacks;
            if (damage > 0) {
                if (status.damageResource === 'willpower') {
                    applyWillpowerDamageToUnit(state, unit, damage, status.label, {
                        outcome: status.willpowerOutcome,
                    });
                } else if (status.damageResource === 'both') {
                    applyDamageToUnit(state, unit, damage, `${status.label}`, { rng, attackerId: source?.id, damageType: status.damageType || '' });
                    if (!unit.defeated && !unit.downed) {
                        applyWillpowerDamageToUnit(state, unit, damage, status.label, {
                            outcome: status.willpowerOutcome,
                        });
                    }
                } else {
                    applyDamageToUnit(state, unit, damage, `${status.label}`, { rng, attackerId: source?.id, damageType: status.damageType || '' });
                }
            }
        }
        if (Number(status.rounds) > 0) {
            status.rounds = Math.max(0, Number(status.rounds) - 1);
            if (status.rounds === 0 && status.behavior) status.expiresAfterTurn = true;
        } else if (status.behavior && status.expiresAfterTurn === true) {
            // A one-round control effect must survive the round-start decrement
            // so it can actually skip the affected unit's turn.
            if (!unit.defeated) addLog(state, 'status', `${status.label} fades from ${unit.name}.`, unit.id);
            continue;
        }
        status.carriedOver = false;
        const persistent = status.permanent === true || Number(status.durationMinutes) > 0;
        if (status.rounds > 0 || persistent || status.expiresAfterTurn === true) {
            if (!unit.defeated) remaining.push(status);
        } else if (!unit.defeated) {
            addLog(state, 'status', `${status.label} fades from ${unit.name}.`, unit.id);
        }
    }
    unit.statuses = remaining;
}

function statusScaleSteps(status, state, unit, target) {
    if (!status?.scale || !state) return 0;
    const context = buildCombatVariableContext(state, {
        unit,
        target,
        statusId: status.scale.statusId || status.id,
    });
    return evaluateCombatScale(status.scale, context);
}

export function getStatusAcBonus(unit, state = null, target = null) {
    return (unit?.statuses || []).reduce((sum, status) => {
        const stacks = Math.max(1, Number(status.stacks) || 1);
        const steps = statusScaleSteps(status, state, unit, target);
        return sum
            + (Number(status.acBonus) || 0) * stacks
            + (Number(status.scale?.acBonus) || 0) * steps;
    }, 0);
}

export function getStatusAttackBonus(unit, state = null, target = null) {
    return (unit?.statuses || []).reduce((sum, status) => {
        const stacks = Math.max(1, Number(status.stacks) || 1);
        const steps = statusScaleSteps(status, state, unit, target);
        return sum
            + (Number(status.attackBonus) || 0) * stacks
            + (Number(status.scale?.attackBonus) || 0) * steps;
    }, 0);
}

/**
 * Flat bonus to damage this unit deals. Buffs can scale with living enemies,
 * allies, missing HP, and the other supported combat variables.
 */
export function getStatusDamageBonus(unit, state = null, target = null) {
    return (unit?.statuses || []).reduce((sum, status) => {
        const stacks = Math.max(1, Number(status.stacks) || 1);
        const steps = statusScaleSteps(status, state, unit, target);
        return sum
            + (Number(status.damageBonus) || 0) * stacks
            + (Number(status.scale?.damageBonus) || 0) * steps;
    }, 0);
}

/**
 * Flat reduction applied to incoming damage.
 */
export function getStatusDamageReduction(unit, state = null, attacker = null) {
    return (unit?.statuses || []).reduce((sum, status) => {
        const stacks = Math.max(1, Number(status.stacks) || 1);
        const steps = statusScaleSteps(status, state, unit, attacker);
        return sum
            + (Number(status.damageReduction) || 0) * stacks
            + (Number(status.scale?.damageReduction) || 0) * steps;
    }, 0);
}

export function getStatusBehavior(unit, behavior) {
    if (!behavior) return null;
    return (unit?.statuses || []).find(status => status.behavior === behavior) || null;
}

function isStunned(unit) {
    return !!getStatusBehavior(unit, 'stunned');
}

export function getEffectiveAc(state, unit, attacker = null) {
    const terrain = getTerrain(state, unit.x, unit.y);
    return Math.max(1, (Number(unit.ac) || 10) + (Number(terrain.cover) || 0) + getStatusAcBonus(unit, state, attacker));
}

export function getEffectiveAttackBonus(state, unit, extra = 0, target = null) {
    const terrain = getTerrain(state, unit.x, unit.y);
    return (Number(unit.attackBonus) || 0) + (Number(terrain.attackBonus) || 0)
        + getStatusAttackBonus(unit, state, target) + (Number(extra) || 0);
}

/**
 * Spell attacks use the sheet's Spell Atk when present; weapon attacks and
 * unlabelled abilities keep the ordinary attack bonus. Terrain and status
 * modifiers apply equally to both.
 * @param {object} state
 * @param {object} unit
 * @param {object} source
 * @returns {number}
 */
export function getSourceAttackBonus(state, unit, source, target = null) {
    const normal = Number(unit?.attackBonus) || 0;
    const spell = unit?.spellAttackBonus == null ? NaN : Number(unit.spellAttackBonus);
    const base = source?.spell === true && Number.isFinite(spell) ? spell : normal;
    let scaledBonus = 0;
    if (source?.scale) {
        const context = buildCombatVariableContext(state, {
            unit,
            target,
            statusId: source.scale.statusId,
        });
        scaledBonus = (Number(source.scale.attackBonus) || 0) * evaluateCombatScale(source.scale, context);
    }
    return getEffectiveAttackBonus(
        state,
        unit,
        (Number(source?.attackBonus) || 0) + scaledBonus + base - normal,
        target,
    );
}

function applyHazardAtRoundStart(state, unit, rng) {
    if (!unit || unit.defeated || unit.fled || unit.downed) return;
    const terrain = getTerrain(state, unit.x, unit.y);
    if (terrain.id !== 'hazard') return;
    const tier = getEncounterTier(state);
    const dice = TC_ENEMY_TIERS[tier]?.hazardDice || '1d4';
    const damage = rollDice(dice, rng).total;
    addLog(state, 'hazard', `${unit.name} is caught in ${terrain.label.toLowerCase()} for ${damage} damage (${dice}).`, unit.id);
    applyDamageToUnit(state, unit, damage, 'Hazard', { rng });
}

function applyBehaviorAtRoundStart(state, rng) {
    for (const unit of livingUnits(state)) {
        if (isStunned(unit)) {
            unit.actionUsed = true;
            unit.doneForRound = true;
            addLog(state, 'status', `${unit.name} is stunned and cannot act.`, unit.id);
            continue;
        }
        if (getStatusBehavior(unit, 'confused') && rollDie(2, rng) === 1) {
            unit.actionUsed = true;
            unit.doneForRound = true;
            addLog(state, 'status', `${unit.name} is confused and loses the action.`, unit.id);
        }
    }
}

/**
 * Start a new round. At combat start pass `{ initial: true }` so statuses do not
 * tick before anyone has acted.
 * @param {object} state
 * @param {() => number} rng
 * @param {{ initial?: boolean }} [options]
 */
export function beginRound(state, rng = Math.random, options = {}) {
    if (state.status !== 'active') return state;
    state.round = options.initial ? 1 : (Number(state.round) || 1) + 1;
    state.turnIndex = 0;
    state.pendingAgentUnitIds = [];
    state.phase = state.turnStyle === 'phase' ? 'player' : 'enemy';
    if (state.round > 1) {
        state.surprise = null;
        for (const unit of state.units) unit.surprised = false;
        revertExpiredTransforms(state);
    }

    for (const unit of state.units) {
        if (unit.defeated || unit.fled) continue;
        resetUnitForTurn(unit, state, rng, { initial: !!options.initial });
    }
    if (options.initial) {
        // Conditions imported from [CHARACTER]/[PARTY] were already active
        // before this encounter. They tick once at the start of round 1.
        for (const unit of livingUnits(state)) {
            if ((unit.statuses || []).some(status => status.carriedOver === true)) {
                tickStatuses(unit, state, rng);
            }
        }
    } else {
        for (const unit of livingUnits(state)) applyHazardAtRoundStart(state, unit, rng);
        applyBehaviorAtRoundStart(state, rng);
    }
    for (const unit of livingUnits(state)) {
        applyPassiveTriggers(state, 'round-start', { unit, rng });
    }
    if (options.initial && !state.battleStartTriggered) {
        state.battleStartTriggered = true;
        for (const unit of livingUnits(state)) {
            applyPassiveTriggers(state, 'battle-start', { unit, rng });
        }
    }

    // If a DOT, death save, or hazard ended the fight, stop before assigning turns.
    if (checkEncounterEnd(state)) return state;

    if (state.turnStyle === 'initiative') {
        advanceTurnPointerToLiving(state);
        const slotId = state.initiativeOrder?.[state.turnIndex];
        const active = getActiveUnit(state);
        state.phase = active && isUnitAiControlled(state, active) ? 'enemy' : 'player';
        if (state.phase === 'enemy') {
            state.pendingAgentUnitIds = collectConsecutiveAgentUnits(state);
        }
        triggerTurnStart(state, active, rng, { isBossExtra: isBossExtraSlot(slotId) });
    } else {
        const humanPlayers = getPlayerControlledUnits(state);
        const aiFriendlies = state.units.filter(u =>
            (u.side === 'ally' || (u.side === 'player' && isUnitAiControlled(state, u)))
            && !u.summoned && !u.defeated && !u.fled && !u.downed && !u.observing && !u.surrendered,
        );
        if (!humanPlayers.length && aiFriendlies.length) {
            state.phase = 'enemy';
            state.pendingAgentUnitIds = getAgentControlledUnits(state)
                .filter(unit => !isSurprisedThisRound(state, unit) && !unit.doneForRound && !isStunned(unit))
                .map(unit => unit.id);
        } else {
            state.phase = 'player';
        }
        for (const unit of livingUnits(state)) triggerTurnStart(state, unit, rng);
    }
    addLog(state, 'round', `Round ${state.round} begins.`, null);
    return state;
}

function triggerTurnStart(state, unit, rng, options = {}) {
    if (!unit || unit.defeated || unit.fled || unit.downed || unit.observing || unit.surrendered) return 0;
    if (options.isBossExtra && unit.bossMeta && Number(unit.bossMeta.extraActionUsedRound) !== Number(state.round)) {
        unit.bossMeta.extraActionUsedRound = Number(state.round) || 1;
        unit.actionUsed = false;
        unit.bonusUsed = false;
        unit.movementUsed = 0;
        unit.dashBonus = 0;
        unit.doneForRound = false;
        addLog(state, 'boss', `${unit.name} seizes an outnumbered Boss Extra Activation!`, unit.id);
    }
    if (unit.bossMeta?.activeTelegraph) {
        resolveBossTelegraphsForUnit(state, unit, rng);
    }
    if (Number(unit.lastTurnStartRound) === Number(state.round)) return 0;
    unit.lastTurnStartRound = Number(state.round) || 0;
    return applyPassiveTriggers(state, 'turn-start', { unit, rng });
}

function isSurprisedThisRound(state, unit) {
    return !!unit?.surprised && Number(state.round) === 1 && Number(state.surprise?.remaining) > 0;
}

function canSlotAct(state, slotId) {
    const extra = isBossExtraSlot(slotId);
    const unit = getUnitById(state, slotId);
    if (!unit || unit.defeated || unit.fled || unit.downed || unit.observing || unit.surrendered || isStunned(unit) || isSurprisedThisRound(state, unit)) {
        return false;
    }
    if (extra) {
        return isBossOutnumbered(state, unit) && Number(unit.bossMeta?.extraActionUsedRound) !== Number(state.round);
    }
    return !unit.doneForRound;
}

function advanceTurnPointerToLiving(state) {
    while ((state.turnIndex || 0) < state.initiativeOrder.length) {
        const slotId = state.initiativeOrder[state.turnIndex];
        if (canSlotAct(state, slotId)) return;
        state.turnIndex += 1;
    }
}

function collectConsecutiveAgentUnits(state) {
    const ids = [];
    let index = Number(state.turnIndex) || 0;
    while (index < state.initiativeOrder.length) {
        const slotId = state.initiativeOrder[index];
        const unit = getUnitById(state, slotId);
        if (!canSlotAct(state, slotId)) {
            index += 1;
            continue;
        }
        if (!isUnitAiControlled(state, unit)) break;
        // Stop before duplicating the same unit in a single batch (boss main + boss extra run sequentially).
        if (ids.includes(unit.id)) break;
        ids.push(unit.id);
        index += 1;
    }
    return ids;
}

/**
 * Advance initiative to the next living unit, wrapping into a new round when
 * needed. Returns the next batch of agent-controlled units, if any.
 * @param {object} state
 * @param {() => number} rng
 * @returns {{ agentUnitIds: string[], roundAdvanced: boolean }}
 */
export function advanceInitiative(state, rng = Math.random) {
    if (state.status !== 'active') return { agentUnitIds: [], roundAdvanced: false };
    let roundAdvanced = false;
    for (let guard = 0; guard < 200; guard += 1) {
        advanceTurnPointerToLiving(state);
        if (state.turnIndex < state.initiativeOrder.length) {
            const slotId = state.initiativeOrder[state.turnIndex];
            const active = getActiveUnit(state);
            if (active && !isUnitAiControlled(state, active)) {
                state.phase = 'player';
                state.pendingAgentUnitIds = [];
                triggerTurnStart(state, active, rng);
                return { agentUnitIds: [], roundAdvanced };
            }
            const ids = collectConsecutiveAgentUnits(state);
            state.phase = ids.length ? 'enemy' : 'player';
            state.pendingAgentUnitIds = ids;
            for (let i = 0; i < ids.length; i += 1) {
                const id = ids[i];
                const candidateSlot = state.initiativeOrder[state.turnIndex + i] || slotId;
                triggerTurnStart(state, getUnitById(state, id), rng, { isBossExtra: isBossExtraSlot(candidateSlot) });
            }
            return { agentUnitIds: ids, roundAdvanced };
        }
        beginRound(state, rng);
        roundAdvanced = true;
        if (state.status !== 'active') return { agentUnitIds: [], roundAdvanced };
        continue;
    }
    return { agentUnitIds: [], roundAdvanced };
}

/**
 * Phase style: enter the enemy phase. Initiative style: end the active player
 * unit's turn and advance until a player unit or an agent batch is reached.
 * @param {object} state
 * @param {() => number} rng
 * @returns {{ agentUnitIds: string[], phase: string, roundAdvanced: boolean }}
 */
export function endTurn(state, rng = Math.random) {
    if (state.status !== 'active') return { agentUnitIds: [], phase: state.phase, roundAdvanced: false };
    if (state.turnStyle === 'phase') {
        if (state.phase === 'enemy') {
            beginRound(state, rng);
            return { agentUnitIds: getPendingAgentUnitIds(state), phase: state.phase, roundAdvanced: true };
        }
        const agents = getAgentControlledUnits(state)
            .filter(unit => !isSurprisedThisRound(state, unit) && !unit.doneForRound && !isStunned(unit));
        for (const unit of agents) {
            if (unit.bossMeta?.activeTelegraph) {
                resolveBossTelegraphsForUnit(state, unit, rng);
            }
        }
        if (state.status !== 'active') {
            return { agentUnitIds: [], phase: state.phase, roundAdvanced: false };
        }
        const ids = getAgentControlledUnits(state)
            .filter(unit => !isSurprisedThisRound(state, unit) && !unit.doneForRound && !isStunned(unit))
            .map(unit => unit.id);
        state.phase = 'enemy';
        state.pendingAgentUnitIds = ids;
        if (!ids.length) {
            if (Number(state.surprise?.remaining) > 0 && Number(state.round) === 1) {
                addLog(state, 'round', 'The surprised side loses its first activation.', null);
            }
            beginRound(state, rng);
            return { agentUnitIds: getPendingAgentUnitIds(state), phase: state.phase, roundAdvanced: true };
        }
        addLog(state, 'phase', 'Enemy phase begins.', null);
        return { agentUnitIds: ids, phase: 'enemy', roundAdvanced: false };
    }

    if (state.phase === 'enemy') {
        return completeAgentTurn(state, rng);
    }

    const active = getActiveUnit(state);
    if (active && active.side === 'player') active.doneForRound = true;
    state.turnIndex = (Number(state.turnIndex) || 0) + 1;
    const advanced = advanceInitiative(state, rng);
    if (state.status !== 'active') return { agentUnitIds: [], phase: state.phase, roundAdvanced: advanced.roundAdvanced };
    return { agentUnitIds: advanced.agentUnitIds, phase: state.phase, roundAdvanced: advanced.roundAdvanced };
}

/**
 * Finish the agent's phase/turn batch and begin the next player turn.
 * In phase style this starts a new round. In initiative style it jumps past the
 * units that just acted and may return another agent batch.
 * @param {object} state
 * @param {() => number} rng
 * @returns {{ agentUnitIds: string[], phase: string, roundAdvanced: boolean }}
 */
export function completeAgentTurn(state, rng = Math.random) {
    if (state.status !== 'active') return { agentUnitIds: [], phase: state.phase, roundAdvanced: false };
    if (state.turnStyle === 'phase') {
        state.pendingAgentUnitIds = [];
        beginRound(state, rng);
        return { agentUnitIds: getPendingAgentUnitIds(state), phase: state.phase, roundAdvanced: true };
    }

    const acted = Array.isArray(state.pendingAgentUnitIds) ? state.pendingAgentUnitIds : [];
    const startIdx = Number(state.turnIndex) || 0;
    let maxIndex = startIdx;
    for (const id of acted) {
        const index = state.initiativeOrder.findIndex((entry, idx) => idx >= startIdx && baseSlotUnitId(entry) === id);
        if (index > maxIndex) maxIndex = index;
    }
    state.turnIndex = maxIndex + 1;
    state.pendingAgentUnitIds = [];
    const advanced = advanceInitiative(state, rng);
    if (state.status !== 'active') return { agentUnitIds: [], phase: state.phase, roundAdvanced: advanced.roundAdvanced };
    return { agentUnitIds: advanced.agentUnitIds, phase: state.phase, roundAdvanced: advanced.roundAdvanced };
}

// ── Logging ──────────────────────────────────────────────────────────────────

export function addLog(state, type, text, unitId = null) {
    const entry = {
        at: Date.now(),
        round: Number(state.round) || 1,
        phase: String(state.phase || 'player'),
        type: String(type || 'info').slice(0, 24),
        unitId: unitId || null,
        text: String(text || '').slice(0, 600),
    };
    state.log.push(entry);
    if (state.log.length > TC_MAX_LOG_ENTRIES) state.log.splice(0, state.log.length - TC_MAX_LOG_ENTRIES);
    state.updatedAt = entry.at;
    return entry;
}

// ── Damage & outcomes ────────────────────────────────────────────────────────

const FRIENDLY_SIDES = new Set(['player', 'ally']);

/**
 * Shared side-compatibility rule used by the tactical engine and the
 * traditional theater adapter. Keeping one implementation prevents the two
 * modes from disagreeing about who is a legal enemy or ally.
 * @param {string} attackerSide
 * @param {string} targetSide
 * @returns {boolean}
 */
export function isHostileSide(attackerSide, targetSide) {
    return (FRIENDLY_SIDES.has(attackerSide) && targetSide === 'enemy')
        || (attackerSide === 'enemy' && FRIENDLY_SIDES.has(targetSide));
}

/**
 * @param {string} attackerSide
 * @param {string} targetSide
 * @returns {boolean}
 */
export function isFriendlySide(attackerSide, targetSide) {
    return attackerSide === targetSide
        || (FRIENDLY_SIDES.has(attackerSide) && FRIENDLY_SIDES.has(targetSide));
}

// Internal aliases keep the engine's action code readable.
const isHostile = isHostileSide;
const isFriendly = isFriendlySide;

function canTarget(unit, target, kind) {
    if (!target || target.observing || target.surrendered) return false;
    if (target === unit) return kind !== 'attack';
    if (getStatusBehavior(unit, 'berserk')) return true;
    if (kind === 'attack') {
        const charmed = getStatusBehavior(unit, 'charmed');
        const frightened = getStatusBehavior(unit, 'frightened');
        if ((charmed?.sourceId && charmed.sourceId === target.id)
            || (frightened?.sourceId && frightened.sourceId === target.id)) return false;
        return isHostile(unit.side, target.side);
    }
    return isFriendly(unit.side, target.side);
}

export function applyDamageToUnit(state, target, amount, sourceLabel = '', options = {}) {
    if (!target || target.defeated || target.observing) return 0;
    const rawDamage = Math.max(0, Math.round(Number(amount) || 0));
    if (!rawDamage) return 0;

    const affinity = getDamageAffinityMultiplier(target, options.damageType);
    if (affinity.kind === 'immune') {
        addLog(
            state,
            'damage',
            `${target.name} is immune to ${affinity.type} damage${sourceLabel ? ` from ${sourceLabel}` : ''} (0 damage).`,
            target.id,
        );
        return 0;
    }
    const damage = affinity.kind === 'resistant'
        ? Math.floor(rawDamage * 0.5)
        : affinity.kind === 'vulnerable'
            ? rawDamage * 2
            : rawDamage;
    if (!damage) {
        if (affinity.kind === 'resistant') {
            addLog(state, 'damage', `${target.name} resists ${affinity.type} damage${sourceLabel ? ` from ${sourceLabel}` : ''} (0 damage).`, target.id);
        }
        return 0;
    }

    if (target.downed) {
        const pacing = getCombatPacingConfig(state?.rules?.pacingPreset);
        target.deathSaves = target.deathSaves && typeof target.deathSaves === 'object'
            ? target.deathSaves
            : { successes: 0, failures: 0 };
        const addedFails = options.critical ? 2 : 1;
        target.stabilized = false;
        target.deathSaves.failures = Math.min(pacing.deathSaveMaxFails, (Number(target.deathSaves.failures) || 0) + addedFails);
        addLog(
            state,
            'death-save',
            `${target.name} is struck while downed${sourceLabel ? ` by ${sourceLabel}` : ''} (+${addedFails} death-save failure${addedFails === 1 ? '' : 's'}: ${target.deathSaves.failures}/${pacing.deathSaveMaxFails}).`,
            target.id,
        );
        if (target.deathSaves.failures >= pacing.deathSaveMaxFails) {
            target.defeated = true;
            target.downed = false;
            target.defeatCause = 'death_saves';
            addLog(state, 'defeat', `${target.name} is killed while downed.`, target.id);
        }
        return damage;
    }

    const beforeHp = Math.max(0, Number(target.hp) || 0);
    const maxHp = Math.max(1, Number(target.maxHp) || 1);
    const beforePct = (beforeHp / maxHp) * 100;
    target.hp = Math.max(0, beforeHp - damage);
    const affinityNote = affinity.kind === 'resistant'
        ? ` (${affinity.type} resisted 0.5×)`
        : affinity.kind === 'vulnerable'
            ? ` (${affinity.type} vulnerable 2×)`
            : options.damageType ? ` ${String(options.damageType).toLowerCase()}` : '';
    addLog(
        state,
        'damage',
        `${target.name} takes ${damage}${affinityNote} damage${sourceLabel ? ` from ${sourceLabel}` : ''} (${target.hp}/${target.maxHp} HP).`,
        target.id,
    );
    const afterPct = (Math.max(0, Number(target.hp) || 0) / maxHp) * 100;
    if (target.hp <= 0) {
        target.hp = 0;
        const pacing = getCombatPacingConfig(state?.rules?.pacingPreset);
        const excess = Math.max(0, damage - beforeHp);
        const canEnterDowned = (target.side === 'player' || target.side === 'ally')
            && !target.summoned
            && state.rules?.downedEnabled !== false;
        if (canEnterDowned && !(pacing.instantOverkillDeath && excess >= maxHp)) {
            target.downed = true;
            target.stabilized = false;
            target.deathSaves = { successes: 0, failures: 0 };
            target.actionUsed = true;
            target.bonusUsed = true;
            target.doneForRound = true;
            addLog(state, 'downed', `${target.name} falls to 0 HP and is Downed (unconscious — stabilize or heal to revive)!`, target.id);
        } else {
            target.defeated = true;
            target.downed = false;
            target.defeatCause = (canEnterDowned && excess >= maxHp) ? 'overkill' : (target.defeatCause || 'hp');
            addLog(
                state,
                'defeat',
                target.defeatCause === 'overkill'
                    ? `${target.name} is slain outright by massive overkill damage.`
                    : `${target.name} is defeated.`,
                target.id,
            );
            if (target.side === 'enemy' && !target.summoned && !options.skipMorale) {
                const leaderFell = Boolean(target.isBoss || target.tier === 'boss' || target.tier === 'legendary');
                checkEnemyMorale(state, options.rng || createStateRng(state), { leaderFell });
            }
        }
    }
    if (!target.defeated && !target.downed && target.isBoss && beforePct > 50 && afterPct <= 50) {
        triggerBossBloodiedPhase(state, target, options.rng || createStateRng(state));
    }
    if (options.rng && !target.defeated && !target.downed && !options.skipPassiveTriggers) {
        const attacker = options.attackerId ? getUnitById(state, options.attackerId) : (options.attacker || null);
        applyPassiveTriggers(state, 'damaged', {
            unit: target,
            attacker,
            target: attacker || target,
            damage,
            rng: options.rng,
        });
        const crossedLowHp = (beforePct > 50 && afterPct <= 50) || (beforePct > 25 && afterPct <= 25);
        if (crossedLowHp && !target.defeated && !target.downed) {
            applyPassiveTriggers(state, 'low-hp', {
                unit: target,
                attacker,
                target: attacker || target,
                damage,
                rng: options.rng,
            });
        }
    }
    return damage;
}

export function applyWillpowerDamageToUnit(state, target, amount, sourceLabel = '', options = {}) {
    if (!target || target.defeated || target.fled || target.observing) return 0;
    if (isWillpowerImmune(target)) return 0;
    const before = Math.max(0, Number(target.willpower) || 0);
    if (before <= 0 && !target.willpowerBroken) {
        breakWillpower(state, target, {
            outcome: options.outcome ?? options.willpowerOutcome,
            source: sourceLabel || options.source || '',
            casterId: options.casterId,
            deferEndCheck: options.deferEndCheck === true,
        });
        return 0;
    }
    const damage = Math.max(0, Math.round(Number(amount) || 0));
    if (!damage) return 0;
    target.willpower = Math.max(0, before - damage);
    const dealt = before - target.willpower;
    if (!dealt) return 0;
    addLog(
        state,
        'willpower-damage',
        `${target.name} loses ${dealt} Willpower${sourceLabel ? ` from ${sourceLabel}` : ''} (${target.willpower}/${target.maxWillpower} WP).`,
        target.id,
    );
    if (target.willpower <= 0 && !target.willpowerBroken) {
        breakWillpower(state, target, {
            outcome: options.outcome ?? options.willpowerOutcome,
            source: sourceLabel || options.source || '',
            casterId: options.casterId,
            deferEndCheck: options.deferEndCheck === true,
        });
    }
    return dealt;
}

export function healUnit(state, target, amount, sourceLabel = '', resource = 'hp') {
    if (!target || target.defeated || target.fled) return 0;
    if (normalizeWillpowerResource(resource, 'hp') === 'willpower') {
        if (isWillpowerImmune(target)) return 0;
        const before = Number(target.willpower) || 0;
        const healed = Math.max(0, Math.round(Number(amount) || 0));
        target.willpower = Math.min(Number(target.maxWillpower) || before, before + healed);
        const gained = target.willpower - before;
        if (gained > 0) {
            addLog(state, 'willpower-heal', `${target.name} recovers ${gained} Willpower${sourceLabel ? ` (${sourceLabel})` : ''} (${target.willpower}/${target.maxWillpower} WP).`, target.id);
        }
        return gained;
    }
    const wasDowned = !!target.downed;
    const before = Number(target.hp) || 0;
    const healed = Math.max(0, Math.round(Number(amount) || 0));
    target.hp = Math.min(Number(target.maxHp) || before, before + healed);
    const gained = target.hp - before;
    if (gained > 0) {
        if (wasDowned && target.hp > 0) {
            target.downed = false;
            target.stabilized = false;
            target.deathSaves = { successes: 0, failures: 0 };
            addLog(state, 'heal', `${target.name} revives from Downed with ${target.hp}/${target.maxHp} HP${sourceLabel ? ` (${sourceLabel})` : ''}!`, target.id);
        } else {
            addLog(state, 'heal', `${target.name} recovers ${gained} HP${sourceLabel ? ` (${sourceLabel})` : ''} (${target.hp}/${target.maxHp} HP).`, target.id);
        }
    }
    return gained;
}

/**
 * Mark a unit as Willpower-broken and apply the source-specific terminal
 * outcome. Idempotent: the first outcome wins for the encounter.
 *
 * @param {object} state
 * @param {object} target
 * @param {{ outcome?: string, source?: string }} [options]
 * @returns {boolean}
 */
export function breakWillpower(state, target, options = {}) {
    if (!target || target.defeated || target.fled) return false;
    if (isWillpowerImmune(target)) return false;
    if (target.willpowerBroken) return false;
    if (!options.ignoreLegendaryResistance && target.isBoss && isBossOutnumbered(state, target)
        && tryUseLegendaryResistance(state, target, 'a Willpower break')) {
        target.willpower = Math.max(1, Math.ceil((Number(target.maxWillpower) || 4) * 0.25));
        return false;
    }
    const outcome = normalizeWillpowerOutcome(options.outcome, 'defeat');
    target.willpower = 0;
    target.willpowerBroken = true;
    target.willpowerOutcome = outcome;
    target.willpowerBreakSource = String(options.source || '').slice(0, 120);
    target.willpowerBreakAt = Date.now();
    target.doneForRound = true;

    applyPassiveTriggers(state, 'willpower-break', {
        unit: target,
        target,
        rng: options.rng || createStateRng(state),
    });

    if (outcome === 'flee') {
        target.fled = true;
    } else if (outcome === 'switch_side') {
        applySideChange(state, target, options);
    } else if (outcome === 'incapacitate') {
        target.defeated = true;
        target.incapacitated = true;
        target.defeatCause = 'willpower';
    } else if (outcome === 'surrender') {
        target.defeated = true;
        target.surrendered = true;
        target.defeatCause = 'willpower';
    } else {
        target.defeated = true;
        target.defeatCause = 'willpower';
    }

    addLog(
        state,
        'willpower-break',
        `${target.name}'s Willpower breaks — ${willpowerOutcomeLabel(outcome)}.`,
        target.id,
    );
    if (!options.deferEndCheck) checkEncounterEnd(state);
    return true;
}

function applySideChange(state, target, options = {}) {
    const caster = options.casterId ? getUnitById(state, options.casterId) : null;
    const casterFriendly = caster ? (caster.side === 'player' || caster.side === 'ally') : null;
    const currentSide = target.side;
    let nextSide = currentSide;
    if (casterFriendly === true) {
        nextSide = currentSide === 'enemy' ? 'ally' : currentSide;
    } else if (casterFriendly === false) {
        nextSide = 'enemy';
    } else {
        nextSide = currentSide === 'enemy' ? 'ally' : 'enemy';
    }
    if (nextSide === currentSide) return;
    target.originalSide = target.originalSide || currentSide;
    target.side = nextSide;
    target.sideChanged = true;
    target.actionUsed = true;
    target.bonusUsed = true;
    target.doneForRound = true;
    const source = caster ? caster.name : (options.source || 'the effect');
    addLog(state, 'side-change', `${target.name} turns against their former allies under ${source}.`, target.id);
    if (state.turnStyle === 'phase') {
        state.pendingAgentUnitIds = (state.pendingAgentUnitIds || []).filter(id => {
            const unit = getUnitById(state, id);
            return unit && !unit.doneForRound && !unit.defeated && !unit.fled;
        });
    }
}

function addStatus(state, unit, status) {
    const normalized = normalizeStatus(status);
    if (!normalized) return;
    if (normalized.behavior && ['stunned', 'charmed', 'confused'].includes(normalized.behavior)
        && !status?.ignoreLegendaryResistance
        && unit?.isBoss
        && isBossOutnumbered(state, unit)
        && tryUseLegendaryResistance(state, unit, normalized.label || normalized.behavior)) {
        return;
    }
    unit.statuses = Array.isArray(unit.statuses) ? unit.statuses : [];
    const existing = unit.statuses.find(item => item.id === normalized.id);
    const stackCap = Math.max(normalized.maxStacks, Number(existing?.maxStacks) || 1);
    if (existing && stackCap > 1) {
        existing.maxStacks = stackCap;
        existing.stacks = Math.min(stackCap, Math.max(1, Number(existing.stacks) || 1) + Math.max(1, normalized.stacks || 1));
        existing.rounds = Math.max(Number(existing.rounds) || 0, normalized.rounds);
        Object.assign(existing, { ...normalized, stacks: existing.stacks, maxStacks: stackCap });
    } else if (existing) {
        Object.assign(existing, normalized);
    } else {
        unit.statuses.push(normalized);
    }
    if (normalized.behavior === 'stunned') {
        unit.actionUsed = true;
        unit.doneForRound = true;
    }
    if (state) {
        const duration = formatStatusCondition(normalized);
        addLog(state, 'status', `${unit.name} gains ${duration}.`, unit.id);
    }
}

/**
 * @param {object} state
 * @returns {object|null}
 */
function buildFinalUnit(unit) {
    return {
        id: unit.id,
        name: unit.name,
        originalName: unit.transform?.original?.name || unit.name,
        side: unit.side,
        originalSide: unit.originalSide || unit.side,
        sideChanged: !!unit.sideChanged,
        classLabel: unit.classLabel || '',
        tier: unit.tier || '',
        isBoss: !!unit.isBoss,
        row: unit.row || 'front',
        hp: Math.max(0, Number(unit.hp) || 0),
        maxHp: Math.max(1, Number(unit.maxHp) || 1),
        willpower: Math.max(0, Number(unit.willpower) || 0),
        maxWillpower: Math.max(0, Number(unit.maxWillpower) || 0),
        willpowerBroken: !!unit.willpowerBroken,
        willpowerOutcome: unit.willpowerOutcome || '',
        defeatCause: unit.defeatCause || '',
        incapacitated: !!unit.incapacitated,
        surrendered: !!unit.surrendered,
        observing: !!unit.observing,
        switchedSides: !!unit.switchedSides,
        downed: !!unit.downed,
        stabilized: !!unit.stabilized,
        transformed: !!unit.transform,
        transformName: unit.transform ? unit.name : '',
        defeated: !!unit.defeated,
        fled: !!unit.fled,
        statuses: (unit.statuses || []).map(status => ({
            label: status.label || status.id || 'Afflicted',
            rounds: Number(status.rounds) || 0,
            acBonus: Number(status.acBonus) || 0,
            attackBonus: Number(status.attackBonus) || 0,
            behavior: status.behavior || '',
            stacks: Number(status.stacks) || 1,
            damage: status.damage || '',
            damageResource: status.damageResource || 'hp',
            damageType: status.damageType || '',
            durationMinutes: Number(status.durationMinutes) || 0,
            permanent: status.permanent === true,
            polarity: status.polarity || '',
        })),
    };
}

function buildCombatHighlights(state) {
    const highlights = [];
    const seen = new Set();
    for (const entry of state.log || []) {
        const text = String(entry?.text || '').trim();
        if (!text || seen.has(text)) continue;
        const type = String(entry?.type || '');
        const important = type === 'defeat'
            || type === 'downed'
            || type === 'boss'
            || type === 'morale'
            || type === 'telegraph'
            || type === 'special'
            || type === 'summon'
            || type === 'terrain'
            || type === 'flee'
            || type === 'surrender'
            || type === 'observe'
            || type === 'opening'
            || type === 'surprise'
            || type === 'willpower-break'
            || type === 'transform'
            || type === 'side-change'
            || /critical|crit\b|killing blow|falls|defeated|surrenders|switches sides|defects|stands back|willpower breaks|bloodied|legendary resistance/i.test(text);
        if (!important) continue;
        seen.add(text);
        highlights.push(text);
    }
    return highlights.slice(-10);
}

export function buildOutcomeSummary(state) {
    const status = state.status === 'active' ? 'draw' : state.status;
    const label = status === 'victory' ? 'Victory'
        : status === 'defeat' ? 'Defeat'
            : status === 'retreat' ? 'Retreat'
                : status === 'surrender' ? 'Surrender'
                    : status === 'defected' ? 'Switched Sides'
                        : 'Draw';
    // A unit that fled or voluntarily surrendered is still alive; downed players survive victory (unconscious) but count as fallen on defeat.
    const realUnits = state.units.filter(unit => !unit.summoned);
    const originalSideOf = unit => unit.originalSide || unit.side;
    const isPlayerFallen = unit => (unit.defeated && unit.defeatCause !== 'surrender') || (status === 'defeat' && unit.downed);
    const playerSurvivors = realUnits.filter(unit => originalSideOf(unit) === 'player' && !isPlayerFallen(unit));
    const playerFallen = realUnits.filter(unit => originalSideOf(unit) === 'player' && isPlayerFallen(unit));
    const playerFled = realUnits.filter(unit => originalSideOf(unit) === 'player' && unit.fled && !unit.defeated);
    const playerSurrendered = realUnits.filter(unit => originalSideOf(unit) === 'player' && unit.surrendered);
    const playerObservers = realUnits.filter(unit => originalSideOf(unit) === 'player' && unit.observing);
    const defectors = realUnits.filter(unit => unit.switchedSides);
    const enemyDefeated = realUnits.filter(unit => unit.side === 'enemy' && unit.defeated);
    const enemyFled = realUnits.filter(unit => unit.side === 'enemy' && unit.fled && !unit.defeated);
    const enemySurvivors = realUnits.filter(unit => unit.side === 'enemy' && !unit.defeated && !unit.fled && !unit.sideChanged);
    const allySurvivors = realUnits.filter(unit => unit.side === 'ally' && !unit.defeated);
    const allyFallen = realUnits.filter(unit => unit.side === 'ally' && unit.defeated);
    const allyFled = realUnits.filter(unit => unit.side === 'ally' && unit.fled && !unit.defeated);
    const willpowerBreaks = realUnits
        .filter(unit => unit.willpowerBroken)
        .map(unit => ({
            id: unit.id,
            name: unit.name,
            side: unit.side,
            originalSide: originalSideOf(unit),
            outcome: unit.willpowerOutcome || 'defeat',
            source: unit.willpowerBreakSource || '',
        }));
    const sideChanges = realUnits
        .filter(unit => unit.sideChanged)
        .map(unit => ({
            id: unit.id,
            name: unit.name,
            originalSide: originalSideOf(unit),
            side: unit.side,
        }));
    const transformations = realUnits
        .filter(unit => unit.transform)
        .map(unit => ({
            id: unit.id,
            name: unit.name,
            originalName: unit.transform?.original?.name || unit.name,
            permanent: !!unit.transform?.permanent,
            expiresRound: unit.transform?.expiresRound || 0,
        }));
    const details = [];

    if (status === 'victory') {
        details.push(enemyDefeated.length
            ? `The opposition is broken. ${enemyDefeated.map(unit => unit.name).join(', ')} were defeated.`
            : 'The opposition is broken; the remaining enemies flee the field.');
        if (enemyFled.length) details.push(`Driven off: ${enemyFled.map(unit => unit.name).join(', ')}.`);
    } else if (status === 'defeat') {
        details.push(`The party has fallen. ${playerFallen.map(unit => unit.name).join(', ') || 'Every player unit'} can fight no longer.`);
        if (playerFled.length) details.push(`Escaped: ${playerFled.map(unit => unit.name).join(', ')}.`);
    } else if (status === 'retreat') {
        details.push(`The party withdraws from the field. ${playerFled.map(unit => unit.name).join(', ') || 'The survivors'} escape the encounter.`);
        if (playerFallen.length) details.push(`Left behind: ${playerFallen.map(unit => unit.name).join(', ')}.`);
    } else if (status === 'surrender') {
        details.push(`The party surrenders. ${playerSurrendered.map(unit => unit.name).join(', ') || 'The surviving combatants'} lowered their weapons and yielded.`);
        if (playerFallen.length) details.push(`Fallen before surrender: ${playerFallen.map(unit => unit.name).join(', ')}.`);
    } else if (status === 'defected') {
        const names = defectors.map(unit => unit.name).join(', ') || 'The player character';
        details.push(`${names} switched sides / defected to join the opposing faction; combat ends to resolve the betrayal narratively.`);
    } else {
        details.push('Both sides are spent. The fighting ends without a clear victor.');
    }
    if (playerObservers.length) {
        details.push(`Observers: ${playerObservers.map(unit => `${unit.name} observed without fighting`).join(', ')}.`);
    }
    if (playerSurrendered.length && status !== 'surrender') {
        details.push(`Surrendered: ${playerSurrendered.map(unit => unit.name).join(', ')}.`);
    }
    if (playerSurvivors.length) {
        details.push(`Survivors: ${playerSurvivors.map(unit => `${unit.name} (${unit.hp}/${unit.maxHp} HP${unit.downed ? ' [Downed]' : ''}${unit.observing ? ' [Observer]' : ''}${unit.surrendered ? ' [Surrendered]' : ''}${unit.switchedSides ? ' [Switched Sides]' : ''}, ${unit.willpower}/${unit.maxWillpower} WP)`).join(', ')}.`);
    }
    if (enemySurvivors.length) {
        details.push(`Still standing: ${enemySurvivors.map(unit => `${unit.name} (${unit.hp}/${unit.maxHp} HP, ${unit.willpower}/${unit.maxWillpower} WP)`).join(', ')}.`);
    }
    if (enemyFled.length) details.push(`Enemies driven off: ${enemyFled.map(unit => unit.name).join(', ')}.`);
    if (allySurvivors.length) {
        details.push(`Allies standing: ${allySurvivors.map(unit => `${unit.name} (${unit.hp}/${unit.maxHp} HP${unit.downed ? ' [Downed]' : ''}, ${unit.willpower}/${unit.maxWillpower} WP)`).join(', ')}.`);
    }
    if (allyFallen.length) details.push(`Fallen allies: ${allyFallen.map(unit => unit.name).join(', ')}.`);
    if (allyFled.length) details.push(`Allies withdrawn: ${allyFled.map(unit => unit.name).join(', ')}.`);
    if (willpowerBreaks.length) {
        details.push(`Willpower broken: ${willpowerBreaks.map(entry => `${entry.name} (${entry.outcome.replace(/_/g, ' ')})`).join(', ')}.`);
    }
    if (sideChanges.length) {
        details.push(`Changed sides: ${sideChanges.map(entry => `${entry.name} (${entry.originalSide} → ${entry.side})`).join(', ')}.`);
    }
    if (transformations.length) {
        details.push(`Transformed: ${transformations.map(entry => `${entry.originalName}${entry.permanent ? ' (permanent)' : ''}`).join(', ')}.`);
    }

    const summary = status === 'defected'
        ? `${defectors.map(unit => unit.name).join(', ') || 'The player character'} switched sides / defected to join the opposing faction after ${state.round} round${state.round === 1 ? '' : 's'} at ${state.location || 'the battlefield'}; combat ends to resolve the betrayal narratively.`
        : `${label} after ${state.round} round${state.round === 1 ? '' : 's'} at ${state.location || 'the battlefield'}.`;
    const finalUnits = realUnits.map(buildFinalUnit);
    return {
        status,
        label,
        title: state.title || 'Tactical encounter',
        location: state.location || '',
        rounds: state.round,
        survivors: playerSurvivors.map(unit => ({ id: unit.id, name: unit.name, hp: unit.hp, maxHp: unit.maxHp, willpower: unit.willpower, maxWillpower: unit.maxWillpower, downed: !!unit.downed, observing: !!unit.observing, surrendered: !!unit.surrendered, switchedSides: !!unit.switchedSides })),
        fallen: playerFallen.map(unit => ({ id: unit.id, name: unit.name })),
        fled: playerFled.map(unit => ({ id: unit.id, name: unit.name })),
        surrendered: playerSurrendered.map(unit => ({ id: unit.id, name: unit.name })),
        observers: playerObservers.map(unit => ({ id: unit.id, name: unit.name })),
        defectors: defectors.map(unit => ({ id: unit.id, name: unit.name })),
        defeatedEnemies: enemyDefeated.map(unit => ({ id: unit.id, name: unit.name })),
        enemySurvivors: enemySurvivors.map(unit => ({ id: unit.id, name: unit.name, hp: unit.hp, maxHp: unit.maxHp, willpower: unit.willpower, maxWillpower: unit.maxWillpower })),
        enemyFled: enemyFled.map(unit => ({ id: unit.id, name: unit.name })),
        allySurvivors: allySurvivors.map(unit => ({ id: unit.id, name: unit.name, hp: unit.hp, maxHp: unit.maxHp, willpower: unit.willpower, maxWillpower: unit.maxWillpower, downed: !!unit.downed })),
        allyFallen: allyFallen.map(unit => ({ id: unit.id, name: unit.name })),
        allyFled: allyFled.map(unit => ({ id: unit.id, name: unit.name })),
        willpowerBreaks,
        sideChanges,
        transformations,
        finalUnits,
        highlights: buildCombatHighlights(state),
        opening: state.opening ? {
            text: String(state.opening.text || ''),
            resolved: !!state.opening.resolved,
            surprise: !!state.opening.surprise,
            actorId: state.opening.actorId || '',
            targetId: state.opening.targetId || '',
        } : null,
        summary,
        details,
        endedAt: Date.now(),
    };
}

/**
 * Evaluate victory/defeat/retreat/surrender. Sets state.status and state.outcome.
 * @param {object} state
 * @returns {boolean} true when the encounter is over
 */
export function checkEncounterEnd(state) {
    if (!state || state.status !== 'active') return !!state && state.status !== 'active';
    const allPlayers = state.units.filter(unit => unit.side === 'player' && !unit.summoned);
    const observingPlayers = allPlayers.filter(unit => unit.observing);
    const activePlayers = allPlayers.filter(unit => !unit.observing);
    const livingPlayers = activePlayers.filter(unit => !unit.defeated && !unit.fled && !unit.downed && !unit.surrendered);
    const allAllies = state.units.filter(unit => unit.side === 'ally' && !unit.summoned);
    const livingAllies = allAllies.filter(unit => !unit.defeated && !unit.fled && !unit.downed && !unit.surrendered);
    const livingEnemies = state.units.filter(unit => unit.side === 'enemy' && !unit.summoned && !unit.defeated && !unit.fled && !unit.downed && !unit.surrendered);
    const livingAllUnits = state.units.filter(unit => !unit.defeated && !unit.fled && !unit.downed && !unit.observing && !unit.surrendered);
    const keepAliveForAllies = observingPlayers.length > 0 || activePlayers.length === 0;
    const hasFightingFriendly = livingPlayers.length > 0 || (keepAliveForAllies && livingAllies.length > 0);
    const soloObserverOnly = observingPlayers.length > 0 && activePlayers.length === 0 && allAllies.length === 0;

    let status = null;
    if (!hasFightingFriendly && !soloObserverOnly) {
        if (activePlayers.length > 0 && activePlayers.every(unit => unit.surrendered)) {
            status = 'surrender';
        } else if (activePlayers.length > 0 && activePlayers.every(unit => unit.fled)) {
            status = 'retreat';
        } else {
            status = 'defeat';
        }
    } else if (!livingEnemies.length) {
        status = 'victory';
    } else if (!livingAllUnits.length && !soloObserverOnly) {
        status = 'draw';
    }
    if (!status) return false;

    state.status = status;
    state.phase = 'ended';
    state.pendingAgentUnitIds = [];
    state.outcome = buildOutcomeSummary(state);
    addLog(state, 'end', state.outcome.summary, null);
    return true;
}

/**
 * Player-initiated withdrawal. Marks every living player unit as fled and ends
 * the encounter with a retreat outcome.
 * @param {object} state
 * @returns {boolean}
 */
export function retreatEncounter(state) {
    if (!state || state.status !== 'active') return false;
    for (const unit of state.units) {
        const partySide = (unit.originalSide || unit.side) === 'player';
        if (partySide && !unit.defeated) {
            unit.fled = true;
            unit.doneForRound = true;
        }
    }
    state.status = 'retreat';
    state.phase = 'ended';
    state.pendingAgentUnitIds = [];
    state.outcome = buildOutcomeSummary(state);
    addLog(state, 'end', state.outcome.summary, null);
    return true;
}

/**
 * Toggle whether a unit stands back as a non-combatant observer or joins the
 * active fight. Works during both deployment and active combat. Never ends the
 * encounter immediately when a solo PC steps back to observe.
 * @param {object} state
 * @param {string} unitId
 * @param {boolean} observing
 * @returns {{ ok: boolean, observing?: boolean, warning?: string, agentUnitIds?: string[], error?: string }}
 */
export function setUnitObserving(state, unitId, observing) {
    if (!state || state.status !== 'active') return { ok: false, error: 'The encounter is over.' };
    const unit = (unitId ? getUnitById(state, unitId) : null)
        || state.units.find(u => u.isPlayerCharacter)
        || state.units.find(u => u.side === 'player')
        || null;
    if (!unit) return { ok: false, error: 'Unit not found.' };
    if (unit.defeated || unit.fled || unit.surrendered) {
        return { ok: false, error: `${unit.name} is already out of the fight.` };
    }
    const next = Boolean(observing);
    unit.observing = next;
    if (next) {
        unit.doneForRound = true;
        if (Array.isArray(state.pendingAgentUnitIds)) {
            state.pendingAgentUnitIds = state.pendingAgentUnitIds.filter(id => id !== unit.id);
        }
        addLog(state, 'observe', `${unit.name} stands back as a non-combatant observer.`, unit.id);
        const hasOtherFriendlies = state.units.some(other =>
            other && other.id !== unit.id && !other.summoned
            && (other.side === 'player' || other.side === 'ally')
            && !other.defeated && !other.fled && !other.downed && !other.observing && !other.surrendered,
        );
        if (!hasOtherFriendlies) {
            return {
                ok: true,
                observing: true,
                warning: 'No other friendly combatants are active. You can Join Fight, Surrender, Retreat, or Switch Sides.',
                agentUnitIds: [],
            };
        }
        if (!state.deployment?.active) {
            if (state.turnStyle === 'initiative') {
                const active = getActiveUnit(state);
                if (active && active.id === unit.id) {
                    state.turnIndex = (Number(state.turnIndex) || 0) + 1;
                    const advanced = advanceInitiative(state, createStateRng(state));
                    return { ok: true, observing: true, agentUnitIds: advanced.agentUnitIds || [] };
                }
            } else if (state.phase === 'player' && getPlayerControlledUnits(state).length === 0) {
                const ended = endTurn(state, createStateRng(state));
                return { ok: true, observing: true, agentUnitIds: ended.agentUnitIds || [] };
            }
        }
        return { ok: true, observing: true, agentUnitIds: getPendingAgentUnitIds(state) };
    }

    unit.doneForRound = false;
    unit.actionUsed = false;
    unit.bonusUsed = false;
    unit.movementUsed = 0;
    if (state.turnStyle === 'initiative' && Array.isArray(state.initiativeOrder)
        && !state.initiativeOrder.some(slotId => baseSlotUnitId(slotId) === unit.id)) {
        if (!Number.isFinite(Number(unit.initiative)) || Number(unit.initiative) === 0) {
            unit.initiative = rollDie(20, createStateRng(state)) + (Number(unit.initiativeBonus) || 0);
        }
        const sideOrder = { player: 0, ally: 1, enemy: 2 };
        const currentSlotId = state.initiativeOrder[state.turnIndex] || '';
        const newEntry = {
            id: unit.id,
            init: Number(unit.initiative) || 0,
            sideOrder: sideOrder[unit.side] ?? 9,
            name: unit.name,
        };
        const entries = state.initiativeOrder.map(slotId => {
            const candidate = getUnitById(state, slotId);
            const extra = isBossExtraSlot(slotId);
            return {
                id: slotId,
                init: extra ? Math.floor((Number(candidate?.initiative) || 0) / 2) : (Number(candidate?.initiative) || 0),
                sideOrder: extra ? 2.5 : (sideOrder[candidate?.side] ?? 9),
                name: candidate?.name || slotId,
            };
        });
        entries.push(newEntry);
        entries.sort((a, b) => (b.init - a.init) || (a.sideOrder - b.sideOrder) || a.name.localeCompare(b.name));
        state.initiativeOrder = entries.map(entry => entry.id);
        if (currentSlotId) {
            const nextIdx = state.initiativeOrder.indexOf(currentSlotId);
            if (nextIdx >= 0) state.turnIndex = nextIdx;
        }
    }
    addLog(state, 'observe', `${unit.name} joins the fight!`, unit.id);
    return { ok: true, observing: false, agentUnitIds: [] };
}

/**
 * Enable or disable AI auto-control of non-PC allied party members while the
 * player character is observing.
 * @param {object} state
 * @param {boolean} enabled
 * @returns {{ ok: boolean, enabled?: boolean, agentUnitIds?: string[], error?: string }}
 */
export function setObserverAutoControlAllies(state, enabled) {
    if (!state) return { ok: false, error: 'No encounter state.' };
    const next = Boolean(enabled);
    state.observerAutoControlAllies = next;
    addLog(
        state,
        'observe',
        next
            ? 'Observer mode: AI auto-control enabled for allied party members.'
            : 'Observer mode: manual control restored for allied party members.',
        null,
    );
    if (next && state.status === 'active' && !state.deployment?.active && hasObservingPlayer(state)) {
        if (state.turnStyle === 'initiative') {
            const active = getActiveUnit(state);
            if (active && isUnitAiControlled(state, active)) {
                state.phase = 'enemy';
                state.pendingAgentUnitIds = collectConsecutiveAgentUnits(state);
            }
        } else if (state.phase === 'player' && getPlayerControlledUnits(state).length === 0) {
            const ids = getAgentControlledUnits(state)
                .filter(unit => !isSurprisedThisRound(state, unit) && !unit.doneForRound && !isStunned(unit))
                .map(unit => unit.id);
            if (ids.length) {
                state.phase = 'enemy';
                state.pendingAgentUnitIds = ids;
            }
        }
    }
    return { ok: true, enabled: next, agentUnitIds: getPendingAgentUnitIds(state) };
}

/**
 * Voluntarily surrender a single combatant. Ends the encounter with status
 * `'surrender'` if all remaining active party combatants have surrendered.
 * @param {object} state
 * @param {string} unitId
 * @returns {{ ok: boolean, ended?: boolean, unitId?: string, error?: string }}
 */
export function surrenderUnit(state, unitId) {
    if (!state || state.status !== 'active') return { ok: false, error: 'The encounter is over.' };
    const unit = getUnitById(state, unitId);
    if (!unit) return { ok: false, error: 'Unit not found.' };
    if (unit.defeated || unit.fled || unit.surrendered) {
        return { ok: false, error: `${unit.name} is already out of the fight.` };
    }
    unit.surrendered = true;
    unit.defeated = true;
    unit.defeatCause = 'surrender';
    unit.doneForRound = true;
    unit.observing = false;
    if (Array.isArray(state.pendingAgentUnitIds)) {
        state.pendingAgentUnitIds = state.pendingAgentUnitIds.filter(id => id !== unit.id);
    }
    addLog(state, 'surrender', `${unit.name} lowers their weapons and surrenders.`, unit.id);
    const ended = checkEncounterEnd(state);
    if (!ended && !state.deployment?.active && state.turnStyle === 'initiative') {
        const active = getActiveUnit(state);
        if (active && active.id === unit.id) {
            state.turnIndex = (Number(state.turnIndex) || 0) + 1;
            advanceInitiative(state, createStateRng(state));
        }
    }
    return { ok: true, ended, unitId: unit.id };
}

/**
 * Party-wide voluntary surrender. Marks all living non-defeated party units as
 * surrendered and ends the encounter with status `'surrender'`.
 * @param {object} state
 * @returns {boolean}
 */
export function surrenderEncounter(state) {
    if (!state || state.status !== 'active') return false;
    const names = [];
    for (const unit of state.units) {
        const partySide = (unit.originalSide || unit.side) === 'player';
        if (partySide && !unit.defeated && !unit.fled) {
            unit.surrendered = true;
            unit.doneForRound = true;
            unit.observing = false;
            names.push(unit.name);
        }
    }
    addLog(
        state,
        'surrender',
        names.length
            ? `${names.join(', ')} lower${names.length === 1 ? 's' : ''} their weapons and surrender${names.length === 1 ? 's' : ''}.`
            : 'The party lowers their weapons and surrenders.',
        null,
    );
    state.status = 'surrender';
    state.phase = 'ended';
    state.pendingAgentUnitIds = [];
    state.outcome = buildOutcomeSummary(state);
    addLog(state, 'end', state.outcome.summary, null);
    return true;
}

/**
 * Switch sides / defect to join the opposing faction. Ends tactical combat so
 * the betrayal and alliance shift can be resolved narratively.
 * @param {object} state
 * @param {{ unitId?: string }} [options]
 * @returns {boolean}
 */
export function switchSidesEncounter(state, options = {}) {
    if (!state || state.status !== 'active') return false;
    const pc = (options.unitId ? getUnitById(state, options.unitId) : null)
        || state.units.find(unit => unit.isPlayerCharacter)
        || state.units.find(unit => (unit.originalSide || unit.side) === 'player')
        || null;
    if (pc) {
        pc.switchedSides = true;
        pc.doneForRound = true;
        pc.observing = false;
        addLog(state, 'side-change', `${pc.name} switches sides and defects to join the opposing faction!`, pc.id);
    } else {
        addLog(state, 'side-change', 'The player character switches sides and defects to join the opposing faction!', null);
    }
    state.status = 'defected';
    state.phase = 'ended';
    state.pendingAgentUnitIds = [];
    state.outcome = buildOutcomeSummary(state);
    addLog(state, 'end', state.outcome.summary, null);
    return true;
}

// ── Transformations ─────────────────────────────────────────────────────────

function cloneJson(value) {
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
}

function snapshotUnitForm(unit) {
    return {
        name: unit.name,
        classLabel: unit.classLabel,
        ac: unit.ac,
        maxHp: unit.maxHp,
        hp: unit.hp,
        maxWillpower: unit.maxWillpower,
        willpower: unit.willpower,
        attackBonus: unit.attackBonus,
        spellAttackBonus: unit.spellAttackBonus,
        spellSaveDC: unit.spellSaveDC,
        attackRange: unit.attackRange,
        damage: unit.damage,
        damageType: unit.damageType,
        speed: unit.speed,
        level: unit.level,
        notes: unit.notes,
        glyph: unit.glyph,
        color: unit.color,
        attackResource: unit.attackResource,
        willpowerDamage: unit.willpowerDamage,
        attackWillpowerOutcome: unit.attackWillpowerOutcome,
        skills: cloneJson(unit.skills || []),
        items: cloneJson(unit.items || []),
        inventory: cloneJson(unit.inventory || []),
    };
}

function normalizeTransformInventory(value) {
    return (Array.isArray(value) ? value : [])
        .filter(entry => entry && typeof entry === 'object')
        .slice(0, 24)
        .map(entry => ({
            name: String(entry.name || '').slice(0, 80),
            description: String(entry.description || '').slice(0, 300),
            section: String(entry.section || '').slice(0, 20),
            equipped: !!entry.equipped,
            rarity: String(entry.rarity || '').slice(0, 20),
            quantity: clampIntOr(entry.quantity, 1, 1, 99),
        }))
        .filter(entry => entry.name);
}

function applyTransform(state, target, effect) {
    if (!target || target.fled) return { ok: false, error: 'Invalid transform target.' };
    if (!target.transform) {
        target.transform = {
            original: snapshotUnitForm(target),
            originalSkills: cloneJson(target.skills || []),
            permanent: false,
            appliedAt: Date.now(),
            expiresRound: 0,
        };
    } else if (!Array.isArray(target.transform.originalSkills)) {
        target.transform.originalSkills = cloneJson(target.transform.original?.skills || target.skills || []);
    }
    const transform = target.transform;
    transform.permanent = effect.permanent === true;
    transform.expiresRound = Number(effect.rounds) > 0 ? (Number(state.round) || 1) + Number(effect.rounds) : 0;

    if (effect.name != null) target.name = String(effect.name).slice(0, 80) || target.name;
    if (effect.classLabel != null) target.classLabel = String(effect.classLabel).slice(0, 80);
    if (effect.ac != null) target.ac = clampIntOr(effect.ac, target.ac, 1, 40);
    if (effect.maxHp != null) target.maxHp = clampIntOr(effect.maxHp, target.maxHp, 1, 999);
    if (effect.hp != null) target.hp = clampInt(effect.hp, 0, target.maxHp);
    else target.hp = Math.min(Math.max(0, Number(target.hp) || 0), target.maxHp);
    if (effect.maxWillpower != null) target.maxWillpower = clampIntOr(effect.maxWillpower, target.maxWillpower, 0, 250);
    if (effect.willpower != null) target.willpower = clampInt(effect.willpower, 0, target.maxWillpower);
    else target.willpower = Math.min(Math.max(0, Number(target.willpower) || 0), target.maxWillpower);
    target.willpowerImmune = target.maxWillpower === 0;
    if (effect.attackBonus != null) target.attackBonus = clampInt(effect.attackBonus, -10, 30);
    if (effect.attackRange != null) target.attackRange = clampIntOr(effect.attackRange, target.attackRange, 1, 24);
    if (effect.damage != null) target.damage = String(effect.damage || '1d6').slice(0, 40);
    if (effect.damageType != null) target.damageType = String(effect.damageType).slice(0, 20);
    if (effect.speed != null) target.speed = clampIntOr(effect.speed, target.speed, 1, 30);
    target.movementUsed = Math.min(Number(target.movementUsed) || 0, Number(target.speed) || 1);
    if (effect.notes != null) target.notes = String(effect.notes).slice(0, 500);
    if (effect.glyph != null) target.glyph = String(effect.glyph).slice(0, 3);
    if (effect.color != null) target.color = String(effect.color).slice(0, 30);
    if (effect.attackResource != null) target.attackResource = normalizeWillpowerResource(effect.attackResource, target.attackResource);
    if (effect.willpowerDamage != null) target.willpowerDamage = String(effect.willpowerDamage).slice(0, 40);
    if (effect.attackWillpowerOutcome != null) target.attackWillpowerOutcome = normalizeWillpowerOutcome(effect.attackWillpowerOutcome, target.attackWillpowerOutcome);
    if (Array.isArray(effect.skills)) {
        if (effect.replaceSkills === false) {
            if (!Array.isArray(transform.originalSkills)) {
                transform.originalSkills = cloneJson(target.skills || []);
            }
            const existing = Array.isArray(target.skills) ? target.skills : [];
            const seenNames = new Set(existing.map(skill => String(skill?.name || '').trim().toLowerCase()).filter(Boolean));
            const hydrated = effect.skills
                .slice(0, 8)
                .map((skill, index) => normalizeSkill(skill, existing.length + index, target.side))
                .filter(skill => {
                    if (!skill) return false;
                    const key = String(skill.name || '').trim().toLowerCase();
                    if (!key || seenNames.has(key)) return false;
                    seenNames.add(key);
                    return true;
                });
            target.skills = [...existing, ...hydrated];
        } else {
            target.skills = effect.skills
                .slice(0, 8)
                .map((skill, index) => normalizeSkill(skill, index, target.side))
                .filter(Boolean);
        }
    }
    if (Array.isArray(effect.items)) {
        target.items = effect.items
            .slice(0, 8)
            .map((item, index) => normalizeItem(item, index))
            .filter(Boolean);
    }
    if (Array.isArray(effect.inventory)) {
        target.inventory = normalizeTransformInventory(effect.inventory);
    }
    addLog(state, 'transform', `${target.name} is transformed${transform.permanent ? ' permanently' : ''}.`, target.id);
    return {
        ok: true,
        name: target.name,
        permanent: transform.permanent,
        expiresRound: transform.expiresRound,
    };
}

function revertTransform(state, unit, reason = '') {
    if (!unit?.transform || unit.transform.permanent) return false;
    const original = unit.transform.original || {};
    for (const key of [
        'name', 'classLabel', 'ac', 'maxHp', 'maxWillpower', 'attackBonus', 'spellAttackBonus',
        'spellSaveDC', 'attackRange', 'damage', 'damageType', 'speed', 'level', 'notes', 'glyph', 'color',
        'attackResource', 'willpowerDamage', 'attackWillpowerOutcome', 'skills', 'items', 'inventory',
    ]) {
        if (Object.prototype.hasOwnProperty.call(original, key)) {
            unit[key] = cloneJson(original[key]);
        }
    }
    if (Array.isArray(unit.transform.originalSkills)) {
        unit.skills = cloneJson(unit.transform.originalSkills);
    }
    unit.hp = Math.min(Math.max(0, Number(unit.hp) || 0), Number(unit.maxHp) || 1);
    unit.willpower = Math.min(Math.max(0, Number(unit.willpower) || 0), Number(unit.maxWillpower) || 0);
    unit.willpowerImmune = Number(unit.maxWillpower) === 0;
    unit.movementUsed = Math.min(Number(unit.movementUsed) || 0, Number(unit.speed) || 1);
    unit.transform = null;
    addLog(state, 'transform', `${unit.name} returns to their original form${reason ? ` (${reason})` : ''}.`, unit.id);
    return true;
}

export function revertExpiredTransforms(state) {
    const round = Number(state?.round) || 1;
    for (const unit of state?.units || []) {
        if (unit?.transform && !unit.transform.permanent && unit.transform.expiresRound > 0 && round >= unit.transform.expiresRound) {
            revertTransform(state, unit, 'duration expired');
        }
    }
}

/**
 * Revert encounter-scoped side changes and temporary transformations after the
 * outcome has been captured. Called before the deterministic memo sync.
 * @param {object} state
 */
export function restoreCombatScopedState(state) {
    if (!state || state.finalization?.scopedStateRestored) return false;
    for (const unit of state.units || []) {
        if (unit.transform && !unit.transform.permanent) revertTransform(state, unit, 'combat ended');
        if (unit.sideChanged) {
            unit.side = unit.originalSide || unit.side;
            unit.sideChanged = false;
        }
    }
    state.finalization = {
        ...(state.finalization || {}),
        scopedStateRestored: true,
        scopedStateRestoredAt: Date.now(),
    };
    return true;
}

/**
 * Snapshot the spendable resources touched by a special/ability before its use
 * is consumed. The cost is reserved before effects resolve so a self-transform
 * snapshots its already-spent skill rather than restoring it at full uses.
 * @param {object} source
 * @param {object} unit
 * @returns {object|null}
 */
function captureSpendState(source, unit) {
    if (!source || !unit) return null;
    return {
        sourceUses: source.uses,
        sourceMaxUses: source.maxUses,
        spellSlots: cloneJson(unit.spellSlots || {}),
        skillUses: (unit.skills || []).map(skill => ({
            id: skill.id,
            uses: skill.uses,
            maxUses: skill.maxUses,
        })),
        itemUses: (unit.items || []).map(item => ({
            id: item.id,
            uses: item.uses,
            maxUses: item.maxUses,
        })),
    };
}

/**
 * Restore a spend snapshot when an ability resolves no legal effects.
 * @param {object} source
 * @param {object} unit
 * @param {object|null} snapshot
 */
function restoreSpendState(source, unit, snapshot) {
    if (!source || !unit || !snapshot) return;
    source.uses = snapshot.sourceUses;
    source.maxUses = snapshot.sourceMaxUses;
    unit.spellSlots = cloneJson(snapshot.spellSlots || {});
    const skillById = new Map((snapshot.skillUses || []).map(entry => [entry.id, entry]));
    for (const skill of unit.skills || []) {
        const previous = skillById.get(skill.id);
        if (!previous) continue;
        skill.uses = previous.uses;
        skill.maxUses = previous.maxUses;
    }
    const itemById = new Map((snapshot.itemUses || []).map(entry => [entry.id, entry]));
    for (const item of unit.items || []) {
        const previous = itemById.get(item.id);
        if (!previous) continue;
        item.uses = previous.uses;
        item.maxUses = previous.maxUses;
    }
}

/**
 * Apply a resolved special-ability effect list. This is the only mutation path
 * for `kind: 'special'` skills/items: the combat agent converts a freeform
 * ability description into these primitives, then the engine validates them.
 *
 * Supported effects:
 *   {type:'damage', targetId, amount, resource:'hp'|'willpower'|'both', willpowerOutcome?}
 *   {type:'heal', targetId, amount, resource:'hp'|'willpower'|'both'}
 *   {type:'status', targetId, label, rounds, acBonus, attackBonus, damage, damageResource?, behavior?, stacks?}
 *   {type:'defeat', targetId, outcome, reason?}
 *   {type:'transform', targetId, name?, maxHp?, ac?, ...}
 *   {type:'terrain', cells:[{x,y,terrain}], terrain?}
 *   {type:'summon', name, maxHp, ac, attackBonus, damage, attackRange, skills?}
 *   {type:'log', text}
 *
 * @param {object} state
 * @param {object[]} effects
 * @param {{ casterId?: string, skillId?: string, itemId?: string, log?: string, rng?: () => number }} [options]
 * @returns {{ ok: boolean, error?: string, applied: object[], rejected: string[], ended: boolean }}
 */
export function applySpecialEffects(state, effects, options = {}) {
    if (!state || state.status !== 'active') return { ok: false, error: 'The encounter is over.', applied: [], rejected: [], ended: true };
    const caster = getUnitById(state, options.casterId);
    if (!caster || caster.defeated || caster.fled) {
        return { ok: false, error: 'The caster is not available.', applied: [], rejected: [], ended: false };
    }
    const skill = options.skillId ? findSkill(caster, options.skillId) : null;
    const item = options.itemId ? findItem(caster, options.itemId) : null;
    if (options.skillId && !skill) return { ok: false, error: 'Unknown ability.', applied: [], rejected: [], ended: false };
    if (options.itemId && !item) return { ok: false, error: 'Unknown item.', applied: [], rejected: [], ended: false };
    if (skill && !hasUses(skill, caster)) return { ok: false, error: `${skill.name} has no uses left.`, applied: [], rejected: [], ended: false };
    if (item && !hasUses(item, caster)) return { ok: false, error: `${item.name} has no uses left.`, applied: [], rejected: [], ended: false };
    if (skill && (skill.bonusAction ? caster.bonusUsed : caster.actionUsed)) {
        return { ok: false, error: 'That action is already spent.', applied: [], rejected: [], ended: false };
    }
    if (item && caster.actionUsed) return { ok: false, error: 'The main action is already spent.', applied: [], rejected: [], ended: false };

    const rng = options.rng || createStateRng(state);
    const label = options.label || skill?.name || item?.name || options.log || 'Special ability';
    const narrative = options.narrative || '';
    const applied = [];
    const rejected = [];
    const maxEffects = Math.max(1, Math.min(64, Number(options.maxEffects) || 32));
    const list = Array.isArray(effects) ? effects.slice(0, maxEffects) : [];

    // Reserve the cost before effects resolve. A self-transformation replaces
    // the caster's skill list, so consuming afterwards would mutate an object
    // that is no longer on the unit and the reverted form would restore the
    // pre-spend uses. Restore the snapshot if nothing legal was applied.
    const spendSnapshots = [];
    for (const source of [skill, item]) {
        if (!source) continue;
        const snapshot = captureSpendState(source, caster);
        spendSnapshots.push({ source, snapshot });
        if (!consumeUse(source, caster)) {
            for (const entry of spendSnapshots) restoreSpendState(entry.source, caster, entry.snapshot);
            return { ok: false, error: `${source.name} has no uses left.`, applied: [], rejected: [], ended: false };
        }
    }

    for (const effect of list) {
        // A defeat or damage effect can end the encounter mid-list. Re-evaluate
        // after every previous effect, then stop before applying the next one.
        if (state.status === 'active') checkEncounterEnd(state);
        if (state.status !== 'active') {
            rejected.push('The encounter ended before the remaining effects could resolve.');
            break;
        }
        if (!effect || typeof effect !== 'object') {
            rejected.push('Effect was not an object.');
            continue;
        }
        const type = String(effect.type || '').toLowerCase();
        const effectTarget = effect.targetId ? getUnitById(state, effect.targetId) : null;
        const effectContext = buildCombatVariableContext(state, {
            unit: caster,
            target: effectTarget,
            statusId: effect.scale?.statusId || effect.condition?.statusId || effect.statusId || effect.label,
        });
        if (!combatConditionMet(effect.condition, effectContext)) {
            rejected.push(`${label}'s ${type} condition was not met.`);
            continue;
        }
        const activeEffect = type === 'status'
            ? effect
            : (applyCombatScaleToEffect(effect, effectContext) || effect);
        if (type === 'damage' || type === 'drain' || type === 'heal' || type === 'status' || type === 'cure') {
            const target = getUnitById(state, effect.targetId);
            if (!target || target.defeated || target.fled) {
                rejected.push(`Unknown target "${effect.targetId}".`);
                continue;
            }
            const resource = normalizeWillpowerResource(activeEffect.resource ?? activeEffect.stat, 'hp');
            if (type === 'damage') {
                const rolled = rollCombatExpression(
                    state,
                    activeEffect.amount ?? activeEffect.damage ?? '1d6',
                    { unit: caster, target, statusId: activeEffect.scale?.statusId, rng },
                ).total;
                const outgoing = rolled + getStatusDamageBonus(caster, state, target) + (Number(activeEffect.damageBonus) || 0);
                const effectReduction = Number(activeEffect.damageReduction) || 0;
                const amount = Math.max(0, outgoing - getStatusDamageReduction(target, state, caster) - effectReduction);
                let hpDamage = 0;
                let willpowerDamage = 0;
                if (resource === 'hp' || resource === 'both') {
                    hpDamage = applyDamageToUnit(state, target, amount, label, { rng, attackerId: caster.id });
                }
                if ((resource === 'willpower' || resource === 'both') && !target.defeated) {
                    willpowerDamage = applyWillpowerDamageToUnit(state, target, amount, label, {
                        outcome: activeEffect.willpowerOutcome ?? activeEffect.willOutcome,
                        casterId: caster.id,
                    });
                }
                applied.push({ type, targetId: target.id, amount: hpDamage || willpowerDamage, resource, hpDamage, willpowerDamage });
            } else if (type === 'drain') {
                const rolled = rollCombatExpression(
                    state,
                    activeEffect.amount ?? activeEffect.damage ?? '1d6',
                    { unit: caster, target, statusId: activeEffect.scale?.statusId, rng },
                ).total;
                const outgoing = rolled + getStatusDamageBonus(caster, state, target) + (Number(activeEffect.damageBonus) || 0);
                const effectReduction = Number(activeEffect.damageReduction) || 0;
                const amount = Math.max(0, outgoing - getStatusDamageReduction(target, state, caster) - effectReduction);
                let effective = 0;
                if (resource === 'hp' || resource === 'both') {
                    const hpBefore = Math.max(0, Number(target.hp) || 0);
                    const dealt = applyDamageToUnit(state, target, amount, label, { rng, attackerId: caster.id });
                    effective += Math.min(Math.max(0, dealt), hpBefore);
                }
                if ((resource === 'willpower' || resource === 'both') && !target.defeated) {
                    effective += applyWillpowerDamageToUnit(state, target, amount, label, {
                        outcome: activeEffect.willpowerOutcome ?? activeEffect.willOutcome,
                        casterId: caster.id,
                    });
                }
                const ratio = Math.max(0, Math.min(1, Number(activeEffect.healRatio ?? 0.5)));
                const healed = healUnit(
                    state,
                    caster,
                    Math.floor(effective * ratio),
                    label,
                    normalizeWillpowerResource(activeEffect.healResource, 'hp'),
                );
                applied.push({ type, targetId: target.id, amount: effective, healed, resource });
            } else if (type === 'heal') {
                const amount = rollCombatExpression(
                    state,
                    activeEffect.amount ?? activeEffect.heal ?? '1d8+2',
                    { unit: caster, target, statusId: activeEffect.scale?.statusId, rng },
                ).total;
                let hpHealed = 0;
                let willpowerHealed = 0;
                if (resource === 'hp' || resource === 'both') hpHealed = healUnit(state, target, amount, label, 'hp');
                if (resource === 'willpower' || resource === 'both') willpowerHealed = healUnit(state, target, amount, label, 'willpower');
                applied.push({ type, targetId: target.id, amount: hpHealed || willpowerHealed, resource, hpHealed, willpowerHealed });
            } else if (type === 'cure') {
                const removed = (target.statuses || []).map(status => status.label);
                target.statuses = [];
                applied.push({ type, targetId: target.id, removed });
            } else {
                addStatus(state, target, {
                    id: String(activeEffect.id || activeEffect.label || label).slice(0, 40),
                    label: String(activeEffect.label || activeEffect.name || label).slice(0, 60),
                    rounds: activeEffect.rounds ?? (activeEffect.permanent === true || Number(activeEffect.durationMinutes) > 0 ? 0 : 2),
                    acBonus: activeEffect.acBonus,
                    attackBonus: activeEffect.attackBonus,
                    damageBonus: activeEffect.damageBonus,
                    damageReduction: activeEffect.damageReduction,
                    damage: activeEffect.damage || '',
                    damageResource: activeEffect.damageResource ?? activeEffect.resource,
                    damageType: activeEffect.damageType || '',
                    willpowerOutcome: activeEffect.willpowerOutcome ?? activeEffect.willOutcome,
                    behavior: activeEffect.behavior,
                    sourceId: activeEffect.sourceId || caster.id,
                    stacks: activeEffect.stacks,
                    maxStacks: activeEffect.maxStacks,
                    polarity: activeEffect.polarity || '',
                    durationMinutes: activeEffect.durationMinutes,
                    permanent: activeEffect.permanent === true,
                    description: activeEffect.description || '',
                    scale: activeEffect.scale,
                    condition: activeEffect.condition,
                });
                applied.push({ type, targetId: target.id, label: activeEffect.label || label });
            }
            continue;
        }
        if (type === 'defeat') {
            const target = getUnitById(state, effect.targetId);
            if (!target || target.defeated || target.fled) {
                rejected.push(`Unknown target "${effect.targetId}".`);
                continue;
            }
            if (isWillpowerImmune(target)) {
                rejected.push(`${target.name} is immune to Willpower effects.`);
                continue;
            }
            if (!target.willpowerBroken && Number(target.willpower) > 0) {
                rejected.push(`${target.name} still has Willpower; a defeat effect is not legal.`);
                continue;
            }
            if (target.willpowerBroken) {
                rejected.push(`${target.name} has already been broken.`);
                continue;
            }
            const outcome = normalizeWillpowerOutcome(effect.outcome ?? effect.willpowerOutcome, 'defeat');
            if (breakWillpower(state, target, { outcome, source: effect.reason || label, casterId: caster.id })) {
                applied.push({ type, targetId: target.id, outcome });
            } else {
                rejected.push(`Could not apply the defeat outcome to ${target.name}.`);
            }
            continue;
        }
        if (type === 'transform') {
            const target = getUnitById(state, effect.targetId);
            if (!target || target.defeated || target.fled) {
                rejected.push(`Unknown target "${effect.targetId}".`);
                continue;
            }
            if (effect.permanent === true && caster.side !== 'player') {
                rejected.push('Enemy-authored permanent transformations are disabled.');
                continue;
            }
            const transformed = applyTransform(state, target, effect);
            if (transformed.ok) applied.push({ type, targetId: target.id, ...transformed });
            else rejected.push(transformed.error || 'Transform failed.');
            continue;
        }
        if (type === 'terrain') {
            if (state.theater || !Array.isArray(state.terrain)) {
                rejected.push('Terrain effects are not supported in traditional combat.');
                continue;
            }
            const cells = Array.isArray(effect.cells) ? effect.cells
                : Array.isArray(effect.tiles) ? effect.tiles
                    : effect.x != null && effect.y != null ? [effect] : [];
            let changed = 0;
            for (const cell of cells.slice(0, 24)) {
                const x = Number(cell?.x);
                const y = Number(cell?.y);
                const terrainId = String(cell?.terrain || effect.terrain || '').toLowerCase();
                if (!inBounds(state, x, y) || !TC_TERRAIN[terrainId]) continue;
                const definition = TC_TERRAIN[terrainId];
                if (definition.walkable === false) {
                    const occupant = state.units.find(unit => !unit.defeated && !unit.fled && unit.x === x && unit.y === y);
                    if (occupant) continue;
                }
                state.terrain[y][x] = terrainId;
                changed += 1;
            }
            if (changed) {
                applied.push({ type, cells: changed, terrain: effect.terrain || '' });
                addLog(state, 'terrain', `${caster.name} reshapes the battlefield (${changed} cell${changed === 1 ? '' : 's'}).`, caster.id);
            } else {
                rejected.push('Terrain effect had no valid cells.');
            }
            continue;
        }
        if (type === 'summon') {
            const seed = effect.unit && typeof effect.unit === 'object' ? effect.unit : effect;
            const summon = normalizeUnitSeed({
                ...seed,
                name: seed.name || 'Summon',
                side: caster.side,
                color: seed.color || caster.color,
            }, {
                index: state.units.length,
                side: caster.side,
                defaultSpeed: caster.speed,
            });
            summon.summoned = true;
            summon.summonedBy = caster.id;
            summon.doneForRound = true;
            summon.actionUsed = true;
            summon.bonusUsed = true;
            const usedIds = new Set(state.units.map(unit => unit.id));
            let summonId = summon.id;
            let suffix = 2;
            while (usedIds.has(summonId)) {
                summonId = `${summon.id}-${suffix}`;
                suffix += 1;
            }
            summon.id = summonId;
            if (state.theater) {
                // No grid in traditional combat; every unit shares the abstract
                // theater position. The UI never renders coordinates.
                summon.x = 0;
                summon.y = 0;
            } else {
                const occupied = new Set(state.units.filter(unit => !unit.defeated && !unit.fled).map(unit => cellKey(unit.x, unit.y)));
                const spot = findFreeCell(state, caster.x, caster.y, occupied);
                if (!spot) {
                    rejected.push(`No free cell for ${summon.name}.`);
                    continue;
                }
                summon.x = spot.x;
                summon.y = spot.y;
            }
            state.units.push(summon);
            if (state.turnStyle === 'initiative' && Array.isArray(state.initiativeOrder) && !state.initiativeOrder.includes(summon.id)) {
                state.initiativeOrder.push(summon.id);
            }
            addLog(state, 'summon', `${caster.name} summons ${summon.name} (${summon.hp}/${summon.maxHp} HP).`, caster.id);
            applied.push({ type, unitId: summon.id, name: summon.name });
            continue;
        }
        if (type === 'log' || type === 'note') {
            if (effect.text) addLog(state, 'special', String(effect.text).slice(0, 400), caster.id);
            applied.push({ type: 'log' });
            continue;
        }
        rejected.push(`Unsupported effect type "${type}".`);
    }

    if (!applied.length) {
        for (const entry of spendSnapshots) restoreSpendState(entry.source, caster, entry.snapshot);
        return { ok: false, error: rejected.join(' ') || 'No usable effects were returned.', applied, rejected, ended: false };
    }

    if (skill) {
        if (skill.bonusAction) caster.bonusUsed = true;
        else caster.actionUsed = true;
    }
    if (item) {
        caster.actionUsed = true;
    }
    if (narrative) addLog(state, 'special', String(narrative).slice(0, 600), caster.id);
    addLog(state, 'special', `${caster.name} uses ${label}.`, caster.id);
    checkEncounterEnd(state);
    return { ok: true, applied, rejected, ended: state.status !== 'active' };
}

// ── Action interpretation ────────────────────────────────────────────────────

function rejectAction(state, action, error, source) {
    addLog(
        state,
        'rejected',
        `${source === 'agent' ? 'Agent' : 'Player'} action rejected${action?.type ? ` (${action.type})` : ''}: ${error}`,
        action?.unitId || null,
    );
    return { ok: false, error };
}

function validateActor(state, action, options) {
    const unit = getUnitById(state, action.unitId);
    if (!unit) return { error: `Unknown unit "${action.unitId}".` };
    if (unit.defeated) return { error: `${unit.name} is defeated.` };
    if (unit.downed) return { error: `${unit.name} is downed and unconscious.` };
    if (unit.fled) return { error: `${unit.name} has fled.` };
    if (unit.observing) return { error: `${unit.name} is standing back as a non-combatant observer.` };
    if (unit.surrendered) return { error: `${unit.name} has surrendered.` };
    if (isStunned(unit)) return { error: `${unit.name} is stunned.` };
    if (unit.doneForRound && !options.ignoreTurn) return { error: `${unit.name} has already finished acting this round.` };

    const aiControlled = isUnitAiControlled(state, unit);
    const actorSide = options.actorSide || (aiControlled ? 'agent' : 'player');
    if (actorSide === 'player' && unit.side !== 'player') {
        return { error: `${unit.name} is not player-controlled.` };
    }
    if (actorSide === 'agent' && unit.side === 'player' && !aiControlled) {
        return { error: `${unit.name} is player-controlled and cannot be moved by the combat agent.` };
    }

    if (state.turnStyle === 'phase') {
        if (state.phase === 'player' && unit.side !== 'player') {
            return { error: 'Only player units can act during the player phase.' };
        }
        if (state.phase === 'enemy' && unit.side === 'player' && !aiControlled) {
            return { error: 'Player units cannot act during the enemy phase.' };
        }
    } else if (!options.ignoreTurn) {
        const pending = state.phase === 'enemy' && Array.isArray(state.pendingAgentUnitIds)
            ? state.pendingAgentUnitIds
            : [];
        if (!pending.includes(unit.id)) {
            const active = getActiveUnit(state);
            if (active && active.id !== unit.id) {
                return { error: `It is ${active.name}'s turn, not ${unit.name}'s.` };
            }
        }
    }
    return { unit };
}

function findSkill(unit, skillId) {
    const needle = String(skillId || '').toLowerCase();
    return (unit.skills || []).find(skill => skill.id.toLowerCase() === needle || skill.name.toLowerCase() === needle) || null;
}

function findItem(unit, itemId) {
    const needle = String(itemId || '').toLowerCase();
    return (unit.items || []).find(item => item.id.toLowerCase() === needle || item.name.toLowerCase() === needle) || null;
}

/**
 * Validate a special skill/item declaration without consuming its action.
 * Used by the enemy-agent special resolver and the player UI before a resolver
 * call, so invalid declarations never reach the model.
 *
 * @param {object} state
 * @param {object} action
 * @param {{ actorSide?: 'player'|'agent', ignoreTurn?: boolean, ignoreRange?: boolean, ignoreDeployment?: boolean, ignoreLineOfSight?: boolean }} [options]
 * @returns {{ ok: boolean, error?: string, unit?: object, skill?: object|null, item?: object|null, target?: object|null, targets?: object[], anchor?: object, areaCells?: object[], area?: object|null, label?: string }}
 */
export function prepareSpecialAction(state, action, options = {}) {
    if (!state || state.status !== 'active') return { ok: false, error: 'The encounter is over.' };
    if (state.preparing?.active) return { ok: false, error: 'The encounter is still being prepared.' };
    if (state.deployment?.active && !options.ignoreDeployment) return { ok: false, error: 'Finish deployment before taking combat actions.' };
    if (!action || !action.type) return { ok: false, error: 'Invalid action.' };
    const actorCheck = validateActor(state, action, options);
    if (actorCheck.error) return { ok: false, error: actorCheck.error };
    const unit = actorCheck.unit;
    const skill = action.skillId ? findSkill(unit, action.skillId) : null;
    const item = action.itemId ? findItem(unit, action.itemId) : null;
    if (action.skillId && !skill) return { ok: false, error: `Unknown skill "${action.skillId}".` };
    if (action.itemId && !item) return { ok: false, error: `Unknown item "${action.itemId}".` };
    const source = skill || item;
    if (!source) return { ok: false, error: 'Special action needs a skillId or itemId.' };
    if (source.passive === true) return { ok: false, error: `${source.name} is passive and triggers automatically.` };
    if (source.kind !== 'special') return { ok: false, error: `${source.name} does not require special resolution.` };
    if (!hasUses(source, unit)) return { ok: false, error: `${source.name} has no uses left.` };
    const resourceKey = skill?.bonusAction ? 'bonusUsed' : 'actionUsed';
    if (unit[resourceKey]) {
        return { ok: false, error: skill?.bonusAction ? `${unit.name} has already used a bonus action.` : `${unit.name} has already used their action.` };
    }
    const area = normalizeArea(source.area ?? source.aoe);
    if (area) {
        if (state.theater || !state.grid) {
            const targetId = String(action.targetId || '').trim();
            const primary = area.origin === 'self' ? unit : (targetId ? getUnitById(state, targetId) : null);
            if (area.origin !== 'self' && (!primary || primary.defeated || primary.fled)) {
                return { ok: false, error: primary ? `${primary.name} is not a valid target.` : `${source.name} needs a target.` };
            }
            const areaResult = getTheaterAreaTargets(state, unit, source, primary, { ...options, allowEmpty: options.allowEmptyArea === true });
            if (!areaResult.ok) return { ok: false, error: areaResult.error || `${source.name} has no legal targets.` };
            return {
                ok: true,
                unit,
                skill,
                item,
                target: areaResult.targets[0] || primary || null,
                targets: areaResult.targets,
                anchor: areaResult.anchor,
                areaCells: [],
                area: areaResult.area,
                blocked: areaResult.blocked,
                friendly: areaResult.friendly,
                label: source.name,
            };
        }
        let anchor = null;
        if (area.origin === 'self') {
            anchor = { x: unit.x, y: unit.y };
        } else if (action.targetCell && Number.isInteger(Number(action.targetCell.x)) && Number.isInteger(Number(action.targetCell.y))) {
            anchor = { x: Number(action.targetCell.x), y: Number(action.targetCell.y) };
        } else {
            const targetId = String(action.targetId || '').trim();
            const primary = targetId ? getUnitById(state, targetId) : null;
            if (primary?.defeated || primary?.fled || primary?.observing || primary?.surrendered) {
                return { ok: false, error: `${primary.name} is not a valid target.` };
            }
            if (!primary) return { ok: false, error: `${source.name} needs a target or targetCell.` };
            anchor = { x: primary.x, y: primary.y };
        }
        const areaResult = getAreaTargets(state, unit, source, anchor, { ...options, allowEmpty: options.allowEmptyArea === true });
        if (!areaResult.ok) return { ok: false, error: areaResult.error || `${source.name} has no legal area.` };
        return {
            ok: true,
            unit,
            skill,
            item,
            target: areaResult.targets[0] || null,
            targets: areaResult.targets,
            anchor: areaResult.anchor,
            areaCells: areaResult.cells,
            area: areaResult.area,
            blocked: areaResult.blocked,
            friendly: areaResult.friendly,
            label: source.name,
        };
    }
    const targetId = String(action.targetId || unit.id).trim();
    const target = getUnitById(state, targetId);
    if (!target) return { ok: false, error: `Unknown target "${targetId}".` };
    if (target.defeated) return { ok: false, error: `${target.name} is already defeated.` };
    if (target.fled) return { ok: false, error: `${target.name} has fled.` };
    if (target.observing) return { ok: false, error: `${target.name} is a non-combatant observer and cannot be targeted.` };
    if (target.surrendered) return { ok: false, error: `${target.name} has already surrendered.` };
    const charmed = getStatusBehavior(unit, 'charmed');
    const frightened = getStatusBehavior(unit, 'frightened');
    if (target.id !== unit.id && ((charmed?.sourceId && charmed.sourceId === target.id)
        || (frightened?.sourceId && frightened.sourceId === target.id))) {
        return { ok: false, error: `${unit.name} cannot direct a harmful effect at ${target.name}.` };
    }
    const distance = unit.id === target.id ? 0 : chebyshev(unit, target);
    if (!options.ignoreRange && distance > (Number(source.range) || 0)) {
        return { ok: false, error: `${target.name} is out of ${source.name}'s range (${distance} cells, range ${source.range}).` };
    }
    return {
        ok: true,
        unit,
        skill,
        item,
        target,
        label: source.name,
    };
}

/**
 * Replace $caster / $target placeholders in a pre-authored effect template.
 * Also supports role selectors used by the Skill Registry:
 *   $caster, $target, $area, $areaHostile, $areaFriendly
 * and anchor-relative terrain `cellOffsets`. A transform may reference a stored
 * form with `formId`; the form's stats/loadout are expanded before validation.
 *
 * @param {object[]} effects
 * @param {{ casterId?: string, targetId?: string, targetIds?: string[], friendlyIds?: string[], hostileIds?: string[], anchor?: {x:number,y:number}, forms?: Record<string, object>, targetName?: string, casterName?: string }} ids
 * @returns {object[]}
 */
export function resolveEffectTemplate(effects, ids = {}) {
    const source = Array.isArray(effects) ? effects : [];
    const targetIds = Array.isArray(ids.targetIds) ? ids.targetIds.map(String).filter(Boolean) : [];
    const friendlyIds = Array.isArray(ids.friendlyIds) ? ids.friendlyIds.map(String).filter(Boolean) : [];
    const hostileIds = Array.isArray(ids.hostileIds) ? ids.hostileIds.map(String).filter(Boolean) : [];
    const forms = ids.forms && typeof ids.forms === 'object' ? ids.forms : {};

    const findForm = (formId) => {
        const key = String(formId || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        if (!key) return null;
        if (forms[key]) return forms[key];
        return Object.values(forms).find(form =>
            String(form?.id || '').toLowerCase() === key
            || String(form?.name || '').toLowerCase() === String(formId || '').toLowerCase(),
        ) || null;
    };

    const applyForm = (effect) => {
        if (!effect || typeof effect !== 'object' || !effect.formId) return effect;
        const form = findForm(effect.formId);
        if (!form) return effect;
        if (effect.type === 'transform') {
            const expanded = {
                type: 'transform',
                targetId: effect.targetId,
                formId: form.id || effect.formId,
            };
            if (effect.target != null) expanded.target = effect.target;
            if (effect.limit != null) expanded.limit = effect.limit;
            for (const key of [
                'name', 'classLabel', 'maxHp', 'hp', 'maxWillpower', 'willpower', 'ac',
                'attackBonus', 'spellAttackBonus', 'spellSaveDC', 'attackRange', 'damage',
                'damageType', 'speed', 'level', 'notes', 'glyph', 'color', 'attackResource',
                'willpowerDamage', 'attackWillpowerOutcome',
            ]) {
                if (form[key] != null && form[key] !== '') expanded[key] = form[key];
            }
            if (form.replaceSkills === true) {
                expanded.replaceSkills = true;
                expanded.skills = cloneJson(Array.isArray(form.skills) ? form.skills : []);
            } else if (Array.isArray(form.skills) && form.skills.length > 0) {
                expanded.replaceSkills = false;
                expanded.skills = cloneJson(form.skills);
            }
            if (Array.isArray(form.items) && form.items.length) expanded.items = cloneJson(form.items);
            if (Array.isArray(form.inventory) && form.inventory.length) expanded.inventory = cloneJson(form.inventory);
            expanded.permanent = effect.permanent == null
                ? (form.duration?.permanent === true)
                : effect.permanent === true;
            const rounds = effect.rounds == null ? (form.duration?.rounds || 0) : Number(effect.rounds) || 0;
            expanded.rounds = rounds;
            if (effect.name != null) expanded.name = effect.name;
            if (effect.classLabel != null) expanded.classLabel = effect.classLabel;
            return expanded;
        }
        if (effect.type === 'summon') {
            const expanded = {
                ...cloneJson(form),
                ...effect,
                type: 'summon',
                name: effect.name || form.name,
            };
            delete expanded.id;
            delete expanded.duration;
            delete expanded.status;
            delete expanded.source;
            return expanded;
        }
        return effect;
    };

    const replacementForTarget = (value, targetId) => {
        if (typeof value === 'string') {
            if (value === '$caster') return ids.casterId || '';
            if (value === '$target') return targetId || '';
            if (value === '$targetName') return ids.targetName || '';
            if (value === '$casterName') return ids.casterName || '';
            return value;
        }
        if (Array.isArray(value)) return value.map(entry => replacementForTarget(entry, targetId));
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, replacementForTarget(entry, targetId)]));
        }
        return value;
    };

    const selectorTargets = (selector, limit) => {
        let list = [];
        switch (String(selector || '')) {
            case '$caster':
                list = ids.casterId ? [String(ids.casterId)] : [];
                break;
            case '$target':
                list = ids.targetId ? [String(ids.targetId)] : [];
                break;
            case '$area':
                list = [...targetIds];
                break;
            case '$areaHostile':
                list = [...hostileIds];
                break;
            case '$areaFriendly':
                list = [...friendlyIds];
                break;
            default:
                list = [];
                break;
        }
        if (limit != null) list = list.slice(0, Math.max(1, Math.min(64, Number(limit) || list.length)));
        return [...new Set(list.filter(Boolean))];
    };

    const expandTerrainCells = (effect) => {
        if (!effect || effect.type !== 'terrain' || !Array.isArray(effect.cellOffsets)) return effect;
        const anchor = ids.anchor && Number.isFinite(Number(ids.anchor.x)) && Number.isFinite(Number(ids.anchor.y))
            ? { x: Number(ids.anchor.x), y: Number(ids.anchor.y) }
            : null;
        if (!anchor) return effect;
        const cells = effect.cellOffsets
            .map(offset => {
                const dx = Number(offset?.dx);
                const dy = Number(offset?.dy);
                if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
                return {
                    x: anchor.x + dx,
                    y: anchor.y + dy,
                    ...(effect.terrain ? { terrain: effect.terrain } : {}),
                };
            })
            .filter(Boolean)
            .slice(0, 64);
        const expanded = { ...effect, cells };
        delete expanded.cellOffsets;
        return expanded;
    };

    const expandOne = (raw) => {
        const effect = applyForm(cloneJson(raw));
        if (!effect || typeof effect !== 'object') return [];
        if (effect.target) {
            const targets = selectorTargets(effect.target, effect.limit);
            const results = [];
            for (const targetId of targets) {
                const copy = cloneJson(effect);
                delete copy.target;
                delete copy.limit;
                copy.targetId = targetId;
                results.push(expandTerrainCells(replacementForTarget(copy, targetId)));
            }
            return results;
        }
        const usesTarget = JSON.stringify(effect).includes('$target');
        if (usesTarget && targetIds.length) {
            return targetIds.map(targetId => expandTerrainCells(replacementForTarget(effect, targetId)));
        }
        return [expandTerrainCells(replacementForTarget(effect, ids.targetId || ''))];
    };

    const list = [];
    for (const entry of source) {
        list.push(...expandOne(entry));
    }
    return cloneJson(list);
}

function passiveLimitKey(state, unit, limit) {
    if (limit === 'per-round') return `r${Number(state?.round) || 1}`;
    if (limit === 'per-turn') return `r${Number(state?.round) || 1}:t${Number(state?.turnIndex) || 0}:${unit?.id || ''}`;
    if (limit === 'per-encounter') return 'encounter';
    return '';
}

function consumePassiveLimit(state, unit, skill) {
    const trigger = normalizePassiveTrigger(skill?.trigger);
    if (trigger.limit === 'per-hit') return true;
    const key = passiveLimitKey(state, unit, trigger.limit);
    if (!key) return true;
    unit.passiveUsage = unit.passiveUsage && typeof unit.passiveUsage === 'object' ? unit.passiveUsage : {};
    const id = String(skill.id || skill.name || 'passive');
    const previous = unit.passiveUsage[id];
    const entry = previous && previous.key === key
        ? { key, count: Math.max(0, Number(previous.count) || 0) }
        : { key, count: 0 };
    if (entry.count >= trigger.count) return false;
    entry.count += 1;
    unit.passiveUsage[id] = entry;
    return true;
}

function passiveAreaUnits(state, caster, target, skill) {
    const living = (state?.units || []).filter(unit => unit && !unit.defeated && !unit.fled);
    const area = normalizeArea(skill?.area ?? skill?.aoe);
    if (!area || !state?.grid || state.theater) return living;
    const anchor = area.origin === 'self' ? caster : (target || caster);
    if (!anchor || !Number.isFinite(Number(anchor.x)) || !Number.isFinite(Number(anchor.y))) return living;
    return living.filter(unit => withinPassiveArea(anchor, unit, area));
}

function withinPassiveArea(anchor, unit, area) {
    if (!unit || !Number.isFinite(Number(unit.x)) || !Number.isFinite(Number(unit.y))) return false;
    const dx = Math.abs(Number(unit.x) - Number(anchor.x));
    const dy = Math.abs(Number(unit.y) - Number(anchor.y));
    const radius = Math.max(1, Number(area?.radius) || 1);
    if (String(area?.shape || 'burst').toLowerCase() === 'line') {
        return dx === 0 || dy === 0 ? Math.max(dx, dy) <= radius : false;
    }
    return Math.max(dx, dy) <= radius;
}

function passiveEffectList(state, caster, target, skill) {
    const areaUnits = passiveAreaUnits(state, caster, target, skill);
    const targetIds = areaUnits.map(unit => unit.id);
    const friendlyIds = areaUnits
        .filter(unit => isFriendlySide(caster?.side, unit.side))
        .map(unit => unit.id);
    const hostileIds = areaUnits
        .filter(unit => isHostileSide(caster?.side, unit.side))
        .map(unit => unit.id);
    return resolveEffectTemplate(skill?.effectTemplate, {
        casterId: caster?.id || '',
        casterName: caster?.name || '',
        targetId: target?.id || caster?.id || '',
        targetName: target?.name || '',
        targetIds,
        friendlyIds,
        hostileIds,
        anchor: target && Number.isFinite(Number(target.x))
            ? { x: Number(target.x), y: Number(target.y) }
            : (caster && Number.isFinite(Number(caster.x)) ? { x: Number(caster.x), y: Number(caster.y) } : null),
        forms: {},
    });
}

const PASSIVE_EVENT_LABELS = {
    attacked: ' when hit',
    'round-start': ' at round start',
    'battle-start': ' at battle start',
    'turn-start': ' at turn start',
    damaged: ' when damaged',
    'low-hp': ' when badly wounded',
    kill: ' on a kill',
    'willpower-break': ' on a Willpower break',
};

function applyPassiveSkill(state, caster, target, skill, rng, event) {
    if (!caster || caster.defeated || caster.fled) return false;
    if (!Array.isArray(skill?.effectTemplate) || !skill.effectTemplate.length) return false;
    if (!consumePassiveLimit(state, caster, skill)) return false;
    const effects = passiveEffectList(state, caster, target, skill);
    if (!effects.length) return false;
    addLog(
        state,
        'passive',
        `${caster.name}'s ${skill.name} triggers${PASSIVE_EVENT_LABELS[event] || ''}.`,
        caster.id,
    );
    applySpecialEffects(state, effects, {
        casterId: caster.id,
        label: skill.name,
        rng,
        maxEffects: Math.max(8, effects.length),
    });
    return true;
}

function applyPassiveTriggers(state, event, context = {}) {
    const unit = context.unit;
    if (!unit || unit.defeated || unit.fled) return 0;
    const depth = Math.max(0, Number(state.passiveTriggerDepth) || 0);
    if (depth >= 6) return 0;
    state.passiveTriggerDepth = depth + 1;
    let triggered = 0;
    try {
        const target = event === 'attacked' || event === 'damaged' || event === 'low-hp'
            ? (context.attacker || context.target || unit)
            : (event === 'hit' || event === 'kill' || event === 'willpower-break'
                ? (context.target || unit)
                : unit);
        for (const skill of unit.skills || []) {
            if (!passiveMatchesEvent(skill, event, context)) continue;
            const trigger = normalizePassiveTrigger(skill.trigger);
            if (trigger.condition) {
                const variables = buildCombatVariableContext(state, {
                    unit,
                    target,
                    statusId: context.statusId || trigger.condition.statusId,
                });
                if (!combatConditionMet(trigger.condition, variables)) continue;
            }
            if (!target) continue;
            if (applyPassiveSkill(state, unit, target, skill, context.rng || Math.random, event)) triggered += 1;
        }
    } finally {
        state.passiveTriggerDepth = depth;
    }
    return triggered;
}

function applyAttackSkillRider(state, caster, target, skill, rng) {
    if (!skill || skill.passive || skill.kind === 'special') return false;
    if (!Array.isArray(skill.effectTemplate) || !skill.effectTemplate.length) return false;
    if (!caster || !target || target.defeated || target.fled) return false;
    const effects = passiveEffectList(state, caster, target, skill);
    if (!effects.length) return false;
    applySpecialEffects(state, effects, {
        casterId: caster.id,
        label: skill.name,
        rng,
        maxEffects: Math.max(8, effects.length),
    });
    return true;
}

function resolveTarget(state, unit, action, options) {
    const targetId = String(action.targetId || options.defaultTargetId || '').trim();
    if (!targetId) return { target: null };
    const target = getUnitById(state, targetId);
    if (!target) return { target: null, error: `Unknown target "${targetId}".` };
    if (target.defeated) return { target: null, error: `${target.name} is already defeated.` };
    if (target.fled) return { target: null, error: `${target.name} has fled.` };
    if (target.observing) return { target: null, error: `${target.name} is a non-combatant observer and cannot be targeted.` };
    if (target.surrendered) return { target: null, error: `${target.name} has already surrendered.` };
    return { target };
}

function resolveAreaAction(state, unit, source, action, options = {}) {
    const area = normalizeArea(source?.area ?? source?.aoe);
    if (!area) return null;
    if (state.theater || !state.grid) {
        const primaryResult = area.origin === 'self'
            ? { target: unit }
            : resolveTarget(state, unit, action, options);
        if (area.origin !== 'self' && !primaryResult.target) {
            return { ok: false, error: primaryResult.error || `${source.name} needs a target.` };
        }
        return getTheaterAreaTargets(state, unit, source, primaryResult.target, options);
    }
    let anchor = null;
    if (area.origin === 'self') {
        anchor = { x: unit.x, y: unit.y };
    } else if (action?.targetCell && Number.isInteger(Number(action.targetCell.x)) && Number.isInteger(Number(action.targetCell.y))) {
        anchor = { x: Number(action.targetCell.x), y: Number(action.targetCell.y) };
    } else {
        const targetResult = resolveTarget(state, unit, action, options);
        if (!targetResult.target) {
            return { ok: false, error: targetResult.error || `${source.name} needs a target cell.` };
        }
        anchor = { x: targetResult.target.x, y: targetResult.target.y };
    }
    return getAreaTargets(state, unit, source, anchor, options);
}

function resolveAreaAttack(state, unit, source, areaResult, options, rng, sourceLabel) {
    const label = source.name;
    const atSuffix = state.theater || !areaResult.anchor ? '' : ` at (${areaResult.anchor.x},${areaResult.anchor.y})`;
    addLog(
        state,
        'attack',
        `${unit.name} uses ${label} (${describeArea(areaResult.area)})${atSuffix}, catching ${areaResult.targets.length} target${areaResult.targets.length === 1 ? '' : 's'}.`,
        unit.id,
    );
    let hits = 0;
    for (const target of areaResult.targets) {
        if (target.defeated || target.fled) continue;
        const result = resolveAttack(state, unit, target, {
            rng,
            source: sourceLabel,
            attackBonus: getSourceAttackBonus(state, unit, source, target),
            damage: source.damage || unit.damage || '1d6',
            damageType: source.damageType || '',
            resource: source.resource,
            willpowerDamage: source.willpowerDamage,
            willpowerOutcome: source.willpowerOutcome,
            label,
            consumeAction: false,
            deferEndCheck: true,
            sourceSkill: source,
            range: source.range,
            area: source.area,
        });
        if (result.ok && result.hit) hits += 1;
    }
    checkEncounterEnd(state);
    return {
        ok: true,
        log: `${label} resolved against ${areaResult.targets.length} target${areaResult.targets.length === 1 ? '' : 's'} (${hits} hit).`,
        ended: state.status !== 'active',
        area: areaResult,
    };
}

function resolveAreaHeal(state, unit, source, areaResult, rng) {
    const label = source.name;
    addLog(
        state,
        'skill',
        `${unit.name} uses ${label} (${describeArea(areaResult.area)}) on ${areaResult.targets.length} target${areaResult.targets.length === 1 ? '' : 's'}.`,
        unit.id,
    );
    for (const target of areaResult.targets) {
        const expression = scaledSourceExpression({
            heal: source.heal || source.amount || '1d8+2',
            scale: source.scale,
        }, state, unit, target, 'heal');
        const amount = rollCombatExpression(state, expression, {
            unit,
            target,
            statusId: source.scale?.statusId,
            rng,
        }).total;
        if (source.resource === 'both') {
            healUnit(state, target, amount, label, 'hp');
            healUnit(state, target, amount, label, 'willpower');
        } else {
            healUnit(state, target, amount, label, source.resource);
        }
    }
    checkEncounterEnd(state);
    return {
        ok: true,
        log: `${label} healed ${areaResult.targets.length} target${areaResult.targets.length === 1 ? '' : 's'}.`,
        ended: state.status !== 'active',
        area: areaResult,
    };
}

function resolveAreaBuff(state, unit, source, areaResult) {
    const label = source.name;
    addLog(
        state,
        'skill',
        `${unit.name} uses ${label} (${describeArea(areaResult.area)}) on ${areaResult.targets.length} target${areaResult.targets.length === 1 ? '' : 's'}.`,
        unit.id,
    );
    for (const target of areaResult.targets) {
        addStatus(state, target, {
            id: slug(label, 'buff'),
            label,
            rounds: source.rounds || 2,
            acBonus: source.acBonus,
            attackBonus: source.attackBonus,
            damageBonus: source.damageBonus,
            damageReduction: source.damageReduction,
            scale: source.scale,
            condition: source.condition,
            description: source.description,
        });
    }
    checkEncounterEnd(state);
    return {
        ok: true,
        log: `${label} affected ${areaResult.targets.length} target${areaResult.targets.length === 1 ? '' : 's'}.`,
        ended: state.status !== 'active',
        area: areaResult,
    };
}

function maybeGrantPhaseBossExtraAction(state, unit) {
    if (!state || state.status !== 'active' || state.turnStyle !== 'phase') return;
    if (!unit?.isBoss || !unit.bossMeta || !isBossOutnumbered(state, unit)) return;
    if (Number(unit.bossMeta.extraActionUsedRound) === Number(state.round)) return;
    unit.bossMeta.extraActionUsedRound = Number(state.round) || 1;
    unit.actionUsed = false;
    addLog(state, 'boss', `${unit.name} seizes an outnumbered Boss Extra Activation!`, unit.id);
}

/**
 * Apply one already-normalized action.
 * @param {object} state
 * @param {object} action
 * @param {{ rng?: () => number, actorSide?: 'player'|'agent', ignoreTurn?: boolean, source?: string }} [options]
 * @returns {{ ok: boolean, error?: string, log?: string, ended?: boolean }}
 */
export function applyAction(state, action, options = {}) {
    if (!state || state.status !== 'active') return { ok: false, error: 'The encounter is over.' };
    if (state.preparing?.active) return { ok: false, error: 'The encounter is still being prepared.' };
    if (state.deployment?.active && !options.ignoreDeployment) {
        return { ok: false, error: 'Finish deployment before taking combat actions.' };
    }
    if (!action || !action.type) return { ok: false, error: 'Invalid action.' };
    const catalog = Array.isArray(state.actionCatalog) && state.actionCatalog.length
        ? state.actionCatalog
        : DEFAULT_TACTICAL_ACTION_CATALOG;
    if (!isActionEnabled(catalog, action.type)) {
        return rejectAction(state, action, `Action "${action.type}" is disabled in the action catalogue.`, options.source);
    }

    const actorCheck = validateActor(state, action, options);
    if (actorCheck.error) return rejectAction(state, action, actorCheck.error, options.source);
    const unit = actorCheck.unit;
    const rng = options.rng || createStateRng(state);
    const source = options.source || 'player';

    switch (action.type) {
        case 'move': {
            if (unit.doneForRound) return rejectAction(state, action, 'This unit has finished acting.', source);
            const destination = action.to;
            if (!destination || !Number.isInteger(destination.x) || !Number.isInteger(destination.y)) {
                return rejectAction(state, action, 'Move destination must contain integer x and y.', source);
            }
            if (!inBounds(state, destination.x, destination.y)) {
                return rejectAction(state, action, 'Move destination is outside the grid.', source);
            }
            if (!isWalkableTerrain(state, destination.x, destination.y)) {
                return rejectAction(state, action, 'Move destination is impassable terrain.', source);
            }
            const occupant = state.units.find(other => other !== unit && !other.defeated && !other.fled && !other.observing && !other.surrendered
                && other.x === destination.x && other.y === destination.y);
            if (occupant) return rejectAction(state, action, `${occupant.name} is standing there.`, source);
            const path = Array.isArray(action.path) && action.path.length
                ? action.path
                : findPath(state, unit, destination);
            if (!path) return rejectAction(state, action, 'No legal path to that cell.', source);
            const last = path[path.length - 1];
            if (!last || last.x !== destination.x || last.y !== destination.y) {
                const resolved = findPath(state, unit, destination);
                if (!resolved) return rejectAction(state, action, 'No legal path to that cell.', source);
                return applyMove(state, unit, resolved, rng, source);
            }
            return applyMove(state, unit, path, rng, source);
        }

        case 'dash': {
            if (state.theater) return rejectAction(state, action, 'Dash is only available in grid tactical combat.', source);
            if (unit.actionUsed) return rejectAction(state, action, `${unit.name} has already used their action.`, source);
            unit.actionUsed = true;
            const bonus = Math.max(1, Number(unit.speed) || TC_DEFAULT_MOVEMENT);
            unit.dashBonus = (Number(unit.dashBonus) || 0) + bonus;
            const left = getUnitMovementBudget(unit);
            addLog(state, 'move', `${unit.name} dashes (+${bonus} movement; ${left} cell${left === 1 ? '' : 's'} remaining this turn).`, unit.id);
            return { ok: true, log: `Dashed (+${bonus} movement).`, ended: false };
        }

        case 'attack': {
            if (unit.actionUsed) return rejectAction(state, action, `${unit.name} has already used their action.`, source);
            const { target, error } = resolveTarget(state, unit, action, options);
            if (!target) return rejectAction(state, action, error || 'Attack needs a targetId.', source);
            if (!canTarget(unit, target, 'attack')) return rejectAction(state, action, 'That target is not hostile.', source);
            const attackRange = Number(unit.attackRange) || 1;
            if (state.theater && !options.ignoreRange && attackRange <= 1
                && (target.row || 'front') === 'back' && hasFrontlineScreen(state, target.side)) {
                return rejectAction(
                    state,
                    action,
                    `${target.name} is screened in the Back Row by living Front Row defenders (use a ranged attack, spell, or clear the Front Row).`,
                    source,
                );
            }
            const distance = chebyshev(unit, target);
            if (!options.ignoreRange && distance > attackRange) {
                return rejectAction(state, action, `${target.name} is out of range (${distance} cells, range ${unit.attackRange}).`, source);
            }
            if (!options.ignoreLineOfSight && attackRange > 1 && !hasLineOfSight(state, unit, target)) {
                return rejectAction(state, action, 'Line of sight is blocked.', source);
            }
            const schedule = getUnitAttackSchedule(unit);
            if (schedule.length <= 1) {
                const res = resolveAttack(state, unit, target, {
                    rng,
                    source,
                    attackBonus: getEffectiveAttackBonus(state, unit, 0, target),
                    damage: schedule[0]?.damage || unit.damage,
                    damageType: schedule[0]?.damageType || unit.damageType || '',
                    resource: unit.attackResource,
                    willpowerDamage: unit.willpowerDamage,
                    willpowerOutcome: unit.attackWillpowerOutcome,
                    label: unit.weaponName || 'attack',
                    consumeAction: true,
                });
                if (res.ok && !res.ended) maybeGrantPhaseBossExtraAction(state, unit);
                return res;
            }
            let hits = 0;
            let totalAttacks = 0;
            let lastLog = '';
            unit.actionUsed = true;
            for (let i = 0; i < schedule.length; i += 1) {
                if (state.status !== 'active' || target.defeated || target.fled || target.downed) break;
                const entry = schedule[i];
                totalAttacks += 1;
                const extraMod = (Number(entry.bonus) || 0) - (Number(unit.attackBonus) || 0);
                const strikeLabel = `${entry.label || unit.weaponName || 'attack'} (${i + 1}/${schedule.length})`;
                const res = resolveAttack(state, unit, target, {
                    rng,
                    source,
                    attackBonus: getEffectiveAttackBonus(state, unit, extraMod, target),
                    damage: entry.damage || unit.damage,
                    damageType: entry.damageType || unit.damageType || '',
                    resource: unit.attackResource,
                    willpowerDamage: unit.willpowerDamage,
                    willpowerOutcome: unit.attackWillpowerOutcome,
                    label: strikeLabel,
                    consumeAction: false,
                    deferEndCheck: true,
                });
                if (res.ok && res.hit) hits += 1;
                if (res.log) lastLog = res.log;
            }
            checkEncounterEnd(state);
            if (state.status === 'active') maybeGrantPhaseBossExtraAction(state, unit);
            return {
                ok: true,
                hit: hits > 0,
                hits,
                attacks: totalAttacks,
                log: totalAttacks > 1
                    ? `${totalAttacks} attacks (${hits} hit${hits === 1 ? '' : 's'}).`
                    : (lastLog || 'Attack resolved.'),
                ended: state.status !== 'active',
            };
        }

        case 'skill': {
            const skill = findSkill(unit, action.skillId);
            if (!skill) return rejectAction(state, action, `Unknown skill "${action.skillId}".`, source);
            if (skill.passive === true) return rejectAction(state, action, `${skill.name} is passive and triggers automatically.`, source);
            if (skill.kind === 'special') {
                return rejectAction(state, action, `${skill.name} requires special resolution by the combat agent.`, source);
            }
            if (!hasUses(skill, unit)) return rejectAction(state, action, `${skill.name} has no uses left.`, source);
            const resourceKey = skill.bonusAction ? 'bonusUsed' : 'actionUsed';
            if (unit[resourceKey]) {
                return rejectAction(state, action, skill.bonusAction
                    ? `${unit.name} has already used a bonus action.`
                    : `${unit.name} has already used their action.`, source);
            }
            const areaResult = resolveAreaAction(state, unit, skill, action, options);
            if (areaResult) {
                if (!areaResult.ok) return rejectAction(state, action, areaResult.error || `No legal targets for ${skill.name}.`, source);
                unit[resourceKey] = true;
                consumeUse(skill, unit);
                let res;
                if (skill.kind === 'attack') res = resolveAreaAttack(state, unit, skill, areaResult, options, rng, source);
                else if (skill.kind === 'heal') res = resolveAreaHeal(state, unit, skill, areaResult, rng);
                else res = resolveAreaBuff(state, unit, skill, areaResult);
                if (!skill.bonusAction && res.ok && !res.ended) maybeGrantPhaseBossExtraAction(state, unit);
                return res;
            }
            const wantsSelf = skill.target === 'self' || (skill.kind !== 'attack' && !action.targetId);
            const targetResult = wantsSelf ? { target: unit } : resolveTarget(state, unit, action, options);
            const target = targetResult.target;
            if (!target) return rejectAction(state, action, targetResult.error || `${skill.name} needs a target.`, source);
            if (!canTarget(unit, target, skill.kind)) {
                return rejectAction(state, action, `${skill.name} cannot target ${target.name}.`, source);
            }
            if (state.theater && skill.kind === 'attack' && !options.ignoreRange
                && (Number(skill.range) || 1) <= 1 && !skill.spell
                && (target.row || 'front') === 'back' && hasFrontlineScreen(state, target.side)) {
                return rejectAction(
                    state,
                    action,
                    `${target.name} is screened in the Back Row by living Front Row defenders.`,
                    source,
                );
            }
            const distance = unit.id === target.id ? 0 : chebyshev(unit, target);
            if (!options.ignoreRange && distance > (Number(skill.range) || 1)) {
                return rejectAction(state, action, `${target.name} is out of ${skill.name}'s range (${distance} cells, range ${skill.range}).`, source);
            }
            if (!options.ignoreLineOfSight && skill.kind === 'attack' && (Number(skill.range) || 1) > 1 && !hasLineOfSight(state, unit, target)) {
                return rejectAction(state, action, 'Line of sight is blocked.', source);
            }
            if (skill.condition) {
                const conditionContext = buildCombatVariableContext(state, {
                    unit,
                    target,
                    statusId: skill.scale?.statusId,
                });
                if (!combatConditionMet(skill.condition, conditionContext)) {
                    return rejectAction(state, action, `${skill.name}'s condition was not met.`, source);
                }
            }
            unit[resourceKey] = true;
            consumeUse(skill, unit);
            if (skill.kind === 'attack') {
                const res = resolveAttack(state, unit, target, {
                    rng,
                    source,
                    attackBonus: getSourceAttackBonus(state, unit, skill, target),
                    damage: skill.damage || unit.damage || '1d6',
                    damageType: skill.damageType || '',
                    resource: skill.resource,
                    willpowerDamage: skill.willpowerDamage,
                    willpowerOutcome: skill.willpowerOutcome,
                    label: skill.name,
                    consumeAction: !skill.bonusAction,
                    sourceSkill: skill,
                    range: skill.range,
                    area: skill.area,
                });
                if (!skill.bonusAction && res.ok && !res.ended) maybeGrantPhaseBossExtraAction(state, unit);
                return res;
            }
            if (skill.kind === 'heal') {
                const healExpression = scaledSourceExpression({
                    heal: skill.heal || '1d8+2',
                    scale: skill.scale,
                }, state, unit, target, 'heal');
                const heal = rollCombatExpression(state, healExpression, {
                    unit,
                    target,
                    statusId: skill.scale?.statusId,
                    rng,
                }).total;
                if (skill.resource === 'both') {
                    healUnit(state, target, heal, skill.name, 'hp');
                    healUnit(state, target, heal, skill.name, 'willpower');
                } else {
                    healUnit(state, target, heal, skill.name, skill.resource);
                }
                addLog(state, 'skill', `${unit.name} uses ${skill.name} on ${target.name}.`, unit.id);
            } else {
                addStatus(state, target, {
                    id: slug(skill.name, 'buff'),
                    label: skill.name,
                    rounds: skill.rounds || 2,
                    acBonus: skill.acBonus,
                    attackBonus: skill.attackBonus,
                    damageBonus: skill.damageBonus,
                    damageReduction: skill.damageReduction,
                    scale: skill.scale,
                    condition: skill.condition,
                    description: skill.description,
                });
                addLog(state, 'skill', `${unit.name} uses ${skill.name} on ${target.name}.`, unit.id);
            }
            checkEncounterEnd(state);
            if (!skill.bonusAction && state.status === 'active') maybeGrantPhaseBossExtraAction(state, unit);
            return { ok: true, log: `${skill.name} used.`, ended: state.status !== 'active' };
        }

        case 'item': {
            if (unit.actionUsed) return rejectAction(state, action, `${unit.name} has already used their action.`, source);
            const item = findItem(unit, action.itemId);
            if (!item) return rejectAction(state, action, `Unknown item "${action.itemId}".`, source);
            if (item.kind === 'special') {
                return rejectAction(state, action, `${item.name} requires special resolution by the combat agent.`, source);
            }
            if (!hasUses(item, unit)) return rejectAction(state, action, `${item.name} has no uses left.`, source);
            const areaResult = resolveAreaAction(state, unit, item, action, options);
            if (areaResult) {
                if (!areaResult.ok) return rejectAction(state, action, areaResult.error || `No legal targets for ${item.name}.`, source);
                unit.actionUsed = true;
                consumeUse(item, unit);
                if (item.kind === 'heal') return resolveAreaHeal(state, unit, item, areaResult, rng);
                return resolveAreaBuff(state, unit, item, areaResult);
            }
            const targetResult = action.targetId ? resolveTarget(state, unit, action, options) : { target: unit };
            const target = targetResult.target;
            if (!target) return rejectAction(state, action, targetResult.error || 'Item target is invalid.', source);
            const itemTarget = item.target || 'ally';
            if (itemTarget === 'ally' && !isFriendly(unit.side, target.side)) {
                return rejectAction(state, action, 'This item can only target allies.', source);
            }
            if (itemTarget === 'enemy' && !isHostile(unit.side, target.side)) {
                return rejectAction(state, action, 'This item can only target enemies.', source);
            }
            const distance = unit.id === target.id ? 0 : chebyshev(unit, target);
            if (!options.ignoreRange && distance > (Number(item.range) || 0)) {
                return rejectAction(state, action, `${target.name} is out of item range.`, source);
            }
            unit.actionUsed = true;
            consumeUse(item, unit);
            if (item.kind === 'heal') {
                const amount = rollCombatExpression(state, item.amount || '2d4+2', {
                    unit,
                    target,
                    rng,
                }).total;
                if (item.resource === 'both') {
                    healUnit(state, target, amount, item.name, 'hp');
                    healUnit(state, target, amount, item.name, 'willpower');
                } else {
                    healUnit(state, target, amount, item.name, item.resource);
                }
            } else {
                addStatus(state, target, {
                    id: slug(item.name, 'item'),
                    label: item.name,
                    rounds: item.rounds || 2,
                    acBonus: item.acBonus,
                    attackBonus: item.attackBonus,
                    damageBonus: item.damageBonus,
                    damageReduction: item.damageReduction,
                    scale: item.scale,
                    condition: item.condition,
                    description: item.description,
                });
            }
            checkEncounterEnd(state);
            return { ok: true, log: `${item.name} used.`, ended: state.status !== 'active' };
        }

        case 'defend': {
            if (unit.actionUsed) return rejectAction(state, action, `${unit.name} has already used their action.`, source);
            unit.actionUsed = true;
            unit.defending = true;
            addStatus(state, unit, {
                id: 'defending',
                label: 'Defending',
                rounds: 1,
                acBonus: 0,
                refSaveBonus: 2,
                incomingAttackDisadvantage: true,
                description: 'Incoming attacks suffer Disadvantage; +2 Reflex saves until next turn.',
            });
            addLog(state, 'defend', `${unit.name} takes a defensive stance (incoming attacks at Disadvantage, +2 Reflex saves).`, unit.id);
            return { ok: true, log: 'Defending (incoming Disadvantage, +2 Ref).' };
        }

        case 'stabilize': {
            if (unit.actionUsed) return rejectAction(state, action, `${unit.name} has already used their action.`, source);
            const targetId = String(action.targetId || '').trim();
            const target = targetId ? getUnitById(state, targetId) : null;
            if (!target) return rejectAction(state, action, 'Stabilize needs a downed ally targetId.', source);
            if (!isFriendly(unit.side, target.side)) return rejectAction(state, action, 'You can only stabilize friendly units.', source);
            if (!target.downed || target.defeated || target.fled) {
                return rejectAction(state, action, `${target.name} is not downed.`, source);
            }
            if (!state.theater && !options.ignoreRange && chebyshev(unit, target) > 1) {
                return rejectAction(state, action, `${target.name} must be adjacent to stabilize.`, source);
            }
            unit.actionUsed = true;
            target.stabilized = true;
            target.deathSaves = { ...(target.deathSaves || { successes: 0, failures: 0 }), successes: 3 };
            addLog(state, 'stabilize', `${unit.name} stabilizes ${target.name} (no longer rolling death saves).`, unit.id);
            return { ok: true, log: `Stabilized ${target.name}.`, ended: false };
        }

        case 'switch_row': {
            if (unit.bonusUsed) return rejectAction(state, action, `${unit.name} has already used their bonus action.`, source);
            const currentRow = unit.row === 'back' ? 'back' : 'front';
            const nextRow = action.row === 'front' || action.row === 'back'
                ? action.row
                : (currentRow === 'front' ? 'back' : 'front');
            if (currentRow === nextRow) {
                return rejectAction(state, action, `${unit.name} is already in the ${nextRow} row.`, source);
            }
            unit.bonusUsed = true;
            unit.row = nextRow;
            addLog(state, 'row', `${unit.name} shifts to the ${nextRow} row.`, unit.id);
            return { ok: true, log: `Switched to ${nextRow} row.`, ended: false };
        }

        case 'wait': {
            unit.actionUsed = true;
            unit.doneForRound = true;
            addLog(state, 'wait', `${unit.name} waits.`, unit.id);
            return { ok: true, log: 'Waited.' };
        }

        case 'flee': {
            if (unit.fled || unit.defeated) return rejectAction(state, action, `${unit.name} cannot flee.`, source);
            if (state.rules?.allowFlee === false) return rejectAction(state, action, 'Fleeing is disabled for this encounter.', source);
            unit.fled = true;
            unit.doneForRound = true;
            addLog(state, 'flee', `${unit.name} flees the battlefield.`, unit.id);
            checkEncounterEnd(state);
            return { ok: true, log: 'Fled.', ended: state.status !== 'active' };
        }

        default:
            return rejectAction(state, action, `Unsupported action type "${action.type}".`, source);
    }
}

function openingNameMatch(candidate, wanted) {
    const left = String(candidate || '').trim().toLowerCase();
    const right = String(wanted || '').trim().toLowerCase();
    if (!left || !right) return false;
    return left === right || left.includes(right) || right.includes(left);
}

function findOpeningUnit(state, wanted, side) {
    const needle = String(wanted || '').trim();
    if (!needle) return null;
    return state.units.find(unit => unit.side === side && openingNameMatch(unit.name, needle)) || null;
}

/**
 * Mark the opposing side as surprised for the first round. The enemy loses its
 * first activation; normal turns resume in round 2.
 * @param {object} state
 * @param {'player'} [side]
 * @returns {boolean}
 */
export function applySurprise(state, side = 'player') {
    if (!state || state.status !== 'active') return false;
    if (side !== 'player') return false;
    const enemies = state.units.filter(unit => unit.side === 'enemy' && !unit.defeated && !unit.fled);
    if (!enemies.length) return false;
    if (Number(state.surprise?.remaining) > 0 && enemies.every(unit => unit.surprised)) return true;
    state.surprise = { remaining: 1, side: 'player' };
    for (const enemy of enemies) enemy.surprised = true;
    addLog(state, 'surprise', 'The enemy is caught off guard and loses their first activation.', null);
    if (state.turnStyle === 'phase') {
        state.phase = 'player';
    } else {
        state.turnIndex = 0;
        state.pendingAgentUnitIds = [];
        advanceTurnPointerToLiving(state);
        const active = getActiveUnit(state);
        state.phase = active && isUnitAiControlled(state, active) ? 'enemy' : 'player';
    }
    return true;
}

/**
 * Resolve the player's declared pre-combat action on the freshly built board.
 * Ordinary attacks and parsed skills/items are deterministic and apply here.
 * Special/freeform effects return `requiresAgent: true` so the UI can invoke
 * the special resolver after the narrator generation has finished.
 *
 * @param {object} state
 * @param {object|string} opening
 * @param {{ rng?: () => number }} [options]
 * @returns {{ ok: boolean, requiresAgent?: boolean, actorId?: string, targetId?: string, skillId?: string, itemId?: string, ended?: boolean, error?: string }}
 */
export function applyOpeningAction(state, opening, options = {}) {
    if (!state || state.status !== 'active') return { ok: false, error: 'The encounter is already over.' };
    const request = typeof opening === 'string' ? { text: opening } : { ...(opening || {}) };
    const text = String(request.text || request.description || '').trim();
    if (!text) return { ok: false, error: 'No opening action was supplied.' };

    const players = state.units.filter(unit => unit.side === 'player' && !unit.defeated && !unit.fled && !unit.observing && !unit.surrendered);
    if (!players.length) return { ok: false, error: 'No player unit can perform the opening action.' };
    const actor = findOpeningUnit(state, request.actorName, 'player')
        || players.find(unit => text.toLowerCase().includes(String(unit.name || '').toLowerCase()))
        || players[0];
    const enemies = state.units.filter(unit => unit.side === 'enemy' && !unit.defeated && !unit.fled);
    const target = (request.targetId ? getUnitById(state, String(request.targetId)) : null)
        || findOpeningUnit(state, request.targetName, 'enemy')
        || (request.targetName ? findOpeningUnit(state, request.targetName, 'ally') : null)
        || enemies[0]
        || null;

    const inferSurprise = request.surprise === true
        || /\b(ambush|ambushes|surprise|surprised|sneak attack|from behind|caught off guard)\b/i.test(text);
    const skill = (actor.skills || []).find(entry => {
        if (request.skillName && openingNameMatch(entry.name, request.skillName)) return true;
        return text.toLowerCase().includes(String(entry.name || '').toLowerCase());
    }) || null;
    const item = !skill ? (actor.items || []).find(entry => {
        if (request.itemName && openingNameMatch(entry.name, request.itemName)) return true;
        return text.toLowerCase().includes(String(entry.name || '').toLowerCase());
    }) || null : null;

    const looksFreeform = !skill && !item
        && /\b(cast|casting|spell|summon|summons|conjure|invoke|unleash|channel|ritual|scroll|wand|potion|vial)\b/i.test(text);
    if (skill?.kind === 'special' || item?.kind === 'special' || looksFreeform) {
        state.opening = {
            ...request,
            text,
            surprise: inferSurprise,
            resolved: false,
            requiresAgent: true,
            actorId: actor.id,
            targetId: target?.id || '',
            skillId: skill?.id || '',
            itemId: item?.id || '',
            log: '',
            error: '',
            resolvedAt: 0,
        };
        // The surprise round begins immediately even though the special effect
        // itself is resolved asynchronously by the agent.
        if (inferSurprise && state.status === 'active') {
            applySurprise(state, 'player');
            state.opening.surpriseApplied = true;
        }
        return {
            ok: false,
            requiresAgent: true,
            actorId: actor.id,
            targetId: target?.id || '',
            skillId: skill?.id || '',
            itemId: item?.id || '',
            error: 'The opening action needs special resolution.',
        };
    }

    let action;
    if (skill) {
        action = { type: 'skill', unitId: actor.id, skillId: skill.id, targetId: target?.id };
    } else if (item) {
        action = { type: 'item', unitId: actor.id, itemId: item.id, targetId: target?.id || actor.id };
    } else {
        if (!target || target.side === 'player') {
            return { ok: false, error: 'No hostile target was found for the opening action.' };
        }
        action = { type: 'attack', unitId: actor.id, targetId: target.id };
    }

    state.opening = {
        ...request,
        text,
        surprise: inferSurprise,
        resolved: false,
        actorId: actor.id,
        targetId: target?.id || '',
        skillId: skill?.id || '',
        itemId: item?.id || '',
        log: '',
        error: '',
        resolvedAt: 0,
    };
    const result = applyAction(state, action, {
        rng: options.rng || createStateRng(state),
        actorSide: 'player',
        source: 'opening',
        ignoreTurn: true,
        ignoreRange: true,
        ignoreLineOfSight: true,
    });
    state.opening = {
        ...request,
        text,
        surprise: inferSurprise,
        resolved: !!result.ok,
        actorId: actor.id,
        targetId: target?.id || '',
        skillId: skill?.id || '',
        itemId: item?.id || '',
        log: result.log || '',
        error: result.ok ? '' : (result.error || ''),
        resolvedAt: result.ok ? Date.now() : 0,
    };
    if (!result.ok) {
        addLog(state, 'opening', `Opening action could not be resolved: ${result.error || 'unknown error'}.`, actor.id);
        return { ok: false, actorId: actor.id, targetId: target?.id || '', error: result.error };
    }
    if (inferSurprise && state.status === 'active') {
        applySurprise(state, 'player');
    }
    state.opening = {
        ...state.opening,
        surprise: inferSurprise,
        surpriseApplied: inferSurprise && state.surprise?.remaining > 0,
    };
    if (state.status !== 'active') {
        state.outcome = buildOutcomeSummary(state);
    }

    // A pre-combat action does not consume the first normal round's budget.
    actor.actionUsed = false;
    actor.bonusUsed = false;
    actor.doneForRound = false;
    actor.movementUsed = 0;
    addLog(
        state,
        'opening',
        `${actor.name} opens the fight: ${text}${target ? ` → ${target.name}` : ''}.`,
        actor.id,
    );
    return {
        ok: true,
        actorId: actor.id,
        targetId: target?.id || '',
        skillId: skill?.id || '',
        itemId: item?.id || '',
        ended: state.status !== 'active',
    };
}

function applyMove(state, unit, path, rng, source) {
    const cost = pathCost(state, path);
    const budget = getUnitMovementBudget(unit);
    if (cost > budget) {
        return rejectAction(state, { type: 'move', unitId: unit.id }, `Not enough movement (needs ${cost}, has ${budget}).`, source);
    }
    // Validate each step individually so the agent cannot tunnel through walls.
    let cursor = { x: unit.x, y: unit.y };
    for (const step of path) {
        if (!inBounds(state, step.x, step.y)) return rejectAction(state, { type: 'move', unitId: unit.id }, 'Path leaves the grid.', source);
        if (!isWalkableTerrain(state, step.x, step.y)) return rejectAction(state, { type: 'move', unitId: unit.id }, 'Path crosses impassable terrain.', source);
        if (chebyshev(cursor, step) !== 1) return rejectAction(state, { type: 'move', unitId: unit.id }, 'Path has a gap.', source);
        const occupant = state.units.find(other => other !== unit && !other.defeated && !other.fled
            && other.x === step.x && other.y === step.y);
        if (occupant) return rejectAction(state, { type: 'move', unitId: unit.id }, `${occupant.name} blocks the path.`, source);
        cursor = step;
    }
    const destination = path[path.length - 1];
    const from = { x: unit.x, y: unit.y };
    unit.x = destination.x;
    unit.y = destination.y;
    unit.movementUsed = Number(unit.movementUsed || 0) + cost;
    addLog(
        state,
        'move',
        `${unit.name} moves from (${from.x},${from.y}) to (${unit.x},${unit.y}) [${cost} movement, ${getUnitMovementBudget(unit)} left].`,
        unit.id,
    );
    void rng;
    return { ok: true, log: `Moved ${cost} cells.`, ended: false };
}

function rollDamagePool(expression, critical, rng, variables = null) {
    const source = String(expression || '1d6');
    const base = variables
        ? evaluateCombatFormula(source, variables, rng)
        : rollDice(source, rng);
    const diceTotal = variables
        ? Math.max(0, Number(base.diceTotal) || 0)
        : (base.rolls || []).reduce((sum, roll) => sum + roll, 0);
    let damage = base.total;
    if (critical) {
        if (diceTotal > 0) damage += diceTotal;
        else damage *= 2;
    }
    return damage;
}

export function scaledSourceExpression(source, state, unit, target, field = 'damage') {
    const base = String(source?.[field] || '').trim();
    if (!source?.scale) return base;
    const context = buildCombatVariableContext(state, {
        unit,
        target,
        statusId: source.scale.statusId,
    });
    const scaled = applyCombatScaleToEffect({
        type: field === 'heal' ? 'heal' : 'damage',
        [field]: base,
        scale: source.scale,
    }, context);
    return String(scaled?.[field] || base).trim();
}

function resolveSaveSkill(state, unit, target, options, variableContext, saveKey) {
    const rng = options.rng;
    const sourceSkill = options.sourceSkill;
    const resource = normalizeWillpowerResource(options.resource, 'hp');
    const label = options.label || sourceSkill?.name || 'ability';
    const dc = getSourceSaveDC(state, unit, sourceSkill);
    const saveBonus = getUnitSaveBonus(state, target, saveKey);
    const defendingRef = saveKey === 'ref' && (target.statuses || []).some(s => s.id === 'defending');
    const rollInfo = rollD20WithAdvantage(rng, defendingRef ? 'advantage' : 'normal');
    const total = rollInfo.roll + saveBonus;
    let saved = total >= dc;
    const saveEffect = String(sourceSkill?.saveEffect || (sourceSkill?.damage ? 'half' : 'negate')).toLowerCase();

    if (!saved && target.isBoss && isBossOutnumbered(state, target)
        && (saveEffect === 'negate' || !sourceSkill?.damage)) {
        if (tryUseLegendaryResistance(state, target, label)) {
            saved = true;
        }
    }

    const rollDetail = rollInfo.rolls.length > 1
        ? `2d20(${rollInfo.rolls.join(',')})→${rollInfo.roll}`
        : `d20(${rollInfo.roll})`;
    addLog(
        state,
        'save',
        `${target.name} ${saveKey.toUpperCase()} save vs ${unit.name}'s ${label}: ${rollDetail} + ${saveBonus} = ${total} vs DC ${dc} — ${saved ? (saveEffect === 'negate' ? 'saved (negated).' : 'saved (half damage).') : 'failed!'}`,
        target.id,
    );

    if (options.consumeAction !== false) unit.actionUsed = true;
    if (saved && saveEffect === 'negate') {
        if (!options.deferEndCheck) checkEncounterEnd(state);
        return { ok: true, log: 'Target saved.', hit: false, saved: true, ended: state.status !== 'active' };
    }

    let hpDamage = 0;
    let willpowerDamage = 0;
    const targetAliveBefore = !target.defeated;
    const outgoingBonus = getStatusDamageBonus(unit, state, target);
    const incomingReduction = getStatusDamageReduction(target, state, unit);
    const damageType = options.damageType || sourceSkill?.damageType || '';

    if (resource === 'hp' || resource === 'both') {
        const hpExpression = scaledSourceExpression({
            damage: options.damage || sourceSkill?.damage || unit.damage || '1d6',
            scale: sourceSkill?.scale,
        }, state, unit, target);
        hpDamage = rollDamagePool(hpExpression, false, rng, variableContext);
        hpDamage = Math.max(0, hpDamage + outgoingBonus - incomingReduction);
        if (saved) hpDamage = Math.floor(hpDamage / 2);
        applyDamageToUnit(state, target, hpDamage, `${unit.name}'s ${label}`, {
            rng,
            attackerId: unit.id,
            damageType,
        });
    }
    if ((resource === 'willpower' || resource === 'both') && !target.defeated && !target.downed) {
        const willpowerExpression = scaledSourceExpression({
            damage: options.willpowerDamage || options.damage || unit.willpowerDamage || '1d6',
            scale: sourceSkill?.scale,
        }, state, unit, target);
        willpowerDamage = rollDamagePool(willpowerExpression, false, rng, variableContext);
        willpowerDamage = Math.max(0, willpowerDamage + outgoingBonus - incomingReduction);
        if (saved) willpowerDamage = Math.floor(willpowerDamage / 2);
        applyWillpowerDamageToUnit(state, target, willpowerDamage, `${unit.name}'s ${label}`, {
            outcome: options.willpowerOutcome,
            casterId: unit.id,
            deferEndCheck: options.deferEndCheck === true,
        });
    }

    const sourceArea = sourceSkill?.area || options.area || null;
    const sourceRange = Number(options.range ?? sourceSkill?.range ?? unit.attackRange ?? 1);
    const attackType = sourceArea?.origin === 'self' ? 'area' : (sourceRange <= 1 ? 'melee' : 'ranged');
    if (sourceSkill && !saved) {
        applyAttackSkillRider(state, unit, target, sourceSkill, rng);
    }
    if (!target.defeated && !target.downed) {
        applyPassiveTriggers(state, 'hit', { unit, target, rng, attackType, actionType: 'skill' });
        applyPassiveTriggers(state, 'attacked', { unit: target, attacker: unit, rng, attackType, actionType: 'skill' });
    }
    if (targetAliveBefore && target.defeated) {
        applyPassiveTriggers(state, 'kill', { unit, target, rng, attackType, actionType: 'skill' });
    }
    if (!options.deferEndCheck) checkEncounterEnd(state);
    const parts = [];
    if (hpDamage) parts.push(`${hpDamage} HP`);
    if (willpowerDamage) parts.push(`${willpowerDamage} Willpower`);
    return {
        ok: true,
        log: saved
            ? `Saved (${parts.length ? `${parts.join(' and ')} half` : 'half'}).`
            : (parts.length ? `Failed save for ${parts.join(' and ')}.` : 'Failed save.'),
        hit: !saved || hpDamage > 0 || willpowerDamage > 0,
        saved,
        ended: state.status !== 'active',
    };
}

function resolveAttack(state, unit, target, options) {
    const rng = options.rng;
    const attackBonus = Number(options.attackBonus) || 0;
    const resource = normalizeWillpowerResource(options.resource, 'hp');
    const sourceSkill = options.sourceSkill || null;
    const variableContext = buildCombatVariableContext(state, {
        unit,
        target,
        statusId: sourceSkill?.scale?.statusId || sourceSkill?.condition?.statusId,
    });
    if (sourceSkill?.condition && !combatConditionMet(sourceSkill.condition, variableContext)) {
        addLog(state, 'rejected', `${sourceSkill.name}'s condition was not met.`, unit.id);
        return { ok: false, error: `${sourceSkill.name}'s condition was not met.`, hit: false, ended: state.status !== 'active' };
    }

    // Standard Fort/Ref/Will saving throw spells resolve vs Spell Save DC (while
    // explicit willpower-resource skills stay on the Willpower morale-pool track).
    const saveKey = normalizeSaveKey(sourceSkill?.save);
    if (saveKey && resource !== 'willpower') {
        return resolveSaveSkill(state, unit, target, options, variableContext, saveKey);
    }

    const advInfo = computeAttackAdvantageState(state, unit, target, options);
    const rollInfo = rollD20WithAdvantage(rng, advInfo.state);
    const roll = rollInfo.roll;
    const natural = roll;
    const total = roll + attackBonus;
    const ac = getEffectiveAc(state, target, unit);
    const label = options.label || 'attack';
    const crit = natural === 20;
    const miss = natural === 1 || (!crit && total < ac);
    const rollDisplay = rollInfo.rolls.length > 1
        ? `2d20(${rollInfo.rolls.join(',')})→${roll} [${advInfo.state === 'advantage' ? 'Adv' : 'Disadv'}]`
        : `d20(${roll})`;

    addLog(
        state,
        'attack',
        `${unit.name} uses ${label} on ${target.name}: ${rollDisplay} + ${attackBonus} = ${total} vs AC ${ac}${crit ? ' — CRITICAL!' : miss ? ' — miss.' : ' — hit.'}`,
        unit.id,
    );

    if (miss) {
        if (options.consumeAction !== false) unit.actionUsed = true;
        if (!options.deferEndCheck) checkEncounterEnd(state);
        return { ok: true, log: 'Missed.', hit: false, ended: state.status !== 'active' };
    }

    let hpDamage = 0;
    let willpowerDamage = 0;
    const targetAliveBefore = !target.defeated;
    const outgoingBonus = getStatusDamageBonus(unit, state, target);
    const incomingReduction = getStatusDamageReduction(target, state, unit);
    const damageType = options.damageType || sourceSkill?.damageType || unit.damageType || '';
    if (resource === 'hp' || resource === 'both') {
        const hpExpression = scaledSourceExpression({
            damage: options.damage || unit.damage || '1d6',
            scale: sourceSkill?.scale,
        }, state, unit, target);
        hpDamage = rollDamagePool(hpExpression, crit, rng, variableContext);
        hpDamage = Math.max(0, hpDamage + outgoingBonus - incomingReduction);
        hpDamage = applyDamageToUnit(state, target, hpDamage, `${unit.name}'s ${label}`, {
            rng,
            attackerId: unit.id,
            damageType,
            critical: crit,
        });
    }
    if ((resource === 'willpower' || resource === 'both') && !target.defeated && !target.downed) {
        const willpowerExpression = scaledSourceExpression({
            damage: options.willpowerDamage || options.damage || unit.willpowerDamage || '1d6',
            scale: sourceSkill?.scale,
        }, state, unit, target);
        willpowerDamage = rollDamagePool(willpowerExpression, crit, rng, variableContext);
        willpowerDamage = Math.max(0, willpowerDamage + outgoingBonus - incomingReduction);
        applyWillpowerDamageToUnit(state, target, willpowerDamage, `${unit.name}'s ${label}`, {
            outcome: options.willpowerOutcome,
            casterId: unit.id,
            deferEndCheck: options.deferEndCheck === true,
        });
    }
    if (options.consumeAction !== false) unit.actionUsed = true;

    const sourceArea = sourceSkill?.area || options.area || null;
    const sourceRange = Number(options.range ?? sourceSkill?.range ?? unit.attackRange ?? 1);
    const attackType = sourceArea?.origin === 'self' ? 'area' : (sourceRange <= 1 ? 'melee' : 'ranged');
    const actionType = sourceSkill ? 'skill' : 'basic';
    if (sourceSkill) {
        applyAttackSkillRider(state, unit, target, sourceSkill, rng);
    }
    if (!target.defeated && !target.downed) {
        applyPassiveTriggers(state, 'hit', {
            unit,
            target,
            rng,
            attackType,
            actionType,
        });
        applyPassiveTriggers(state, 'attacked', {
            unit: target,
            attacker: unit,
            rng,
            attackType,
            actionType,
        });
    }
    if (targetAliveBefore && target.defeated) {
        applyPassiveTriggers(state, 'kill', {
            unit,
            target,
            rng,
            attackType,
            actionType,
        });
    }
    if (!options.deferEndCheck) checkEncounterEnd(state);
    const parts = [];
    if (hpDamage) parts.push(`${hpDamage} HP`);
    if (willpowerDamage) parts.push(`${willpowerDamage} Willpower`);
    return { ok: true, log: parts.length ? `Hit for ${parts.join(' and ')}.` : 'Hit.', hit: true, ended: state.status !== 'active' };
}

/**
 * Interpret a list of agent or player actions sequentially.
 * @param {object} state
 * @param {object[]} actions
 * @param {{ unitIds?: string[], actorSide?: 'player'|'agent', source?: string, rng?: () => number }} [options]
 * @returns {{ applied: object[], rejected: {action: object, error: string}[], ended: boolean, actedUnitIds: string[] }}
 */
export function interpretActions(state, actions, options = {}) {
    const allowed = Array.isArray(options.unitIds) && options.unitIds.length
        ? new Set(options.unitIds)
        : null;
    const rng = options.rng || createStateRng(state);
    /** @type {object[]} */
    const applied = [];
    /** @type {{action: object, error: string}[]} */
    const rejected = [];
    const actedUnitIds = [];

    for (const action of actions || []) {
        if (state.status !== 'active') break;
        if (allowed && !allowed.has(action.unitId)) {
            rejected.push({ action, error: `Unit "${action.unitId}" is not in the units-to-move list.` });
            continue;
        }
        const result = applyAction(state, action, {
            rng,
            actorSide: options.actorSide,
            source: options.source || 'agent',
        });
        if (result.ok) {
            applied.push(action);
            if (!actedUnitIds.includes(action.unitId)) actedUnitIds.push(action.unitId);
        } else {
            rejected.push({ action, error: result.error || 'Rejected.' });
        }
    }
    return { applied, rejected, ended: state.status !== 'active', actedUnitIds };
}

/**
 * Compact, model-friendly list of legal targets/reachable cells for a unit.
 * @param {object} state
 * @param {object} unit
 * @returns {{ reachableCells: number[][], attackTargets: string[], skillTargets: Record<string,string[]>, itemTargets: Record<string,string[]>, aoeTargets: Record<string,Record<string,string[]>>, stabilizeTargets: string[] }}
 */
export function describeUnitOptions(state, unit) {
    const reachable = state.theater
        ? []
        : [...computeReachableCells(state, unit).keys()].map(key => key.split(',').map(Number));
    const attackRange = Number(unit.attackRange) || 1;
    const attackTargets = state.units
        .filter(target => target.id !== unit.id && !target.defeated && !target.fled && !target.downed && !target.observing && !target.surrendered && canTarget(unit, target, 'attack'))
        .filter(target => !state.theater || attackRange > 1 || (target.row || 'front') !== 'back' || !hasFrontlineScreen(state, target.side))
        .filter(target => state.theater || chebyshev(unit, target) <= attackRange)
        .filter(target => state.theater || attackRange <= 1 || hasLineOfSight(state, unit, target))
        .map(target => target.id);
    const stabilizeTargets = state.units
        .filter(target => target.id !== unit.id && target.downed && !target.defeated && !target.fled && !target.observing && !target.surrendered && !target.stabilized)
        .filter(target => isFriendly(unit.side, target.side))
        .filter(target => state.theater || chebyshev(unit, target) <= 1)
        .map(target => target.id);
    const skillTargets = {};
    const aoeTargets = {};
    for (const skill of unit.skills || []) {
        if (skill.passive === true) continue;
        if (!hasUses(skill, unit)) continue;
        const area = normalizeArea(skill.area);
        if (area) {
            const primaries = [];
            const byPrimary = {};
            if (state.theater || !state.grid) {
                if (area.origin === 'self') {
                    const result = getTheaterAreaTargets(state, unit, skill, unit, { allowEmpty: true });
                    if (result.ok && (result.targets || []).length) {
                        primaries.push(unit.id);
                        byPrimary[unit.id] = result.targets.map(target => target.id);
                    }
                } else {
                    for (const target of state.units) {
                        if (target.defeated || target.fled || target.downed || target.observing || target.surrendered) continue;
                        if (!isAreaTargetEligible(unit, target, skill, area)) continue;
                        const result = getTheaterAreaTargets(state, unit, skill, target, { allowEmpty: true });
                        if (!result.ok || !(result.targets || []).length) continue;
                        primaries.push(target.id);
                        byPrimary[target.id] = result.targets.map(entry => entry.id);
                    }
                }
            } else if (area.origin === 'self') {
                const result = getAreaTargets(state, unit, skill, { x: unit.x, y: unit.y }, { allowEmpty: true });
                if (result.ok && (result.targets || []).length) {
                    primaries.push(unit.id);
                    byPrimary[unit.id] = result.targets.map(target => target.id);
                }
            } else {
                for (const target of state.units) {
                    if (target.defeated || target.fled || target.observing || target.surrendered) continue;
                    if (!isAreaTargetEligible(unit, target, skill, area)) continue;
                    if (chebyshev(unit, target) > (Number(skill.range) || 0)) continue;
                    if (skill.kind === 'attack' && (Number(skill.range) || 0) > 1
                        && !hasLineOfSight(state, unit, target)) continue;
                    const result = getAreaTargets(state, unit, skill, { x: target.x, y: target.y }, { allowEmpty: true });
                    if (!result.ok || !(result.targets || []).length) continue;
                    primaries.push(target.id);
                    byPrimary[target.id] = result.targets.map(entry => entry.id);
                }
            }
            skillTargets[skill.id] = primaries;
            if (Object.keys(byPrimary).length) aoeTargets[skill.id] = byPrimary;
            continue;
        }
        const skillRange = Number(skill.range) || 1;
        const options = state.units
            .filter(target => !target.defeated && !target.fled && !target.observing && !target.surrendered)
            .filter(target => skill.kind === 'heal' || !target.downed)
            .filter(target => skill.kind === 'special' || canTarget(unit, target, skill.kind))
            .filter(target => !state.theater || skill.kind !== 'attack' || skillRange > 1 || skill.spell
                || (target.row || 'front') !== 'back' || !hasFrontlineScreen(state, target.side))
            .filter(target => state.theater || (unit.id === target.id ? 0 : chebyshev(unit, target)) <= skillRange)
            .filter(target => state.theater || skill.kind !== 'attack' || skillRange <= 1 || hasLineOfSight(state, unit, target))
            .map(target => target.id);
        skillTargets[skill.id] = options;
    }
    const itemTargets = {};
    for (const item of unit.items || []) {
        if (!hasUses(item, unit)) continue;
        const mode = String(item.target || 'ally').toLowerCase();
        const range = Math.max(0, Number(item.range) || 0);
        itemTargets[item.id] = state.units
            .filter(target => !target.defeated && !target.fled && !target.observing && !target.surrendered)
            .filter(target => item.kind === 'heal' || !target.downed)
            .filter(target => {
                if (mode === 'enemy') return target.id !== unit.id && isHostile(unit.side, target.side);
                if (mode === 'any') return true;
                return isFriendly(unit.side, target.side);
            })
            .filter(target => state.theater || (unit.id === target.id ? 0 : chebyshev(unit, target)) <= range)
            .map(target => target.id);
    }
    return { reachableCells: reachable, attackTargets, skillTargets, itemTargets, aoeTargets, stabilizeTargets };
}

/**
 * Build the JSON payload sent to the combat agent (and downloadable from the
 * board). Player units are included for target/stat context; `unitsToMove` is
 * the authoritative list the agent may act for.
 * @param {object} state
 * @param {string[]} unitIds
 * @param {object[]} [catalog]
 * @returns {object}
 */
export function buildAgentGameState(state, unitIds, catalog = state.actionCatalog, options = {}) {
    const ids = Array.isArray(unitIds) ? unitIds : [];
    const compact = options.compact === true;
    const units = state.units.map(unit => {
        if (compact && unit.side === 'player' && !ids.includes(unit.id)) {
            return {
                id: unit.id,
                name: unit.name,
                side: unit.side,
                originalSide: unit.originalSide || unit.side,
                classLabel: unit.classLabel,
                row: unit.row || 'front',
                x: unit.x,
                y: unit.y,
                hp: unit.hp,
                maxHp: unit.maxHp,
                willpower: unit.willpower,
                maxWillpower: unit.maxWillpower,
                willpowerBroken: !!unit.willpowerBroken,
                ac: getEffectiveAc(state, unit),
                saves: unit.saves,
                resistances: unit.resistances || [],
                vulnerabilities: unit.vulnerabilities || [],
                immunities: unit.immunities || [],
                downed: !!unit.downed,
                stabilized: !!unit.stabilized,
                statuses: (unit.statuses || []).map(status => ({
                    label: status.label,
                    rounds: status.rounds,
                    behavior: status.behavior,
                    stacks: status.stacks,
                    damage: status.damage || '',
                    damageResource: status.damageResource || 'hp',
                    damageType: status.damageType || '',
                })),
                inventory: (unit.inventory || []).slice(0, 20).map(entry => ({
                    name: entry.name,
                    equipped: !!entry.equipped,
                    section: entry.section || '',
                })),
                defeated: unit.defeated,
                fled: unit.fled,
                surrendered: !!unit.surrendered,
                observing: !!unit.observing,
                ...(unit.observing ? { observerNote: 'NON-COMBATANT OBSERVER (do NOT target)' } : {}),
            };
        }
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
            x: unit.x,
            y: unit.y,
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
            attackRange: unit.attackRange,
            damage: unit.damage,
            damageType: unit.damageType || '',
            attackResource: unit.attackResource || 'hp',
            willpowerDamage: unit.willpowerDamage || '',
            attackWillpowerOutcome: unit.attackWillpowerOutcome || 'defeat',
            speed: unit.speed,
            movementUsed: unit.movementUsed,
            movementLeft: getUnitMovementBudget(unit),
            actionUsed: unit.actionUsed,
            bonusUsed: unit.bonusUsed,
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
            spellSlots: Object.fromEntries(
                Object.entries(unit.spellSlots || {}).map(([key, pool]) => [key, {
                    current: Math.max(0, Number(pool?.current) || 0),
                    max: Math.max(0, Number(pool?.max) || 0),
                }]),
            ),
            stats: unit.stats,
            initiative: unit.initiative,
            skills: (unit.skills || []).filter(skill => !skill.passive && !skill.noncombat).map(skill => {
                const resourceState = describeResource(skill, unit);
                return {
                    id: skill.id,
                    name: skill.name,
                    kind: skill.kind,
                    intent: skill.intent || skill.kind,
                    utility: skill.utility === true,
                    resource: skill.resource || 'hp',
                    range: skill.range,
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
                    telegraphed: skill.telegraphed === true,
                    uses: resourceState.current,
                    maxUses: resourceState.max,
                    unlimited: resourceState.unlimited,
                    usesLabel: resourceState.label,
                    bonusAction: skill.bonusAction,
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
                const resourceState = describeResource(item, unit);
                return {
                    id: item.id,
                    name: item.name,
                    kind: item.kind,
                    resource: item.resource || 'hp',
                    target: item.target || 'ally',
                    area: item.area || null,
                    uses: resourceState.current,
                    maxUses: resourceState.max,
                    unlimited: resourceState.unlimited,
                    usesLabel: resourceState.label,
                    amount: item.amount,
                    description: item.description,
                    usable: hasUses(item, unit),
                    resolvable: item.kind === 'special',
                };
            }),
            ...(compact ? {} : {
                inventory: (unit.inventory || []).slice(0, 24).map(entry => ({
                    name: entry.name,
                    description: entry.description,
                    equipped: !!entry.equipped,
                    section: entry.section,
                    rarity: entry.rarity,
                    quantity: entry.quantity,
                })),
            }),
            notes: unit.notes,
        };
    });

    const unitsToMove = ids.map(id => {
        const unit = getUnitById(state, id);
        if (!unit) return null;
        const options = describeUnitOptions(state, unit);
        return {
            unitId: unit.id,
            name: unit.name,
            side: unit.side,
            row: unit.row || 'front',
            reachableCells: options.reachableCells,
            attackTargets: options.attackTargets,
            skillTargets: options.skillTargets,
            itemTargets: options.itemTargets,
            ...(options.stabilizeTargets.length ? { stabilizeTargets: options.stabilizeTargets } : {}),
            ...(Object.keys(options.aoeTargets).length ? { aoeTargets: options.aoeTargets } : {}),
            actionUsed: !!unit.actionUsed,
            bonusUsed: !!unit.bonusUsed,
            doneForRound: !!unit.doneForRound,
        };
    }).filter(Boolean);

    return {
        format: TC_STATE_FORMAT,
        version: TC_VERSION,
        encounter: {
            title: state.title,
            location: state.location,
            description: state.description,
            round: state.round,
            phase: state.phase,
            turnStyle: state.turnStyle,
            pacingPreset: normalizeCombatPacingPreset(state.rules?.pacingPreset),
            engagementRange: state.engagementRange || '',
            rosterSource: state.rosterSource || state.encounterSource || 'local',
            shape: getEncounterShapeMeta(state),
        },
        grid: {
            rows: state.grid.rows,
            cols: state.grid.cols,
            coordinates: 'x = column, y = row, both 0-indexed',
            legend: Object.fromEntries(TC_TERRAIN_KEYS.map(id => [terrainChar(id), TC_TERRAIN[id].label])),
            terrain: state.terrain.map(row => row.map(id => terrainChar(id)).join('')),
        },
        rules: {
            movement: Number(state.rules?.movement) || TC_DEFAULT_MOVEMENT,
            allowFlee: state.rules?.allowFlee !== false,
            pacingPreset: normalizeCombatPacingPreset(state.rules?.pacingPreset),
            victory: 'Defeat every enemy unit.',
            defeat: 'All player units are downed or defeated.',
            willpower: 'Willpower is a morale pool. Ordinary attacks target HP only. Skills/items with resource "willpower" or "both" damage it. Standard Fort/Ref/Will save spells roll d20 + save vs Spell Save DC instead of draining Willpower. At 0 Willpower the unit breaks according to willpowerOutcome. Willpower recovers after combat.',
            area: 'Skills/items may include an "area" object. Choose a primary targetId from skillTargets; the engine centers the burst there and affects every eligible unit listed in aoeTargets. Never assume only the primary target is hit. Hostile areas exclude allies unless friendlyFire is true. Self-origin auras are centered on the caster.',
            actions: describeActionCatalog(catalog),
            actionTypes: getEnabledActions(catalog).map(entry => entry.type),
        },
        units,
        unitsToMove,
        activationOrder: ids,
        recentLog: (state.log || []).slice(compact ? -8 : -12).map(entry => `R${entry.round} ${entry.type}: ${entry.text}`),
    };
}

/**
 * Pretty JSON for the board's "Export state" button.
 * @param {object} state
 * @param {string[]} [unitIds]
 * @returns {string}
 */
export function serializeAgentGameState(state, unitIds = []) {
    const ids = unitIds.length ? unitIds : getAgentControlledUnits(state).map(unit => unit.id);
    return JSON.stringify(buildAgentGameState(state, ids), null, 2);
}

// ── Encounter construction ───────────────────────────────────────────────────

/**
 * @param {{
 *   chatId?: string,
 *   title?: string,
 *   description?: string,
 *   location?: string,
 *   terrainTheme?: string,
 *   engagementRange?: string,
 *   rosterSource?: string,
 *   pacingPreset?: string,
 *   moraleEnabled?: boolean,
 *   downedEnabled?: boolean,
 *   grid?: {rows:number, cols:number},
 *   terrainRows?: string[]|null,
 *   units?: object[],
 *   turnStyle?: string,
 *   movement?: number,
 *   density?: number,
 *   seed?: number,
 *   actionCatalog?: object[],
 *   encounterSource?: string,
 *   allowFlee?: boolean,
 * }} options
 * @returns {object}
 */
export function createEncounterState(options = {}) {
    const turnStyle = options.turnStyle === 'initiative' ? 'initiative' : 'phase';
    const rows = clampIntOr(options.grid?.rows, 15, TC_MIN_DIMENSION, TC_MAX_DIMENSION);
    const cols = clampIntOr(options.grid?.cols, 15, TC_MIN_DIMENSION, TC_MAX_DIMENSION);
    const seed = normalizeSeed(options.seed);
    const rng = makeRng(seed);
    const themeId = TC_TERRAIN_THEME_CONFIG[options.terrainTheme] ? options.terrainTheme : 'dungeon';
    const densityInput = options.density == null ? TC_DEFAULT_TERRAIN_DENSITY : options.density;
    const density = clampInt(densityInput, 0, 100);
    const decoded = decodeTerrainRows(options.terrainRows, rows, cols);
    const generated = decoded
        ? { rows, cols, terrain: decoded.terrain, theme: themeId }
        : createProceduralTerrain({ rows, cols, theme: themeId, density, seed });

    const units = (Array.isArray(options.units) ? options.units : [])
        .map((seedUnit, index) => normalizeUnitSeed(seedUnit, {
            index,
            side: seedUnit?.side || 'enemy',
            defaultSpeed: options.movement,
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
    }

    const state = {
        version: TC_VERSION,
        format: TC_STATE_FORMAT,
        id: `tc-${Date.now().toString(36)}-${Math.floor(rng() * 1e6).toString(36)}`,
        chatId: String(options.chatId || ''),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: 'active',
        title: String(options.title || 'Tactical encounter').slice(0, 140),
        description: String(options.description || '').slice(0, 4000),
        location: String(options.location || '').slice(0, 200),
        terrainTheme: generated.theme,
        engagementRange: String(options.engagementRange || '').toLowerCase(),
        rosterSource: String(options.rosterSource || options.encounterSource || 'local'),
        turnStyle,
        grid: { rows: generated.rows, cols: generated.cols },
        terrain: generated.terrain,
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
            movement: clampIntOr(options.movement, TC_DEFAULT_MOVEMENT, 1, 24),
            allowFlee: options.allowFlee !== false,
            willpowerMaxPercent: clampIntOr(options.willpowerMaxPercent, 30, 10, 60),
            pacingPreset: normalizeCombatPacingPreset(options.pacingPreset),
            moraleEnabled: options.moraleEnabled !== false,
            downedEnabled: options.downedEnabled !== false,
            victory: 'Defeat every enemy unit.',
            defeat: 'All player units are downed or defeated.',
        },
        actionCatalog: Array.isArray(options.actionCatalog) && options.actionCatalog.length
            ? options.actionCatalog.map(entry => ({ ...entry }))
            : DEFAULT_TACTICAL_ACTION_CATALOG.map(entry => ({ ...entry })),
        encounterSource: String(options.encounterSource || 'local'),
        observerAutoControlAllies: Boolean(options?.observerAutoControlAllies),
        finalization: null,
    };

    placeUnits(state, state.units, rng);
    rollInitiative(state, rng);
    beginRound(state, rng, { initial: true });
    addLog(state, 'start', `${state.title} begins${state.location ? ` at ${state.location}` : ''}. ${state.units.length} combatants deployed.`, null);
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
            state.pendingAgentUnitIds = collectConsecutiveAgentUnits(state);
        }
    }
    return state;
}

/**
 * Return the ids the UI should send to the agent right now.
 * @param {object} state
 * @returns {string[]}
 */
export function getPendingAgentUnitIds(state) {
    if (!state || state.status !== 'active' || state.deployment?.active || state.preparing?.active) return [];
    if (Array.isArray(state.pendingAgentUnitIds) && state.pendingAgentUnitIds.length) {
        return state.pendingAgentUnitIds.filter(id => {
            const unit = getUnitById(state, id);
            return unit && !unit.defeated && !unit.fled && !unit.downed && !unit.observing && !unit.surrendered && !unit.doneForRound && !isStunned(unit) && !isSurprisedThisRound(state, unit);
        });
    }
    if (state.turnStyle === 'phase') {
        return state.phase === 'enemy'
            ? getAgentControlledUnits(state)
                .filter(unit => !isSurprisedThisRound(state, unit) && !unit.doneForRound && !isStunned(unit))
                .map(unit => unit.id)
            : [];
    }
    if (state.phase === 'enemy') {
        return collectConsecutiveAgentUnits(state);
    }
    return [];
}

/**
 * Hydrate a board saved before newer combat mechanics existed. Safe to call repeatedly.
 * @param {object} state
 * @returns {object}
 */
export function hydrateEncounterState(state) {
    if (!state || !Array.isArray(state.units)) return state;
    state.version = TC_VERSION;
    state.log = Array.isArray(state.log) ? state.log : [];
    state.telegraphs = Array.isArray(state.telegraphs) ? state.telegraphs : [];
    state.actionCatalog = Array.isArray(state.actionCatalog) && state.actionCatalog.length
        ? state.actionCatalog
        : DEFAULT_TACTICAL_ACTION_CATALOG.map(entry => ({ ...entry }));
    state.rules = state.rules && typeof state.rules === 'object' ? state.rules : {};
    state.rules.pacingPreset = normalizeCombatPacingPreset(state.rules.pacingPreset);
    if (state.rules.moraleEnabled == null) state.rules.moraleEnabled = true;
    if (state.rules.downedEnabled == null) state.rules.downedEnabled = true;
    state.engagementRange = String(state.engagementRange || '').toLowerCase();
    state.rosterSource = String(state.rosterSource || state.encounterSource || 'local');
    state.observerAutoControlAllies = Boolean(state.observerAutoControlAllies);
    state.round = clampIntOr(state.round, 1, 1, 999);
    state.phase = ['player', 'enemy', 'ended'].includes(state.phase) ? state.phase : 'player';
    state.initiativeOrder = Array.isArray(state.initiativeOrder) ? state.initiativeOrder : [];
    state.pendingAgentUnitIds = Array.isArray(state.pendingAgentUnitIds) ? state.pendingAgentUnitIds : [];
    state.turnIndex = clampIntOr(state.turnIndex, 0, 0, Math.max(0, state.initiativeOrder.length - 1));
    state.deployment = state.deployment && typeof state.deployment === 'object' ? state.deployment : null;
    state.preparing = state.preparing && typeof state.preparing === 'object' ? state.preparing : null;
    state.finalization = state.finalization && typeof state.finalization === 'object' ? state.finalization : null;
    for (const unit of state.units) {
        unit.stats = unit.stats && typeof unit.stats === 'object' ? unit.stats : {};
        if (unit.willpowerSave == null || String(unit.willpowerSave).trim() === '' || !Number.isFinite(Number(unit.willpowerSave))) {
            unit.willpowerSave = Number.isFinite(Number(unit.willSave ?? unit.stats.willSave))
                ? clampInt(unit.willSave ?? unit.stats.willSave, -10, 30)
                : 0;
        }
        if (unit.spellAttackBonus != null && String(unit.spellAttackBonus).trim() !== '' && Number.isFinite(Number(unit.spellAttackBonus))) {
            unit.spellAttackBonus = clampInt(unit.spellAttackBonus, -10, 30);
        } else {
            unit.spellAttackBonus = null;
        }
        if (unit.spellSaveDC != null && String(unit.spellSaveDC).trim() !== '' && Number.isFinite(Number(unit.spellSaveDC))) {
            unit.spellSaveDC = clampInt(unit.spellSaveDC, 1, 40);
        } else {
            unit.spellSaveDC = null;
        }
        if (unit.maxWillpower == null || String(unit.maxWillpower).trim() === '' || !Number.isFinite(Number(unit.maxWillpower))) {
            const explicitSource = unit.maxWill ?? unit.maxWillpower;
            const explicit = explicitSource == null || String(explicitSource).trim() === '' ? NaN : Number(explicitSource);
            unit.maxWillpower = Number.isFinite(explicit)
                ? clampInt(explicit, 0, 250)
                : deriveMaxWillpower(unit.maxHp, unit.stats.wisMod, unit.willpowerSave, state.rules?.willpowerMaxPercent);
        }
        if (unit.willpower == null || String(unit.willpower).trim() === '' || !Number.isFinite(Number(unit.willpower))) {
            const explicitSource = unit.will ?? unit.willpower;
            const explicit = explicitSource == null || String(explicitSource).trim() === '' ? NaN : Number(explicitSource);
            unit.willpower = Number.isFinite(explicit) ? clampInt(explicit, 0, unit.maxWillpower) : unit.maxWillpower;
        }
        unit.willpowerImmune = Number(unit.maxWillpower) === 0;
        unit.willpowerBroken = !!unit.willpowerBroken;
        const storedWillpowerOutcome = unit.willpowerOutcome ?? unit.willOutcome;
        unit.willpowerOutcome = storedWillpowerOutcome
            ? normalizeWillpowerOutcome(storedWillpowerOutcome, 'defeat')
            : '';
        if (!unit.willpowerOutcome && unit.willpowerBroken) unit.willpowerOutcome = 'defeat';
        unit.willpowerBreakSource = String(unit.willpowerBreakSource || '');
        unit.originalSide = unit.originalSide || unit.side;
        unit.sideChanged = !!unit.sideChanged;
        unit.defeatCause = unit.defeatCause || '';
        unit.incapacitated = !!unit.incapacitated;
        unit.surrendered = Boolean(unit.surrendered);
        unit.observing = Boolean(unit.observing);
        unit.switchedSides = Boolean(unit.switchedSides);
        unit.downed = !!unit.downed;
        unit.stabilized = !!unit.stabilized;
        unit.deathSaves = unit.deathSaves && typeof unit.deathSaves === 'object'
            ? {
                successes: clampInt(unit.deathSaves.successes, 0, 3),
                failures: clampInt(unit.deathSaves.failures, 0, 5),
            }
            : { successes: 0, failures: 0 };
        unit.dashBonus = Math.max(0, Number(unit.dashBonus) || 0);
        unit.saves = unit.saves && typeof unit.saves === 'object'
            ? {
                fort: clampInt(unit.saves.fort ?? unit.stats.conMod ?? 0, -10, 30),
                ref: clampInt(unit.saves.ref ?? unit.stats.dexMod ?? 0, -10, 30),
                will: clampInt(unit.saves.will ?? unit.willpowerSave ?? unit.stats.wisMod ?? 0, -10, 30),
            }
            : {
                fort: clampInt(unit.stats.conMod ?? 0, -10, 30),
                ref: clampInt(unit.stats.dexMod ?? 0, -10, 30),
                will: clampInt(unit.willpowerSave ?? unit.stats.wisMod ?? 0, -10, 30),
            };
        unit.resistances = Array.isArray(unit.resistances) ? unit.resistances.map(s => String(s).trim().toLowerCase()).filter(Boolean) : [];
        unit.vulnerabilities = Array.isArray(unit.vulnerabilities) ? unit.vulnerabilities.map(s => String(s).trim().toLowerCase()).filter(Boolean) : [];
        unit.immunities = Array.isArray(unit.immunities) ? unit.immunities.map(s => String(s).trim().toLowerCase()).filter(Boolean) : [];
        unit.weaponName = String(unit.weaponName || '');
        if (!Array.isArray(unit.attacks) || !unit.attacks.length) {
            unit.attacks = getUnitAttackSchedule(unit);
        }
        unit.apr = clampIntOr(unit.apr, unit.attacks.length, 1, 3);
        if (unit.row !== 'front' && unit.row !== 'back') {
            unit.row = (Number(unit.attackRange) || 1) >= 3 ? 'back' : 'front';
        }
        unit.tier = normalizeEnemyTier(unit.tier) || inferEnemyTierFromStats(unit);
        unit.isBoss = unit.isBoss === true || unit.tier === 'boss' || unit.tier === 'legendary';
        if (unit.isBoss && (!unit.bossMeta || typeof unit.bossMeta !== 'object')) {
            const charges = TC_ENEMY_TIERS[unit.tier]?.legendaryResistances ?? 2;
            unit.bossMeta = {
                legendaryResistances: charges,
                maxLegendaryResistances: charges,
                bloodiedTriggered: false,
                extraActionUsedRound: 0,
                activeTelegraph: null,
            };
        } else if (!unit.isBoss) {
            unit.bossMeta = null;
        }
        unit.moraleCheckedRound = Number(unit.moraleCheckedRound) || 0;
        unit.transform = unit.transform && typeof unit.transform === 'object' ? unit.transform : null;
        unit.attackResource = normalizeWillpowerResource(unit.attackResource, 'hp');
        unit.willpowerDamage = String(unit.willpowerDamage ?? unit.willDamage ?? '');
        unit.attackWillpowerOutcome = normalizeWillpowerOutcome(unit.attackWillpowerOutcome ?? unit.willOutcome, 'defeat');
        unit.statuses = (Array.isArray(unit.statuses) ? unit.statuses : []).map(status => normalizeStatus(status)).filter(Boolean);
        unit.passiveUsage = unit.passiveUsage && typeof unit.passiveUsage === 'object' && !Array.isArray(unit.passiveUsage)
            ? unit.passiveUsage
            : {};
        unit.skills = (Array.isArray(unit.skills) ? unit.skills : [])
            .filter(skill => skill && skill.noncombat !== true && skill.intent !== 'noncombat')
            .map((skill, index) => normalizeSkill(skill, index, unit.side))
            .filter(skill => skill && skill.noncombat !== true);
        unit.items = (Array.isArray(unit.items) ? unit.items : []).map((item, index) => normalizeItem(item, index)).filter(Boolean);
        ensureSpellSlots(unit);
    }
    return state;
}
