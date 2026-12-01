/**
 * combat-action-preview.js — read-only action predictions shared by the
 * Tactical and Traditional boards.
 *
 * Every number here comes from the same engine helpers that resolve an action:
 * `getEffectiveAttackBonus`, `getSourceAttackBonus`, `getEffectiveAc`,
 * `scaledSourceExpression`, and the status damage modifiers. The module never
 * rolls dice, mutates state, consumes uses, or writes a log; it only formats a
 * deterministic prediction for the UI.
 */

import {
    computeAttackAdvantageState,
    getDamageAffinityMultiplier,
    getEffectiveAc,
    getEffectiveAttackBonus,
    getSourceAttackBonus,
    getSourceSaveDC,
    getStatusDamageBonus,
    getStatusDamageReduction,
    getTheaterAreaTargets,
    getUnitAttackSchedule,
    getUnitSaveBonus,
    hasFrontlineScreen,
    normalizeSaveKey,
    scaledSourceExpression,
} from './tactical-combat-engine.js';
import { normalizeArea } from './tactical-combat-constants.js';
import { summarizeEffectTemplate } from './tactical-combat-effect-template.js';

const NATURAL_CRIT_CHANCE = 5;

/**
 * Resolve the raw (possibly scale-adjusted) expression for a source field.
 * Thin wrapper over the engine's own helper so previews never fork the math.
 *
 * @param {object|null} source
 * @param {object} state
 * @param {object} unit
 * @param {object|null} target
 * @param {'damage'|'heal'|'willpowerDamage'} [field]
 * @returns {string}
 */
export function resolvePreviewExpression(source, state, unit, target, field = 'damage') {
    return scaledSourceExpression(source || {}, state, unit, target, field);
}

/**
 * Average/min/max for a simple dice expression. Supports `XdY`, flat `+N`/`-N`,
 * bare numbers, and sums of those terms (`1d8+1d4+2`). Returns null when the
 * expression contains unresolved `@` scale tokens or any unparseable fragment,
 * rather than reporting a misleading number.
 *
 * @param {string|number} expression
 * @returns {{min:number, avg:number, max:number}|null}
 */
export function averageDiceExpression(expression) {
    const source = String(expression ?? '').trim().toLowerCase();
    if (!source || source.includes('@')) return null;
    const compact = source.replace(/\s+/g, '');
    const pattern = /([+-]?)(?:(\d*)d(\d+)|(\d+(?:\.\d+)?))/g;
    let min = 0;
    let avg = 0;
    let max = 0;
    let cursor = 0;
    let match;
    while ((match = pattern.exec(compact))) {
        if (match.index !== cursor) return null;
        cursor = pattern.lastIndex;
        const sign = match[1] === '-' ? -1 : 1;
        if (match[3] != null) {
            const count = Math.max(1, Math.min(20, Number.parseInt(match[2] || '1', 10) || 1));
            const sides = Math.max(2, Math.min(1000, Number.parseInt(match[3], 10) || 6));
            min += sign * count;
            max += sign * count * sides;
            avg += sign * count * (sides + 1) / 2;
        } else {
            const flat = Number(match[4]);
            if (!Number.isFinite(flat)) return null;
            min += sign * flat;
            avg += sign * flat;
            max += sign * flat;
        }
    }
    if (cursor !== compact.length || cursor === 0) return null;
    return { min, avg, max };
}

/**
 * Probability (integer percent) that a d20 attack roll hits. Natural 20 always
 * hits, natural 1 always misses, otherwise `d20 + bonus >= ac`.
 * Supports Advantage (`1 - (1 - p)^2`) and Disadvantage (`p^2`).
 *
 * @param {number} attackBonus
 * @param {number} ac
 * @param {'normal'|'advantage'|'disadvantage'} [advState]
 * @returns {number} 0–100
 */
export function estimateHitChance(attackBonus, ac, advState = 'normal') {
    const bonus = Number(attackBonus) || 0;
    const targetAc = Number(ac);
    if (!Number.isFinite(targetAc)) return 0;
    let hits = 0;
    for (let face = 1; face <= 20; face += 1) {
        if (face === 20) hits += 1;
        else if (face !== 1 && face + bonus >= targetAc) hits += 1;
    }
    const basePct = hits * 5;
    if (advState === 'advantage') {
        const p = basePct / 100;
        return Math.round((1 - (1 - p) * (1 - p)) * 100);
    }
    if (advState === 'disadvantage') {
        const p = basePct / 100;
        return Math.round((p * p) * 100);
    }
    return basePct;
}

function estimateCritChance(advState = 'normal') {
    if (advState === 'advantage') return 9.75;
    if (advState === 'disadvantage') return 0.25;
    return NATURAL_CRIT_CHANCE;
}

function estimateSaveFailChance(saveBonus, dc, advantage = false) {
    const bonus = Number(saveBonus) || 0;
    const targetDc = Number(dc) || 10;
    let fails = 0;
    for (let face = 1; face <= 20; face += 1) {
        if (face + bonus < targetDc) fails += 1;
    }
    const pFail = fails / 20;
    const adjusted = advantage ? pFail * pFail : pFail;
    return Math.round(adjusted * 100);
}

function numberText(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '?';
    return Number.isInteger(number) ? String(number) : String(Math.round(number * 100) / 100);
}

function signedMod(value) {
    const n = Number(value) || 0;
    return `${n >= 0 ? '+' : ''}${numberText(n)}`;
}

function expressionText(expression, stats, extra = 0, multiplier = 1) {
    const raw = String(expression || '').trim();
    if (!raw) return 'no fixed value';
    if (!stats) return raw;
    const rawMin = Math.max(0, stats.min + extra);
    const rawAvg = Math.max(0, stats.avg + extra);
    const rawMax = Math.max(0, stats.max + extra);
    const scale = Number.isFinite(multiplier) ? multiplier : 1;
    const min = scale === 0.5 ? Math.floor(rawMin * scale) : rawMin * scale;
    const avg = rawAvg * scale;
    const max = scale === 0.5 ? Math.floor(rawMax * scale) : rawMax * scale;
    const range = max > min ? `, ${numberText(min)}–${numberText(max)}` : '';
    return `${raw} (avg ${numberText(avg)}${range})`;
}

function affinityBadgeFor(affinity) {
    if (!affinity || affinity.multiplier === 1) return '';
    if (affinity.multiplier === 0) return 'IMMUNE 0×';
    if (affinity.multiplier === 0.5) return 'RESIST 0.5×';
    if (affinity.multiplier === 2) return 'VULNERABLE 2×';
    return '';
}

function resourceLabel(resource) {
    if (resource === 'willpower') return 'Willpower';
    if (resource === 'both') return 'HP+WP';
    return 'HP';
}

function damageKind(source, mode) {
    if (!source) return 'attack';
    const kind = String(source.kind || '').toLowerCase();
    if (kind === 'special') return 'special';
    // The engine treats every non-heal item as a buff; only heal items roll amount.
    if (mode === 'item') return kind === 'heal' ? 'heal' : (normalizeSaveKey(source.save) ? 'attack' : 'buff');
    return kind || 'attack';
}

function bonusLines(source, targetSuffix) {
    const lines = [];
    if (Number(source.acBonus)) lines.push(`${Number(source.acBonus) > 0 ? '+' : ''}${numberText(source.acBonus)} AC${targetSuffix}`);
    if (Number(source.attackBonus)) lines.push(`${Number(source.attackBonus) > 0 ? '+' : ''}${numberText(source.attackBonus)} attack bonus${targetSuffix}`);
    if (Number(source.damageBonus)) lines.push(`${Number(source.damageBonus) > 0 ? '+' : ''}${numberText(source.damageBonus)} damage${targetSuffix}`);
    if (Number(source.damageReduction)) lines.push(`-${numberText(source.damageReduction)} damage taken${targetSuffix}`);
    return lines;
}

function bonusSummary(source) {
    const parts = [];
    if (Number(source.acBonus)) parts.push(`${Number(source.acBonus) > 0 ? '+' : ''}${numberText(source.acBonus)} AC`);
    if (Number(source.attackBonus)) parts.push(`${Number(source.attackBonus) > 0 ? '+' : ''}${numberText(source.attackBonus)} ATK`);
    if (Number(source.damageBonus)) parts.push(`${Number(source.damageBonus) > 0 ? '+' : ''}${numberText(source.damageBonus)} dmg`);
    if (Number(source.damageReduction)) parts.push(`-${numberText(source.damageReduction)} taken`);
    return parts.join(' · ');
}

function isTraditionalMode(state) {
    return state?.mode === 'traditional' || state?.theater === true;
}

function appendTheaterAreaPreview(state, unit, source, target, lines, prediction) {
    if (!isTraditionalMode(state) || !source || !normalizeArea(source.area ?? source.aoe)) return '';
    const res = getTheaterAreaTargets(state, unit, source, target);
    if (!res.ok || !Array.isArray(res.targets) || !res.targets.length) return '';
    const names = res.targets.map(entry => entry.name);
    lines.push(`Theater AoE (${names.length} target${names.length === 1 ? '' : 's'}): ${names.join(', ')}`);
    prediction.areaTargetCount = names.length;
    prediction.areaTargetNames = names;
    return `${names.length} target${names.length === 1 ? '' : 's'}`;
}

function rangeLine(source, state = null) {
    if (!source) return '';
    const parts = [];
    if (!isTraditionalMode(state) && source.range != null && Number(source.range) > 0) {
        parts.push(`Range: ${numberText(source.range)} cells`);
    }
    if (source.area && typeof source.area === 'object') {
        const shape = String(source.area.shape || source.area.type || '').trim();
        const size = Number(source.area.radius || source.area.size || 0);
        if (shape) parts.push(`Area: ${shape}${size ? ` ${numberText(size)}` : ''}`);
    }
    return parts.join(' · ');
}

function checkFrontlineScreenBlock(state, unit, source, target, mode) {
    if (!isTraditionalMode(state) || !target || (target.row || 'front') !== 'back') return false;
    const isMelee = (mode === 'attack' || !source)
        ? (Number(unit?.attackRange) || 1) <= 1
        : ((Number(source.range) || 1) <= 1 && !source.spell && !normalizeArea(source.area ?? source.aoe));
    if (!isMelee) return false;
    const theaterState = state.theater ? state : { ...state, theater: true };
    return hasFrontlineScreen(theaterState, target);
}

/**
 * Build a printable preview for one action. Plain text only; callers escape.
 *
 * @param {object} state
 * @param {object} unit
 * @param {object|null} source - skill/item, or null for a basic attack.
 * @param {{target?: object|null, mode?: 'attack'|'skill'|'item'}} [options]
 * @returns {{title:string, description:string, kind:string, special:boolean, lines:string[], summary:string, prediction:object}}
 */
export function buildActionPreview(state, unit, source = null, options = {}) {
    const mode = options.mode || (source ? 'skill' : 'attack');
    const target = options.target || null;
    const kind = damageKind(source, mode);
    const title = String(source?.name || 'Basic attack');
    const description = String(source?.description || '');
    const special = kind === 'special';
    const targetSuffix = target ? ` to ${target.name}` : '';
    const targetArrow = target ? ` → ${target.name}` : '';
    const lines = [];
    const prediction = {};
    let summary = title;

    if (special) {
        if (description) lines.push(description);
        const recipe = summarizeEffectTemplate(source?.effectTemplate);
        if (recipe) lines.push(`Recipe: ${recipe}`);
        lines.push('Resolved by the combat agent when cast; no fixed numbers.');
        summary = `${title}${targetArrow}: ${recipe ? `${recipe} · ` : ''}resolved by the combat agent`;
        return { title, description, kind, special, lines, summary, prediction };
    }

    if (kind === 'heal') {
        const isItem = mode === 'item';
        const expression = isItem
            ? String(source?.amount || '2d4+2')
            : resolvePreviewExpression(
                { heal: source?.heal || '1d8+2', scale: source?.scale },
                state,
                unit,
                target,
                'heal',
            );
        const stats = averageDiceExpression(expression);
        if (stats) {
            prediction.averageHeal = stats.avg;
        }
        lines.push(`Heal ${resourceLabel(source?.resource)}: ${expressionText(expression, stats)}${targetSuffix}`);
        const aoeSummary = appendTheaterAreaPreview(state, unit, source, target, lines, prediction);
        const line = rangeLine(source, state);
        if (line) lines.push(line);
        summary = `${title}${targetArrow}: heal ${expression}${stats ? ` (avg ${numberText(stats.avg)})` : ''}`;
        if (source?.resource === 'both') summary += ' HP+WP';
        if (aoeSummary) summary += ` · ${aoeSummary}`;
        return { title, description, kind, special, lines, summary, prediction };
    }

    if (kind === 'buff') {
        const bonuses = bonusLines(source, targetSuffix);
        lines.push(...bonuses);
        lines.push(`Duration: ${numberText(source?.rounds || 2)} rounds`);
        const aoeSummary = appendTheaterAreaPreview(state, unit, source, target, lines, prediction);
        const line = rangeLine(source, state);
        if (line) lines.push(line);
        summary = `${title}${targetArrow}: ${bonusSummary(source) || 'no numeric bonuses'} for ${numberText(source?.rounds || 2)} rounds`;
        if (aoeSummary) summary += ` · ${aoeSummary}`;
        return { title, description, kind, special, lines, summary, prediction };
    }

    // Attack (basic, skill, save-based spell, or damaging area).
    const isItem = mode === 'item';
    const resource = String((source ? source.resource : unit?.attackResource) || 'hp');
    const saveKey = source ? normalizeSaveKey(source.save) : '';
    const isSaveAction = Boolean(saveKey && resource !== 'willpower');
    const damageType = String((source ? source.damageType : unit?.damageType) || '').trim();
    const affinity = (target && damageType) ? getDamageAffinityMultiplier(target, damageType) : { multiplier: 1, label: '' };
    const affinityBadge = affinityBadgeFor(affinity);
    const hasExplicitDamage = source ? Boolean(source.damage || source.willpowerDamage || (isItem && source.amount)) : true;

    const baseDamage = source?.damage || unit?.damage || '1d6';
    const damageExpression = isItem
        ? String(source?.amount || '1d6')
        : resolvePreviewExpression(
            { damage: baseDamage, scale: source?.scale },
            state,
            unit,
            target,
            'damage',
        );
    // Mirror resolveAttack exactly: options.willpowerDamage || options.damage ||
    // (basic only) unit.willpowerDamage || '1d6'.
    const willpowerBase = source
        ? (source.willpowerDamage || baseDamage)
        : (unit?.willpowerDamage || unit?.damage || '1d6');
    const willpowerExpression = isItem
        ? damageExpression
        : resolvePreviewExpression(
            { damage: willpowerBase, scale: source?.scale },
            state,
            unit,
            target,
            'damage',
        );
    const outgoing = getStatusDamageBonus(unit, state, target);
    const incoming = target ? getStatusDamageReduction(target, state, unit) : 0;
    const delta = outgoing - incoming;
    const showHp = (resource === 'hp' || resource === 'both') && (!isSaveAction || hasExplicitDamage);
    const showWillpower = (resource === 'willpower' || resource === 'both') && (!isSaveAction || hasExplicitDamage);

    if (isSaveAction) {
        const dc = getSourceSaveDC(unit, source);
        const saveEffect = String(source?.saveEffect || (hasExplicitDamage ? 'half' : 'negate')).toLowerCase();
        const saveEffectText = saveEffect === 'negate' ? 'Negated on save' : 'Half on save';
        prediction.save = saveKey;
        prediction.saveDC = dc;
        prediction.saveEffect = saveEffect;
        let saveSummaryPart = `${saveKey.toUpperCase()} DC ${numberText(dc)}`;
        if (target) {
            const saveBonus = getUnitSaveBonus(state, target, saveKey);
            const defendingRef = saveKey === 'ref' && (target.statuses || []).some(s => s.id === 'defending');
            const failChance = estimateSaveFailChance(saveBonus, dc, defendingRef);
            prediction.saveBonus = saveBonus;
            prediction.failChance = failChance;
            lines.push(`${saveKey.toUpperCase()} save vs DC ${numberText(dc)} · Target ${signedMod(saveBonus)} (${failChance}% fail${defendingRef ? ', Adv' : ''}) · ${saveEffectText}`);
            saveSummaryPart = `${saveKey.toUpperCase()} DC ${numberText(dc)} (${failChance}% fail)`;
        } else {
            lines.push(`${saveKey.toUpperCase()} save vs DC ${numberText(dc)} · ${saveEffectText}`);
        }
        if (showHp) {
            const stats = averageDiceExpression(damageExpression);
            if (stats) {
                prediction.averageDamage = Math.max(0, stats.avg + delta) * affinity.multiplier;
            }
            if (affinityBadge) {
                prediction.affinity = { type: damageType, multiplier: affinity.multiplier, label: affinity.label, badge: affinityBadge };
                lines.push(`Affinity (${damageType}): ${affinityBadge}`);
            }
            lines.push(`Damage (HP): ${expressionText(damageExpression, stats, delta, affinity.multiplier)}${affinityBadge ? ` [${affinityBadge}]` : ''}${targetSuffix}`);
        }
        if (showWillpower) {
            const stats = averageDiceExpression(willpowerExpression);
            if (stats && prediction.averageDamage == null) {
                prediction.averageDamage = Math.max(0, stats.avg + delta);
            }
            lines.push(`Damage (Willpower): ${expressionText(willpowerExpression, stats, delta)}${targetSuffix}`);
        }
        const aoeSummary = appendTheaterAreaPreview(state, unit, source, target, lines, prediction);
        const line = rangeLine(source, state);
        if (line) lines.push(line);

        const primaryExpression = showHp ? damageExpression : (showWillpower ? willpowerExpression : '');
        const primaryStats = primaryExpression ? averageDiceExpression(primaryExpression) : null;
        const primaryMult = showHp ? affinity.multiplier : 1;
        summary = `${title}${targetArrow}: ${saveSummaryPart}`;
        if (primaryExpression) {
            summary += ` · ${primaryExpression}${primaryStats ? ` (avg ${numberText(Math.max(0, primaryStats.avg + delta) * primaryMult)})` : ''}`;
        } else {
            summary += ` · ${saveEffectText}`;
        }
        if (affinityBadge) summary += ` · ${affinityBadge}`;
        if (aoeSummary) summary += ` · ${aoeSummary}`;
        return { title, description, kind, special, lines, summary, prediction };
    }

    const attackBonus = source
        ? getSourceAttackBonus(state, unit, source, target)
        : getEffectiveAttackBonus(state, unit, 0, target);
    const ac = target ? getEffectiveAc(state, target, unit) : null;
    const advOptions = source
        ? { range: source.range, isRanged: source.spell === true || Number(source.range) > 1 }
        : { range: unit?.attackRange ?? 1 };
    const advInfo = computeAttackAdvantageState(state, unit, target, advOptions);
    const advState = advInfo?.state || 'normal';
    const advTag = advState === 'advantage' ? 'ADV' : advState === 'disadvantage' ? 'DISADV' : '';
    const critChance = estimateCritChance(advState);
    const hitChance = target ? estimateHitChance(attackBonus, ac, advState) : null;

    prediction.advantageState = advState;
    if (hitChance != null) {
        prediction.hitChance = hitChance;
        prediction.ac = ac;
        lines.push(`Hit chance: ${hitChance}%${advTag ? ` [${advTag}]` : ''} (crit ${numberText(critChance)}%)`);
        lines.push(`Target AC: ${numberText(ac)}`);
    } else {
        lines.push(`Attack bonus: ${numberText(attackBonus)}${advTag ? ` [${advTag}]` : ''} (crit ${numberText(critChance)}%)`);
    }
    prediction.critChance = critChance;

    // Basic Attack APR breakdown when the unit makes multiple attacks.
    let aprSummary = '';
    if (mode === 'attack' && !source) {
        const schedule = getUnitAttackSchedule(unit);
        if (schedule.length > 1) {
            const baseRawBonus = Number(unit?.attackBonus) || 0;
            const strikeParts = [];
            const strikeMeta = [];
            for (const entry of schedule) {
                const extraMod = (Number(entry.bonus) || 0) - baseRawBonus;
                const strikeBonus = getEffectiveAttackBonus(state, unit, extraMod, target);
                const strikeHit = target ? estimateHitChance(strikeBonus, ac, advState) : null;
                const offhandNote = entry.offhand ? (strikeHit != null ? ', offhand' : ' offhand') : '';
                strikeParts.push(
                    strikeHit != null
                        ? `${signedMod(strikeBonus)} (${strikeHit}%${offhandNote})`
                        : `${signedMod(strikeBonus)}${offhandNote}`,
                );
                strikeMeta.push({
                    bonus: strikeBonus,
                    hitChance: strikeHit,
                    offhand: entry.offhand === true,
                });
            }
            lines.push(`${schedule.length} attacks: ${strikeParts.join(' / ')}`);
            prediction.apr = schedule.length;
            prediction.attacks = strikeMeta;
            aprSummary = `${schedule.length} attacks`;
        }
    }

    if (showHp) {
        const stats = averageDiceExpression(damageExpression);
        if (stats) {
            prediction.averageDamage = Math.max(0, stats.avg + delta) * affinity.multiplier;
        }
        if (affinityBadge) {
            prediction.affinity = { type: damageType, multiplier: affinity.multiplier, label: affinity.label, badge: affinityBadge };
            lines.push(`Affinity (${damageType}): ${affinityBadge}`);
        }
        lines.push(`Damage (HP): ${expressionText(damageExpression, stats, delta, affinity.multiplier)}${affinityBadge ? ` [${affinityBadge}]` : ''}${targetSuffix}`);
    }
    if (showWillpower) {
        const stats = averageDiceExpression(willpowerExpression);
        if (stats && prediction.averageDamage == null) {
            prediction.averageDamage = Math.max(0, stats.avg + delta);
        }
        lines.push(`Damage (Willpower): ${expressionText(willpowerExpression, stats, delta)}${targetSuffix}`);
    }
    if (!showHp && !showWillpower) {
        lines.push(`Damage: ${damageExpression}${targetSuffix}`);
    }

    const blockedByScreen = checkFrontlineScreenBlock(state, unit, source, target, mode);
    if (blockedByScreen) {
        lines.push('Blocked by Front Row screen');
        prediction.blockedByFrontRow = true;
    }

    const aoeSummary = appendTheaterAreaPreview(state, unit, source, target, lines, prediction);
    const line = rangeLine(source, state);
    if (line) lines.push(line);

    const primaryExpression = showHp ? damageExpression : willpowerExpression;
    const primaryStats = averageDiceExpression(primaryExpression);
    const primaryMult = showHp ? affinity.multiplier : 1;
    const hitFragment = hitChance != null ? `${hitChance}% hit${advTag ? ` (${advTag})` : ''} · ` : '';
    summary = `${title}${targetArrow}: ${hitFragment}${primaryExpression}${primaryStats ? ` (avg ${numberText(Math.max(0, primaryStats.avg + delta) * primaryMult)})` : ''}`;
    if (ac != null) summary += ` · AC ${numberText(ac)}`;
    if (aprSummary) summary += ` · ${aprSummary}`;
    if (affinityBadge) summary += ` · ${affinityBadge}`;
    if (aoeSummary) summary += ` · ${aoeSummary}`;
    if (blockedByScreen) summary += ' · Blocked by Front Row screen';

    return { title, description, kind, special, lines, summary, prediction };
}

