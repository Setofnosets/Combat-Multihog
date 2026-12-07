/**
 * class-system-engine.js — deterministic state transitions, mastery math,
 * ambition evaluation, living roster updates, permanent mastery retention
 * with bounded accuracy caps, and Skill Registry synchronization.
 */

import {
    CLASS_AMBITION_MAX_GENERAL_HOOKS,
    CLASS_AMBITION_MAX_HOOKS_PER_STEP,
    CLASS_MASTERY_TICK_AMOUNTS,
    CLASS_MASTERY_TIER_IDS,
    CLASS_MAX_CUMULATIVE_SAVE_BONUS,
    CLASS_MAX_CUMULATIVE_SKILL_BONUS,
    CLASS_SYSTEM_MAX_APPLIED_KEYS,
    CLASS_SYSTEM_MAX_COMPANIONS,
    CLASS_SYSTEM_MAX_RECENT_EVENTS,
    areClassNamesEquivalent,
    clampMastery,
    getMasteryTier,
    getMasteryTierIndex,
    sanitizeClassDisplayName,
} from './class-system-constants.js';
import { parseClassSystemAnnotations } from './class-system-annotations.js';
import {
    createEmptyCompanionClassState,
    normalizeCompanionClassState,
} from './class-system-store.js';
import {
    ensureSkillRegistry,
    findSkillClass,
    findSkillRegistryEntry,
    normalizeSkillKey,
    slugifySkill,
    upsertSkillRegistryEntry,
} from '../skill-registry/skill-registry.js';
import {
    applyRaceSystemAnnotation,
    computeCharacterRaceAndFormLoadout,
    evaluateLineageAmbitionStatus,
    registerRaceDraftInRegistry,
} from './class-system-races.js';

const RACE_ANNOTATION_TYPES = new Set([
    'race_set',
    'bloodline_awakened',
    'race_evolution',
    'forced_race_change',
    'race_reclaimed',
    'evolution_revealed',
    'evolution_ready',
    'evolution_lost',
    'evolution_updated',
    'transformation_discovered',
    'transformation_unlocked',
    'transformation_lost',
    'transformation_active',
    'transformation_ended',
    'lineage_ambition_set',
    'lineage_ambition_cleared',
    'lineage_ambition_progress',
    'lineage_hook',
    'lineage_hook_closed',
]);

const ENEMY_TIER_MASTERY = Object.freeze({
    minion: CLASS_MASTERY_TICK_AMOUNTS.combatMinion,
    soldier: CLASS_MASTERY_TICK_AMOUNTS.combatSoldier,
    elite: CLASS_MASTERY_TICK_AMOUNTS.combatElite,
    boss: CLASS_MASTERY_TICK_AMOUNTS.combatBoss,
    legendary: CLASS_MASTERY_TICK_AMOUNTS.combatLegendary,
});

const ENEMY_TIER_RANK = Object.freeze({
    minion: 0,
    soldier: 1,
    elite: 2,
    boss: 3,
    legendary: 4,
});

function cloneJson(value) {
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
}

function cleanStr(value, max = 240) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function pushEvent(state, event) {
    if (!Array.isArray(state.recentEvents)) state.recentEvents = [];
    state.recentEvents.push(event);
    if (state.recentEvents.length > CLASS_SYSTEM_MAX_RECENT_EVENTS) {
        state.recentEvents = state.recentEvents.slice(-CLASS_SYSTEM_MAX_RECENT_EVENTS);
    }
}

function findHistoryEntry(state, nameOrId) {
    if (!state?.history || typeof state.history !== 'object') return null;
    const raw = cleanStr(nameOrId, 80);
    if (!raw) return null;
    const cleanName = sanitizeClassDisplayName(raw, 80) || raw;
    const id = slugifySkill(cleanName, '');
    if (id && state.history[id]) return state.history[id];
    const rawId = slugifySkill(raw, '');
    if (rawId && state.history[rawId]) return state.history[rawId];
    for (const entry of Object.values(state.history)) {
        if (!entry) continue;
        if (id && entry.classId === id) return entry;
        if (areClassNamesEquivalent(entry.name || entry.classId, cleanName)) return entry;
    }
    return null;
}

function matchesActiveClass(state, nameOrId) {
    if (!state || typeof state !== 'object') return false;
    const raw = cleanStr(nameOrId, 80);
    if (!raw) return false;
    const cleanName = sanitizeClassDisplayName(raw, 80) || raw;
    const id = slugifySkill(cleanName, '');
    if (state.activeClassId && id && id === state.activeClassId) return true;
    if (state.activeClassName && areClassNamesEquivalent(cleanName, state.activeClassName)) return true;
    if (state.activeClassId && areClassNamesEquivalent(cleanName, state.activeClassId)) return true;
    return false;
}

function ensureHistoryEntry(state, classId, className, defaults = {}) {
    if (!state.history || typeof state.history !== 'object') state.history = {};
    const existing = findHistoryEntry(state, classId) || findHistoryEntry(state, className);
    if (existing) {
        const cleanName = sanitizeClassDisplayName(className, 80);
        if (cleanName && !existing.name) existing.name = cleanName;
        if (typeof existing.reclaimLocked !== 'boolean') existing.reclaimLocked = false;
        if (typeof existing.reclaimSealedBy !== 'string') existing.reclaimSealedBy = '';
        if (typeof existing.reclaimReason !== 'string') existing.reclaimReason = '';
        if (typeof existing.reclaimUnlocked !== 'boolean') existing.reclaimUnlocked = false;
        return existing;
    }
    const cleanName = sanitizeClassDisplayName(className || classId, 80) || cleanStr(className || classId, 80);
    const id = slugifySkill(classId || cleanName, '');
    if (!id) return null;
    state.history[id] = {
        classId: id,
        name: cleanName || id,
        mastery: 0,
        mastered: false,
        masteredAt: 0,
        capstoneUnlocked: false,
        suppressed: false,
        suppressedBy: '',
        reclaimLocked: false,
        reclaimSealedBy: '',
        reclaimReason: '',
        reclaimUnlocked: false,
        kind: defaults.kind || 'base',
        lastActiveAt: defaults.now || Date.now(),
    };
    return state.history[id];
}

function ensureRoster(state) {
    if (!state.roster || typeof state.roster !== 'object') {
        state.roster = { promotions: [], hybrids: [], discoverables: [] };
    }
    if (!Array.isArray(state.roster.promotions)) state.roster.promotions = [];
    if (!Array.isArray(state.roster.hybrids)) state.roster.hybrids = [];
    if (!Array.isArray(state.roster.discoverables)) state.roster.discoverables = [];
    return state.roster;
}

function findRosterEntry(state, nameOrId) {
    const roster = ensureRoster(state);
    const cleanName = sanitizeClassDisplayName(nameOrId, 80) || cleanStr(nameOrId, 80);
    const id = slugifySkill(cleanName, '');
    const key = normalizeSkillKey(cleanName);
    if (!id && !key) return null;
    for (const bucket of ['promotions', 'hybrids', 'discoverables']) {
        const list = roster[bucket];
        const found = list.find(item =>
            item && (
                (id && item.classId === id)
                || (key && normalizeSkillKey(item.name) === key)
                || areClassNamesEquivalent(item.name || item.classId, cleanName)
            ),
        );
        if (found) return { bucket, item: found };
    }
    return null;
}

function upsertRosterEntry(state, bucket, rawItem) {
    const roster = ensureRoster(state);
    const list = roster[bucket];
    if (!list) return null;
    const rawName = cleanStr(rawItem?.name, 80);
    const name = sanitizeClassDisplayName(rawName, 80) || rawName;
    const classId = slugifySkill(rawItem?.classId ? (sanitizeClassDisplayName(rawItem.classId, 80) || rawItem.classId) : name, '');
    if (!classId || !name) return null;

    // Never add the currently active class to the roster as a duplicate option.
    if (matchesActiveClass(state, name) || matchesActiveClass(state, classId)) {
        return null;
    }

    // Deduplicate across ALL buckets (promotions, hybrids, discoverables) using
    // canonical + safe fuzzy matching, updating the existing entry in place.
    const existingHit = findRosterEntry(state, name) || findRosterEntry(state, classId);
    const existing = existingHit?.item || null;
    const parents = Array.isArray(rawItem.parents)
        ? [...new Set(rawItem.parents.map(p => sanitizeClassDisplayName(p, 80) || cleanStr(p, 80)).filter(Boolean))]
        : [];
    if (existing) {
        const cleanExistingName = sanitizeClassDisplayName(existing.name, 80);
        if (cleanExistingName && cleanExistingName !== existing.name) {
            existing.name = cleanExistingName;
            const cleanSlug = slugifySkill(cleanExistingName, '');
            if (cleanSlug) {
                existing.classId = cleanSlug;
                existing.id = cleanSlug;
            }
        }
        if (rawItem.condition) existing.condition = cleanStr(rawItem.condition, 240);
        if (parents.length) existing.parents = parents;
        if (rawItem.status) {
            if (rawItem.status === 'ready') {
                existing.status = 'ready';
            } else if (rawItem.status === 'lost') {
                existing.status = 'lost';
            } else if (existing.status !== 'ready' || rawItem.forceStatus === true) {
                existing.status = rawItem.status;
            }
        }
        if (typeof rawItem.gmReady === 'boolean') {
            existing.gmReady = rawItem.gmReady || (existing.gmReady === true && rawItem.status !== 'lost');
        }
        if (rawItem.reason != null && (rawItem.reason !== '' || rawItem.status === 'available')) {
            existing.reason = cleanStr(rawItem.reason, 240);
        }
        if (rawItem.fromClassId) existing.fromClassId = slugifySkill(rawItem.fromClassId, '');
        return existing;
    }
    const entry = {
        id: classId,
        name,
        classId,
        condition: cleanStr(rawItem.condition, 240),
        parents,
        status: rawItem.status || 'available',
        gmReady: rawItem.gmReady === true,
        reason: cleanStr(rawItem.reason, 240),
        fromClassId: rawItem.fromClassId ? slugifySkill(rawItem.fromClassId, '') : '',
        addedAt: Number(rawItem.addedAt) || Date.now(),
    };
    list.push(entry);
    return entry;
}

/**
 * Unlock/reclaim a past class that was sealed by a forced class change so the
 * player can Re-equip it (recovering exact saved mastery) and break an active
 * Forced Arc if still present.
 *
 * @param {object} state
 * @param {string} classNameOrId
 * @param {string} [reason]
 * @param {{ level?: number, registry?: object, now?: number }} [options]
 * @returns {{ ok: boolean, unlocked: boolean, history: object|null, state: object }}
 */
export function unlockReclaimClass(state, classNameOrId, reason = '', options = {}) {
    if (!state || typeof state !== 'object') {
        return { ok: false, unlocked: false, history: null, state };
    }
    const hist = findHistoryEntry(state, classNameOrId);
    if (!hist || hist.reclaimLocked !== true) {
        return { ok: false, unlocked: false, history: hist || null, state };
    }

    const now = Number(options.now) || Date.now();
    hist.reclaimUnlocked = true;
    state.updatedAt = now;

    if (state.ambition && (
        state.ambition.targetClassId === hist.classId
        || areClassNamesEquivalent(state.ambition.targetName, hist.name)
    )) {
        for (const step of (state.ambition.steps || [])) {
            if (step.type === 'narrative' && !step.done) {
                step.done = true;
                step.completedNote = cleanStr(reason || 'Reclaimed in story', 200);
                if (Array.isArray(step.hooks)) {
                    for (const hook of step.hooks) {
                        if (hook && hook.status === 'active') {
                            hook.status = 'resolved';
                            hook.closedReason = 'Milestone completed';
                            hook.updatedAt = now;
                        }
                    }
                }
            }
        }
        state.ambition.blockedReason = '';
        state.ambition.updatedAt = now;
        evaluateAmbitionStatus(state, { level: options.level, registry: options.registry });
    }

    pushEvent(state, {
        type: 'class_reclaimed',
        classId: hist.classId,
        className: hist.name,
        reason: cleanStr(reason, 200),
        at: now,
    });

    return { ok: true, unlocked: true, history: hist, state };
}

function seedPromotionsFromRegistry(state, classId, className, registry) {
    if (!registry || !classId) return [];
    const card = findSkillClass(registry, classId) || findSkillClass(registry, className);
    if (!card || !Array.isArray(card.promotionSeeds) || !card.promotionSeeds.length) return [];
    const seeded = [];
    for (const seed of card.promotionSeeds) {
        if (!seed?.name) continue;
        const seedId = slugifySkill(seed.name, '');
        if (!seedId || seedId === classId || areClassNamesEquivalent(seed.name, className)) continue;
        if (state.history?.[seedId]?.mastered) continue;
        const entry = upsertRosterEntry(state, 'promotions', {
            name: seed.name,
            classId: seedId,
            condition: seed.condition || `Master ${card.name} and prove yourself worthy.`,
            parents: [card.name],
            fromClassId: classId,
            status: 'available',
        });
        if (entry) seeded.push(entry);
    }
    return seeded;
}

function resolveDeltaValue(delta) {
    if (typeof delta === 'string') {
        const lower = delta.trim().toLowerCase();
        if (lower === 'minor') return CLASS_MASTERY_TICK_AMOUNTS.minor;
        if (lower === 'moderate') return CLASS_MASTERY_TICK_AMOUNTS.moderate;
        if (lower === 'major') return CLASS_MASTERY_TICK_AMOUNTS.major;
    }
    const num = Number(delta);
    return Number.isFinite(num) ? Math.round(num) : 0;
}

/**
 * Apply a mastery delta to the active class, honoring the optional 99/100
 * Capstone Gate, updating tier/history, reporting newly unlocked tier skills
 * & bonuses, and re-evaluating mechanical Ambition requirements.
 *
 * @param {object} state
 * @param {number|string} delta
 * @param {string} [reason]
 * @param {{ requireCapstone?: boolean, capstoneCompleted?: boolean, completeCapstone?: boolean, registry?: object, level?: number, now?: number }} [options]
 * @returns {object}
 */
export function applyMasteryDelta(state, delta, reason = '', options = {}) {
    if (!state || typeof state !== 'object' || !state.activeClassId) {
        return {
            ok: false,
            changed: false,
            previousMastery: 0,
            mastery: 0,
            previousTier: 'novice',
            tier: 'novice',
            newlyMastered: false,
            capstonePending: false,
            newlyUnlockedTiers: [],
            newlyUnlockedSkills: [],
            newlyUnlockedBonuses: [],
            state,
        };
    }

    const now = Number(options.now) || Date.now();
    const deltaNum = resolveDeltaValue(delta);
    const previousMastery = Number(state.mastery) || 0;
    const previousTier = getMasteryTier(previousMastery).id;
    const previousTierIdx = getMasteryTierIndex(previousMastery);

    const hist = ensureHistoryEntry(state, state.activeClassId, state.activeClassName, { now });
    const capstoneCompleted = options.capstoneCompleted === true
        || options.completeCapstone === true
        || hist?.capstoneUnlocked === true
        || hist?.mastered === true;

    const clamped = clampMastery(previousMastery + deltaNum, {
        requireCapstone: options.requireCapstone === true,
        capstoneCompleted,
    });

    const newlyMastered = clamped.mastered && !hist.mastered;
    state.mastery = clamped.mastery;
    state.tier = clamped.tier.id;
    state.capstonePending = clamped.capstonePending;
    state.updatedAt = now;

    if (hist) {
        hist.mastery = hist.mastered ? 100 : clamped.mastery;
        hist.lastActiveAt = now;
        if (clamped.mastered) {
            hist.mastered = true;
            hist.capstoneUnlocked = true;
            hist.masteredAt = hist.masteredAt || now;
            state.capstonePending = false;
        }
    }

    const newTierIdx = getMasteryTierIndex(state.mastery);
    const newlyUnlockedTiers = [];
    const newlyUnlockedSkills = [];
    const newlyUnlockedBonuses = [];
    const classCard = options.registry ? findSkillClass(options.registry, state.activeClassId || state.activeClassName) : null;

    if (newTierIdx > previousTierIdx) {
        for (let idx = previousTierIdx + 1; idx <= newTierIdx; idx += 1) {
            const tierId = CLASS_MASTERY_TIER_IDS[idx];
            newlyUnlockedTiers.push(tierId);
            const unlock = classCard?.unlocks?.[tierId];
            if (unlock?.skill) newlyUnlockedSkills.push(cloneJson(unlock.skill));
            if (unlock?.bonus) newlyUnlockedBonuses.push(cloneJson(unlock.bonus));
        }
    }

    const changed = state.mastery !== previousMastery || newlyMastered || (clamped.capstonePending && previousMastery !== 99);
    if (changed || deltaNum !== 0) {
        pushEvent(state, {
            type: newlyMastered ? 'mastery_achieved' : 'mastery_tick',
            classId: state.activeClassId,
            className: state.activeClassName,
            delta: state.mastery - previousMastery,
            mastery: state.mastery,
            tier: state.tier,
            capstonePending: state.capstonePending,
            reason: cleanStr(reason, 200),
            at: now,
        });
    }

    evaluateAmbitionStatus(state, { level: options.level, registry: options.registry });

    return {
        ok: true,
        changed,
        previousMastery,
        mastery: state.mastery,
        previousTier,
        tier: state.tier,
        newlyMastered,
        capstonePending: state.capstonePending,
        newlyUnlockedTiers,
        newlyUnlockedSkills,
        newlyUnlockedBonuses,
        state,
    };
}

/**
 * Complete the active class's Capstone Trial, unlocking Mastery (`100/100`)
 * even when the Capstone Gate (`requireCapstone`) is active.
 * @param {object} state
 * @param {string} [reason]
 * @param {object} [options]
 */
export function completeCapstoneTrial(state, reason = 'Capstone trial completed', options = {}) {
    if (!state || !state.activeClassId) {
        return applyMasteryDelta(state, 0, reason, options);
    }
    const needed = Math.max(0, 100 - (Number(state.mastery) || 0));
    return applyMasteryDelta(state, needed, reason, {
        ...options,
        capstoneCompleted: true,
        completeCapstone: true,
    });
}

function resolveHighestEnemyTier(outcomeSummary = {}) {
    const direct = String(outcomeSummary.highestEnemyTier || outcomeSummary.enemyTier || '').trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ENEMY_TIER_MASTERY, direct)) return direct;

    let best = '';
    const consider = (rawTier, isBoss = false) => {
        const token = String(rawTier || '').trim().toLowerCase();
        const resolved = Object.prototype.hasOwnProperty.call(ENEMY_TIER_MASTERY, token)
            ? token
            : (isBoss ? 'boss' : '');
        if (!resolved) return;
        if (!best || ENEMY_TIER_RANK[resolved] > ENEMY_TIER_RANK[best]) best = resolved;
    };

    if (Array.isArray(outcomeSummary.enemyTiers)) {
        for (const tier of outcomeSummary.enemyTiers) consider(tier);
    }
    if (Array.isArray(outcomeSummary.enemies)) {
        for (const enemy of outcomeSummary.enemies) {
            consider(enemy?.tier || enemy?.bossMeta?.tier, enemy?.isBoss === true);
        }
    }
    return best || 'soldier';
}

/**
 * Award deterministic combat mastery based on encounter outcome, highest enemy
 * tier, and capped class-skill uses (`+3` per use, capped at `+9` per fight).
 *
 * @param {object} state
 * @param {{ outcome?: string, highestEnemyTier?: string, enemyTier?: string, enemyTiers?: string[], enemies?: object[], classSkillUses?: number, title?: string }} [outcomeSummary]
 * @param {object} [options]
 * @returns {object}
 */
export function applyCombatMasteryTick(state, outcomeSummary = {}, options = {}) {
    const outcome = String(outcomeSummary?.outcome || 'victory').trim().toLowerCase();
    if (outcome === 'cancelled' || outcome === 'aborted') {
        return {
            ...applyMasteryDelta(state, 0, 'Combat cancelled', options),
            combatTick: 0,
            skillUseTick: 0,
            totalDelta: 0,
        };
    }

    const tier = resolveHighestEnemyTier(outcomeSummary);
    const baseTick = ENEMY_TIER_MASTERY[tier] ?? CLASS_MASTERY_TICK_AMOUNTS.combatSoldier;
    const isFullVictory = outcome === 'victory' || outcome === 'won' || outcome === 'win';
    const combatTick = isFullVictory ? baseTick : Math.max(2, Math.floor(baseTick * 0.5));

    const uses = Math.max(0, Math.round(Number(outcomeSummary?.classSkillUses) || 0));
    const skillUseTick = Math.min(
        CLASS_MASTERY_TICK_AMOUNTS.skillUseEncounterCap,
        uses * CLASS_MASTERY_TICK_AMOUNTS.skillUse,
    );

    const totalDelta = combatTick + skillUseTick;
    const reasonParts = [
        `Combat ${outcome} (${tier}) +${combatTick}`,
        ...(skillUseTick > 0 ? [`class skills +${skillUseTick}`] : []),
    ];
    const result = applyMasteryDelta(state, totalDelta, reasonParts.join(', '), options);
    return {
        ...result,
        enemyTier: tier,
        combatTick,
        skillUseTick,
        totalDelta,
    };
}

/**
 * Award deterministic level-up mastery (`+15`) and re-evaluate Ambition level steps.
 * @param {object} state
 * @param {number} newLevel
 * @param {object} [options]
 */
export function applyLevelUpMasteryTick(state, newLevel, options = {}) {
    const levelNum = Math.max(1, Math.round(Number(newLevel) || 1));
    const result = applyMasteryDelta(
        state,
        CLASS_MASTERY_TICK_AMOUNTS.levelUp,
        `Reached Level ${levelNum}`,
        { ...options, level: levelNum },
    );
    evaluateLineageAmbitionStatus(state, { level: levelNum, registry: options.registry });
    return result;
}

function buildDefaultAmbitionSteps(state, targetName, targetClassId, kind, rosterEntry, registry) {
    const steps = [];
    const activeName = state?.activeClassName || '';
    const activeId = state?.activeClassId || '';

    if (kind === 'reclaim') {
        const hist = findHistoryEntry(state, targetClassId) || findHistoryEntry(state, targetName);
        const sealReason = cleanStr(hist?.reclaimReason || state?.forcedArc?.cause || '', 180);
        const sealedBy = hist?.reclaimSealedBy || state?.forcedArc?.className || '';
        steps.push({
            id: 'break-forced-seal',
            label: sealReason
                ? cleanStr(`Break or overcome the forced bind (${sealReason})`, 200)
                : cleanStr(`Break the forced bind${sealedBy ? ` of ${sealedBy}` : ''} sealing ${targetName}`, 200),
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
            hooks: [],
        });
        steps.push({
            id: 'reaffirm-discipline',
            label: cleanStr(`Reclaim your ${targetName} discipline through retraining, cleansing, or a proving deed`, 200),
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
            hooks: [],
        });
        return steps;
    }

    if (kind === 'promotion' && activeId) {
        steps.push({
            id: `master-${activeId}`,
            label: `Master ${activeName} (100/100)`,
            type: 'mechanical',
            done: false,
            rule: { kind: 'mastery', classId: activeId, min: 100 },
            completedNote: '',
            hooks: [],
        });
    } else if (kind === 'hybrid' && rosterEntry?.parents?.length >= 2) {
        const parentA = rosterEntry.parents[0];
        const parentAId = slugifySkill(parentA, '');
        if (parentAId) {
            steps.push({
                id: `practice-${parentAId}`,
                label: `Reach Adept mastery (50/100) in ${parentA}`,
                type: 'mechanical',
                done: false,
                rule: { kind: 'mastery', classId: parentAId, min: 50 },
                completedNote: '',
                hooks: [],
            });
        }
    }

    const card = registry ? findSkillClass(registry, targetClassId || targetName) : null;
    const condition = rosterEntry?.condition
        || (activeId && registry ? findSkillClass(registry, activeId)?.promotionSeeds?.find(s => slugifySkill(s.name, '') === targetClassId)?.condition : '')
        || '';

    if (condition) {
        steps.push({
            id: 'fulfill-condition',
            label: cleanStr(condition, 200),
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
            hooks: [],
        });
    } else {
        steps.push({
            id: 'earn-path',
            label: `Earn the right to become ${targetName} through training, patronage, or a defining deed`,
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
            hooks: [],
        });
    }

    if (steps.length < 2) {
        const trial = card?.unlocks?.mastered?.capstoneTrial;
        steps.push({
            id: 'prove-readiness',
            label: trial ? cleanStr(trial, 200) : `Complete a formative trial worthy of ${targetName}`,
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
            hooks: [],
        });
    }

    return steps;
}

/**
 * Pin a target class as the player's active Ambition with 2–4 concrete steps.
 * @param {object} state
 * @param {string} targetName
 * @param {{ kind?: string, steps?: object[], registry?: object, level?: number, now?: number }} [options]
 * @returns {{ ok: boolean, ambition: object|null, state: object }}
 */
export function setClassAmbition(state, targetName, options = {}) {
    if (!state || typeof state !== 'object') return { ok: false, ambition: null, state };
    const cleanTarget = sanitizeClassDisplayName(targetName, 80) || cleanStr(targetName, 80);
    if (!cleanTarget) return { ok: false, ambition: null, state };

    const now = Number(options.now) || Date.now();
    const sealedHist = findHistoryEntry(state, cleanTarget);
    const targetClassId = sealedHist?.classId || slugifySkill(cleanTarget, 'class');
    const resolvedTargetName = sealedHist?.name || cleanTarget;
    const rosterHit = findRosterEntry(state, targetClassId) || findRosterEntry(state, resolvedTargetName);
    const inferredKind = options.kind
        || (sealedHist?.reclaimLocked === true ? 'reclaim'
            : rosterHit?.bucket === 'promotions' ? 'promotion'
                : rosterHit?.bucket === 'hybrids' ? 'hybrid'
                    : rosterHit?.bucket === 'discoverables' ? 'discoverable'
                        : 'custom');

    let steps;
    if (Array.isArray(options.steps) && options.steps.length) {
        steps = options.steps.slice(0, 6).map((step, idx) => ({
            id: cleanStr(step.id || `step-${idx + 1}`, 60),
            label: cleanStr(step.label, 240),
            type: step.type === 'mechanical' ? 'mechanical' : 'narrative',
            done: step.done === true,
            rule: step.type === 'mechanical' && step.rule && typeof step.rule === 'object' ? cloneJson(step.rule) : null,
            completedNote: cleanStr(step.completedNote, 200),
            hooks: Array.isArray(step.hooks) ? cloneJson(step.hooks) : [],
        })).filter(step => step.label);
    } else {
        steps = buildDefaultAmbitionSteps(state, resolvedTargetName, targetClassId, inferredKind, rosterHit?.item || null, options.registry);
    }

    state.ambition = {
        targetName: resolvedTargetName,
        targetClassId,
        kind: inferredKind,
        steps,
        hooks: [],
        status: 'active',
        blockedReason: '',
        setAt: now,
        updatedAt: now,
    };
    state.updatedAt = now;

    evaluateAmbitionStatus(state, { level: options.level, registry: options.registry });
    pushEvent(state, {
        type: 'ambition_set',
        targetName: cleanTarget,
        targetClassId,
        status: state.ambition.status,
        at: now,
    });
    return { ok: true, ambition: state.ambition, state };
}

/**
 * Clear the currently pinned Ambition.
 * @param {object} state
 * @returns {{ ok: boolean, cleared: boolean, state: object }}
 */
export function clearClassAmbition(state) {
    if (!state || typeof state !== 'object') return { ok: false, cleared: false, state };
    const had = !!state.ambition;
    const prevName = state.ambition?.targetName || '';
    state.ambition = null;
    state.updatedAt = Date.now();
    if (had) {
        pushEvent(state, { type: 'ambition_cleared', targetName: prevName, at: state.updatedAt });
    }
    return { ok: true, cleared: had, state };
}

const AMBITION_CONTENT_STOP_WORDS = new Set([
    'the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'your', 'their',
    'have', 'has', 'had', 'was', 'were', 'are', 'been', 'will', 'would', 'could',
    'should', 'about', 'through', 'over', 'under', 'class', 'step', 'milestone',
    'ambition', 'progress', 'complete', 'completed', 'finish', 'finished', 'done',
    'reach', 'earn', 'become', 'path', 'trial',
]);

export function contentWords(text) {
    const words = String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(word => word.length >= 3 && !AMBITION_CONTENT_STOP_WORDS.has(word));
    return new Set(words);
}

export function contentOverlapStats(a, b) {
    const setA = contentWords(a);
    const setB = contentWords(b);
    if (!setA.size || !setB.size) {
        return { hits: 0, ratio: 0 };
    }
    let hits = 0;
    for (const word of setA) {
        if (setB.has(word)) hits += 1;
    }
    return {
        hits,
        ratio: hits / Math.max(1, Math.min(setA.size, setB.size)),
    };
}

function normalizeSummaryForMatch(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function matchesAmbitionClass(ambition, className) {
    const cleanName = sanitizeClassDisplayName(cleanStr(className, 80), 80) || cleanStr(className, 80);
    if (!cleanName) return true;
    if (!ambition) return false;
    const targetId = ambition.targetClassId || '';
    const targetName = ambition.targetName || '';
    const candId = slugifySkill(cleanName, '');
    const candKey = normalizeSkillKey(cleanName);
    if (candId && targetId && candId === targetId) return true;
    if (candKey && targetName && normalizeSkillKey(targetName) === candKey) return true;
    if (targetName && areClassNamesEquivalent(targetName, cleanName)) return true;
    if (targetId && areClassNamesEquivalent(targetId, cleanName)) return true;
    return false;
}

function findAmbitionStepById(steps, stepId) {
    const cleanStepId = cleanStr(stepId, 60);
    if (!cleanStepId || !Array.isArray(steps)) return null;
    const lower = cleanStepId.toLowerCase();
    const slug = slugifySkill(cleanStepId, '');
    return steps.find(step => step && (
        String(step.id || '').toLowerCase() === lower
        || (slug && slugifySkill(step.id, '') === slug)
    )) || null;
}

/**
 * Record or deduplicate an Ambition lead/hook on the best-matching unmet
 * narrative step (or general `state.ambition.hooks` when ambiguous).
 *
 * @param {object} state
 * @param {string} summary
 * @param {{ className?: string, stepId?: string, now?: number }} [options]
 * @returns {{ ok: boolean, deduplicated?: boolean, mismatchedClass?: boolean, alreadyDone?: boolean, mechanicalStep?: boolean, hook: object|null, step: object|null }}
 */
export function recordAmbitionHook(state, summary, options = {}) {
    const cleanedSummary = cleanStr(summary, 240);
    if (!state?.ambition || !cleanedSummary) {
        return { ok: false, hook: null, step: null };
    }
    if (cleanStr(options.className, 80) && !matchesAmbitionClass(state.ambition, options.className)) {
        return { ok: false, mismatchedClass: true, hook: null, step: null };
    }

    const now = Number(options.now) || Date.now();
    if (!Array.isArray(state.ambition.steps)) state.ambition.steps = [];
    if (!Array.isArray(state.ambition.hooks)) state.ambition.hooks = [];
    const steps = state.ambition.steps;
    const cleanStepId = cleanStr(options.stepId, 60);

    let targetStep = null;
    if (cleanStepId) {
        const found = findAmbitionStepById(steps, cleanStepId);
        if (found) {
            if (found.done === true) {
                return { ok: false, alreadyDone: true, hook: null, step: found };
            }
            if (found.type === 'mechanical') {
                return { ok: false, mechanicalStep: true, hook: null, step: found };
            }
            targetStep = found;
        }
    } else {
        const unmetNarrative = steps.filter(step => step && !step.done && step.type !== 'mechanical');
        let bestStep = null;
        let bestHits = 0;
        let bestRatio = 0;
        for (const step of unmetNarrative) {
            const stats = contentOverlapStats(cleanedSummary, step.label);
            if (stats.hits > bestHits || (stats.hits === bestHits && stats.hits >= 1 && stats.ratio > bestRatio)) {
                bestHits = stats.hits;
                bestRatio = stats.ratio;
                bestStep = step;
            }
        }
        if (bestHits >= 1) {
            targetStep = bestStep;
        } else if (unmetNarrative.length === 1) {
            targetStep = unmetNarrative[0];
        } else {
            targetStep = null;
        }
    }

    if (targetStep) {
        if (!Array.isArray(targetStep.hooks)) targetStep.hooks = [];
    }
    const list = targetStep ? targetStep.hooks : state.ambition.hooks;

    const summaryLower = cleanedSummary.toLowerCase();
    const summaryNorm = normalizeSummaryForMatch(cleanedSummary);
    const matchesActiveDedupe = (hook) => {
        const hLower = cleanStr(hook.summary, 240).toLowerCase();
        if (!hLower) return false;
        if (hLower === summaryLower) return true;
        if (Math.min(hLower.length, summaryLower.length) >= 12 && (hLower.includes(summaryLower) || summaryLower.includes(hLower))) {
            return true;
        }
        const stats = contentOverlapStats(hook.summary, cleanedSummary);
        return stats.ratio >= 0.65 && stats.hits >= 2;
    };

    const existing = list.find(h => h && h.status === 'active' && matchesActiveDedupe(h))
        || list.find(h => h && (
            cleanStr(h.summary, 240).toLowerCase() === summaryLower
            || (summaryNorm && normalizeSummaryForMatch(h.summary) === summaryNorm)
        ))
        || null;

    if (existing) {
        existing.summary = cleanedSummary;
        existing.status = 'active';
        existing.closedReason = '';
        existing.updatedAt = now;
        state.ambition.updatedAt = now;
        state.updatedAt = now;
        return { ok: true, deduplicated: true, hook: existing, step: targetStep };
    }

    const maxActive = targetStep ? CLASS_AMBITION_MAX_HOOKS_PER_STEP : CLASS_AMBITION_MAX_GENERAL_HOOKS;
    const getActiveSorted = () => list
        .filter(h => h && h.status === 'active')
        .sort((a, b) => (a.plantedAt || 0) - (b.plantedAt || 0));
    let activeHooks = getActiveSorted();
    while (activeHooks.length >= maxActive) {
        const oldest = activeHooks[0];
        if (!oldest) break;
        oldest.status = 'closed';
        oldest.closedReason = 'Superseded by newer lead';
        oldest.updatedAt = now;
        activeHooks = getActiveSorted();
    }

    let seq = list.length + 1;
    let hookId = `hook-${now.toString(36)}-${seq}`;
    while (list.some(h => h && h.id === hookId)) {
        seq += 1;
        hookId = `hook-${now.toString(36)}-${seq}`;
    }

    const hook = {
        id: hookId,
        summary: cleanedSummary,
        status: 'active',
        plantedAt: now,
        updatedAt: now,
        closedReason: '',
    };
    list.push(hook);
    state.ambition.updatedAt = now;
    state.updatedAt = now;

    return { ok: true, deduplicated: false, hook, step: targetStep };
}

/**
 * Close an active Ambition hook by hook ID, summary match, or content overlap.
 *
 * @param {object} state
 * @param {string} [queryOrHookId]
 * @param {{ className?: string, stepId?: string, reason?: string, now?: number }} [options]
 * @returns {{ ok: boolean, mismatchedClass?: boolean, hook: object|null, step: object|null }}
 */
export function closeAmbitionHook(state, queryOrHookId = '', options = {}) {
    if (!state?.ambition) {
        return { ok: false, hook: null, step: null };
    }
    if (cleanStr(options.className, 80) && !matchesAmbitionClass(state.ambition, options.className)) {
        return { ok: false, mismatchedClass: true, hook: null, step: null };
    }

    const now = Number(options.now) || Date.now();
    const steps = Array.isArray(state.ambition.steps) ? state.ambition.steps : [];
    const cleanStepId = cleanStr(options.stepId, 60);
    const query = cleanStr(queryOrHookId, 240);
    const queryLower = query.toLowerCase();

    const candidates = [];
    let targetStep = null;
    if (cleanStepId) {
        targetStep = findAmbitionStepById(steps, cleanStepId);
        if (targetStep && Array.isArray(targetStep.hooks)) {
            for (const hook of targetStep.hooks) {
                if (hook && hook.status === 'active') candidates.push({ hook, step: targetStep });
            }
        }
    } else {
        for (const step of steps) {
            if (!step || !Array.isArray(step.hooks)) continue;
            for (const hook of step.hooks) {
                if (hook && hook.status === 'active') candidates.push({ hook, step });
            }
        }
        if (Array.isArray(state.ambition.hooks)) {
            for (const hook of state.ambition.hooks) {
                if (hook && hook.status === 'active') candidates.push({ hook, step: null });
            }
        }
    }

    if (!candidates.length) {
        return { ok: false, hook: null, step: null };
    }

    let matched = null;
    if (queryLower) {
        matched = candidates.find(c => String(c.hook.id || '').toLowerCase() === queryLower) || null;
        if (!matched) {
            matched = candidates.find(c => cleanStr(c.hook.summary, 240).toLowerCase() === queryLower) || null;
        }
        if (!matched && queryLower.length >= 3) {
            matched = candidates.find(c => {
                const s = cleanStr(c.hook.summary, 240).toLowerCase();
                return s && (s.includes(queryLower) || queryLower.includes(s));
            }) || null;
        }
        if (!matched) {
            let best = null;
            let bestHits = 0;
            let bestRatio = 0;
            for (const cand of candidates) {
                const stats = contentOverlapStats(query, cand.hook.summary);
                if (stats.hits > bestHits || (stats.hits === bestHits && stats.hits >= 1 && stats.ratio > bestRatio)) {
                    best = cand;
                    bestHits = stats.hits;
                    bestRatio = stats.ratio;
                }
            }
            if (bestHits >= 1) matched = best;
        }
    }

    if (!matched && cleanStepId && targetStep && candidates.length === 1) {
        matched = candidates[0];
    }

    if (!matched) {
        return { ok: false, hook: null, step: null };
    }

    matched.hook.status = 'closed';
    matched.hook.closedReason = cleanStr(options.reason || queryOrHookId || 'Lead closed', 200);
    matched.hook.updatedAt = now;
    state.ambition.updatedAt = now;
    state.updatedAt = now;

    return { ok: true, hook: matched.hook, step: matched.step };
}

/**
 * Manually remove an Ambition hook by `hookId` from a step or across all steps + general hooks.
 *
 * @param {object} state
 * @param {string} hookId
 * @param {string} [stepId]
 * @returns {{ ok: boolean, removed: boolean }}
 */
export function removeAmbitionHook(state, hookId, stepId = '') {
    const cleanHookId = cleanStr(hookId, 60);
    if (!state?.ambition || !cleanHookId) {
        return { ok: false, removed: false };
    }

    const targetLower = cleanHookId.toLowerCase();
    const steps = Array.isArray(state.ambition.steps) ? state.ambition.steps : [];
    const cleanStepId = cleanStr(stepId, 60);
    let removed = false;

    const filterList = (list) => {
        if (!Array.isArray(list)) return list;
        const next = list.filter(h => !h || String(h.id || '').toLowerCase() !== targetLower);
        if (next.length !== list.length) removed = true;
        return next;
    };

    if (cleanStepId) {
        const targetStep = findAmbitionStepById(steps, cleanStepId);
        if (targetStep && Array.isArray(targetStep.hooks)) {
            targetStep.hooks = filterList(targetStep.hooks);
        }
    } else {
        for (const step of steps) {
            if (step && Array.isArray(step.hooks)) {
                step.hooks = filterList(step.hooks);
            }
        }
        if (Array.isArray(state.ambition.hooks)) {
            state.ambition.hooks = filterList(state.ambition.hooks);
        }
    }

    if (removed) {
        const now = Date.now();
        state.ambition.updatedAt = now;
        state.updatedAt = now;
    }

    return { ok: true, removed };
}

function scoreAmbitionStepAgainstNeedle(step, needle) {
    if (!step || !needle) return 0;
    const label = cleanStr(step.label, 240).toLowerCase();
    const note = cleanStr(step.completedNote, 200).toLowerCase();
    if ((label && label === needle) || (note && note === needle)) {
        return 1000;
    }
    if (needle.length >= 6 && (
        (label && (label.includes(needle) || needle.includes(label)))
        || (note && (note.includes(needle) || needle.includes(note)))
    )) {
        return 500;
    }
    const activeHookSummaries = (Array.isArray(step.hooks) ? step.hooks : [])
        .filter(h => h && h.status === 'active')
        .map(h => cleanStr(h.summary, 240))
        .filter(Boolean);
    const combinedStepText = [step.label, step.completedNote, ...activeHookSummaries].filter(Boolean).join(' ');
    const { hits, ratio } = contentOverlapStats(needle, combinedStepText);
    return hits > 0 ? hits * 10 + Math.round(ratio * 10) : 0;
}

/**
 * Mark an Ambition checklist milestone complete by `stepId` or narrative
 * `milestoneText`, then re-evaluate overall Ambition readiness.
 *
 * @param {object} state
 * @param {string} [milestoneText]
 * @param {string} [stepId]
 * @param {{ level?: number, registry?: object, className?: string, now?: number }} [options]
 * @returns {{ ok: boolean, mismatchedClass?: boolean, alreadyDone?: boolean, mechanicalStep?: boolean, unmatched?: boolean, step: object|null, status: string|null, ambition: object|null }}
 */
export function advanceAmbitionStep(state, milestoneText = '', stepId = '', options = {}) {
    if (!state?.ambition || !Array.isArray(state.ambition.steps)) {
        return { ok: false, step: null, status: null, ambition: state?.ambition || null };
    }
    if (cleanStr(options.className, 80) && !matchesAmbitionClass(state.ambition, options.className)) {
        return { ok: false, mismatchedClass: true, step: null, status: state.ambition.status, ambition: state.ambition };
    }

    const now = Number(options.now) || Date.now();
    const steps = state.ambition.steps;
    const unmetNarrative = steps.filter(step => step && !step.done && step.type !== 'mechanical');
    const doneSteps = steps.filter(step => step && step.done);
    const cleanStepId = cleanStr(stepId, 60);
    const needle = cleanStr(milestoneText, 240).toLowerCase();

    let matched = null;

    if (cleanStepId) {
        const byId = findAmbitionStepById(steps, cleanStepId);
        if (byId) {
            if (byId.done === true) {
                return { ok: false, alreadyDone: true, step: byId, status: state.ambition.status, ambition: state.ambition };
            }
            if (byId.type === 'mechanical') {
                return { ok: false, mechanicalStep: true, step: byId, status: state.ambition.status, ambition: state.ambition };
            }
            matched = byId;
        }
    }

    if (!matched && needle) {
        let bestDone = null;
        let bestDoneScore = 0;
        for (const step of doneSteps) {
            const score = scoreAmbitionStepAgainstNeedle(step, needle);
            if (score > bestDoneScore) {
                bestDoneScore = score;
                bestDone = step;
            }
        }

        let bestUnmet = null;
        let bestUnmetScore = 0;
        for (const step of unmetNarrative) {
            const score = scoreAmbitionStepAgainstNeedle(step, needle);
            if (score > bestUnmetScore) {
                bestUnmetScore = score;
                bestUnmet = step;
            }
        }

        if (bestDone && bestDoneScore > 0 && bestDoneScore >= bestUnmetScore) {
            return { ok: false, alreadyDone: true, step: bestDone, status: state.ambition.status, ambition: state.ambition };
        }
        if (bestUnmet && bestUnmetScore > 0) {
            matched = bestUnmet;
        } else if (unmetNarrative.length === 1 && bestDoneScore === 0) {
            matched = unmetNarrative[0];
        } else {
            return { ok: false, unmatched: true, step: null, status: state.ambition.status, ambition: state.ambition };
        }
    }

    if (!matched && !cleanStepId && !needle) {
        if (unmetNarrative.length === 1) {
            matched = unmetNarrative[0];
        } else {
            return { ok: false, unmatched: true, step: null, status: state.ambition.status, ambition: state.ambition };
        }
    }

    if (!matched) {
        return { ok: false, unmatched: true, step: null, status: state.ambition.status, ambition: state.ambition };
    }

    matched.done = true;
    if (milestoneText) matched.completedNote = cleanStr(milestoneText, 200);
    if (Array.isArray(matched.hooks)) {
        for (const hook of matched.hooks) {
            if (hook && hook.status === 'active') {
                hook.status = 'resolved';
                hook.closedReason = 'Milestone completed';
                hook.updatedAt = now;
            }
        }
    }
    state.ambition.updatedAt = now;
    state.updatedAt = now;

    evaluateAmbitionStatus(state, options);
    pushEvent(state, {
        type: 'ambition_progress',
        targetName: state.ambition.targetName,
        stepId: matched.id,
        milestone: cleanStr(milestoneText || matched.label, 200),
        status: state.ambition.status,
        at: now,
    });

    return {
        ok: true,
        step: matched,
        status: state.ambition.status,
        ambition: state.ambition,
    };
}

function masteryForClass(state, classId) {
    if (!state || typeof state !== 'object') return 0;
    if (!classId || classId === state.activeClassId) {
        const activeMastery = Number(state.mastery) || 0;
        const histMastery = Number(state.history?.[state.activeClassId]?.mastery) || 0;
        return Math.max(activeMastery, histMastery);
    }
    const hist = state.history?.[slugifySkill(classId, '')];
    if (!hist) return 0;
    return hist.mastered ? 100 : (Number(hist.mastery) || 0);
}

function evaluateMechanicalRule(state, step, context = {}) {
    const rule = step.rule && typeof step.rule === 'object' ? step.rule : null;
    if (rule) {
        const kind = String(rule.kind || '').trim().toLowerCase();
        if (kind === 'mastery') {
            const min = Number.isFinite(Number(rule.min)) ? Number(rule.min) : 100;
            const targetId = rule.classId ? slugifySkill(rule.classId, '') : state.activeClassId;
            return masteryForClass(state, targetId) >= min;
        }
        if (kind === 'level') {
            if (!Number.isFinite(Number(context.level))) return step.done === true;
            const min = Number.isFinite(Number(rule.min)) ? Number(rule.min) : 1;
            return Number(context.level) >= min;
        }
        if (kind === 'mastered_count') {
            const min = Number.isFinite(Number(rule.min)) ? Number(rule.min) : 1;
            const masteredCount = Object.values(state.history || {}).filter(entry => entry?.mastered && !entry?.suppressed).length;
            return masteredCount >= min;
        }
        if (kind === 'has_class') {
            const targetId = slugifySkill(rule.classId || '', '');
            return !!targetId && (state.activeClassId === targetId || !!state.history?.[targetId]);
        }
    }

    // Fallback label heuristic if a mechanical step omitted an explicit rule object.
    const masteryMatch = String(step.label || '').match(/mastery\s*(?:>=?\s*)?(\d+)/i)
        || String(step.label || '').match(/(\d+)\s*\/\s*100/);
    if (masteryMatch) {
        return masteryForClass(state, state.activeClassId) >= Number(masteryMatch[1]);
    }
    const levelMatch = String(step.label || '').match(/\blevel\s*(?:>=?\s*)?(\d+)/i);
    if (levelMatch && Number.isFinite(Number(context.level))) {
        return Number(context.level) >= Number(levelMatch[1]);
    }
    return step.done === true;
}

/**
 * Auto-evaluate all mechanical Ambition steps and update Ambition status
 * (`'active'`, `'ready'`, or `'blocked'`).
 *
 * @param {object} state
 * @param {{ level?: number, registry?: object }} [context]
 * @returns {{ status: string, completed: number, total: number, blockedReason: string }|null}
 */
export function evaluateAmbitionStatus(state, context = {}) {
    if (!state?.ambition) return null;
    const ambition = state.ambition;
    const steps = Array.isArray(ambition.steps) ? ambition.steps : [];

    for (const step of steps) {
        if (step.type === 'mechanical') {
            step.done = evaluateMechanicalRule(state, step, context);
        }
    }

    const rosterHit = findRosterEntry(state, ambition.targetClassId) || findRosterEntry(state, ambition.targetName);
    let blocked = false;
    let blockedReason = '';

    if (rosterHit?.item?.status === 'lost') {
        blocked = true;
        blockedReason = rosterHit.item.reason || `${ambition.targetName} is no longer available — needs an alternate path.`;
    } else if (ambition.status === 'blocked' && !rosterHit && ambition.blockedReason) {
        // Retain explicit blocked state if path was dropped (e.g. switched away from prerequisite class)
        // until the path is re-added or restored.
        blocked = true;
        blockedReason = ambition.blockedReason;
    }

    const completed = steps.filter(step => step.done).length;
    const total = steps.length;

    if (blocked) {
        ambition.status = 'blocked';
        ambition.blockedReason = blockedReason;
    } else if (total > 0 && completed >= total) {
        ambition.status = 'ready';
        ambition.blockedReason = '';
        if (rosterHit?.item && rosterHit.item.status === 'available') {
            rosterHit.item.status = 'ready';
        }
    } else {
        ambition.status = 'active';
        ambition.blockedReason = '';
        if (rosterHit?.item && rosterHit.item.status === 'ready' && rosterHit.item.gmReady !== true) {
            rosterHit.item.status = 'available';
        }
    }

    return {
        status: ambition.status,
        completed,
        total,
        blockedReason: ambition.blockedReason,
    };
}

/**
 * Transition to a new class (`'change'`, `'promotion'`, `'hybrid'`, or `'forced'`).
 *
 * - Preserves exact mastery & permanent mastery flags of the outgoing class in `state.history`.
 * - Restores saved mastery when switching back to a previously held class.
 * - Supports `suppressPriorTraits: true` on `'forced'` transitions until cured/resisted/hybridized.
 * - Re-evaluates the living roster (drops stale promotions tied to the old class,
 *   prunes obsolete potential hybrids, seeds the new class's `promotionSeeds` from `registry.classes`).
 *
 * @param {object} state
 * @param {{ type?: 'change'|'promotion'|'hybrid'|'forced', toClassName: string, toClassId?: string, parents?: string[], reason?: string, cause?: string, suppressPriorTraits?: boolean, initialMastery?: number }} transition
 * @param {object|null} [registry]
 * @param {{ requireCapstone?: boolean, level?: number, cureForced?: boolean, now?: number }} [options]
 * @returns {object}
 */
export function transitionClass(state, transition, registry = null, options = {}) {
    if (!state || typeof state !== 'object' || !transition?.toClassName) {
        return { ok: false, state };
    }
    const now = Number(options.now) || Date.now();
    const typeRaw = String(transition.type || 'change').trim().toLowerCase();
    const type = ['change', 'promotion', 'hybrid', 'forced'].includes(typeRaw) ? typeRaw : 'change';
    const rawNewClassName = cleanStr(transition.toClassName, 80);
    const sanitizedNewName = sanitizeClassDisplayName(rawNewClassName, 80) || rawNewClassName;
    const matchedTargetHist = findHistoryEntry(state, transition.toClassId || sanitizedNewName)
        || findHistoryEntry(state, sanitizedNewName);
    const newClassName = matchedTargetHist?.name || sanitizedNewName;
    const newClassId = matchedTargetHist?.classId || slugifySkill(transition.toClassId || sanitizedNewName, 'class');
    if (!newClassId || !newClassName) return { ok: false, state };

    const oldClassId = state.activeClassId || '';
    const oldClassName = state.activeClassName || '';

    // 1. Save current active class exact mastery & permanent flags into history.
    let oldHist = null;
    if (oldClassId) {
        oldHist = ensureHistoryEntry(state, oldClassId, oldClassName, { now });
        if (oldHist) {
            const currentMastery = Number(state.mastery) || 0;
            oldHist.mastery = oldHist.mastered ? 100 : currentMastery;
            if (currentMastery >= 100) {
                oldHist.mastered = true;
                oldHist.capstoneUnlocked = true;
                oldHist.masteredAt = oldHist.masteredAt || now;
            }
            oldHist.lastActiveAt = now;
        }
    }

    // 2. Forced class change vs curing/resisting/hybridizing out of forced arc.
    if (type === 'forced') {
        const suppressPrior = transition.suppressPriorTraits === true;
        const forcedCause = cleanStr(transition.cause || transition.reason, 240);
        state.forcedArc = {
            classId: newClassId,
            className: newClassName,
            priorClassId: oldClassId,
            priorClassName: oldClassName,
            cause: forcedCause,
            suppressPriorTraits: suppressPrior,
            startedAt: now,
        };
        // Seal the overwritten original class(es) persistently until explicitly reclaimed,
        // while keeping their exact saved mastery intact for recovery upon reclaim.
        if (oldHist && oldClassId !== newClassId) {
            oldHist.reclaimLocked = true;
            oldHist.reclaimSealedBy = newClassId;
            oldHist.reclaimReason = forcedCause;
            oldHist.reclaimUnlocked = false;
        }
        if (suppressPrior) {
            for (const entry of Object.values(state.history || {})) {
                if (entry.classId !== newClassId) {
                    entry.suppressed = true;
                    entry.suppressedBy = newClassId;
                }
            }
        }
    } else if (state.forcedArc && options.cureForced !== false) {
        const forcedId = state.forcedArc.classId;
        for (const entry of Object.values(state.history || {})) {
            if (entry.suppressed && (!entry.suppressedBy || entry.suppressedBy === forcedId)) {
                entry.suppressed = false;
                entry.suppressedBy = '';
            }
        }
        state.forcedArc = null;
    }

    // 3. Switch active class, restoring saved mastery if revisiting a known class.
    const existingTargetHist = matchedTargetHist || state.history?.[newClassId] || null;
    const rawTargetMastery = existingTargetHist
        ? (existingTargetHist.mastered ? 100 : (Number(existingTargetHist.mastery) || 0))
        : (Number.isFinite(Number(transition.initialMastery)) ? Number(transition.initialMastery) : 0);

    const clamped = clampMastery(rawTargetMastery, {
        requireCapstone: options.requireCapstone === true,
        capstoneCompleted: !!existingTargetHist?.capstoneUnlocked || !!existingTargetHist?.mastered,
    });

    state.activeClassId = newClassId;
    state.activeClassName = newClassName;
    state.mastery = clamped.mastery;
    state.tier = clamped.tier.id;
    state.capstonePending = clamped.capstonePending;
    state.updatedAt = now;

    const newHist = ensureHistoryEntry(state, newClassId, newClassName, {
        kind: type === 'change' ? 'base' : type,
        now,
    });
    if (newHist) {
        newHist.name = newClassName;
        newHist.mastery = newHist.mastered ? 100 : clamped.mastery;
        newHist.suppressed = false;
        newHist.suppressedBy = '';
        newHist.reclaimLocked = false;
        newHist.reclaimSealedBy = '';
        newHist.reclaimReason = '';
        newHist.reclaimUnlocked = false;
        newHist.lastActiveAt = now;
        if (type !== 'change' && newHist.kind === 'base') newHist.kind = type;
    }

    // 4. Re-evaluate living roster.
    const roster = ensureRoster(state);
    const oldCard = registry && oldClassId ? findSkillClass(registry, oldClassId) : null;
    const oldSeedIds = new Set((oldCard?.promotionSeeds || []).map(seed => slugifySkill(seed.name, '')));
    const droppedPromotionIds = new Set();
    const isTargetRosterItem = (item) => Boolean(
        item && (
            item.classId === newClassId
            || areClassNamesEquivalent(item.name || item.classId, newClassName)
            || areClassNamesEquivalent(item.name || item.classId, sanitizedNewName)
        ),
    );

    roster.promotions = roster.promotions.filter(item => {
        if (isTargetRosterItem(item)) return false;
        const tiedToOld = (item.fromClassId && item.fromClassId === oldClassId && oldClassId !== newClassId)
            || (!item.fromClassId && oldSeedIds.has(item.classId) && oldClassId !== newClassId);
        if (tiedToOld) {
            droppedPromotionIds.add(item.classId);
            return false;
        }
        return true;
    });

    const newIdSlug = newClassId;
    const newNameKey = normalizeSkillKey(newClassName);
    roster.hybrids = roster.hybrids.filter(item => {
        if (isTargetRosterItem(item)) return false;
        if (item.status === 'lost') return true;
        if (Array.isArray(item.parents) && item.parents.length >= 2) {
            const matchesNew = item.parents.some(parent =>
                slugifySkill(parent, '') === newIdSlug
                || normalizeSkillKey(parent) === newNameKey
                || areClassNamesEquivalent(parent, newClassName),
            );
            // Keep potential hybrids that combine the newly active class (e.g. Warrior + Maid when forced into Maid),
            // and prune stale potential hybrids that no longer involve the active class.
            if (!matchesNew) return false;
        }
        return true;
    });

    roster.discoverables = roster.discoverables.filter(item => !isTargetRosterItem(item));

    // Seed new class's compiled promotionSeeds if present in registry.classes.
    seedPromotionsFromRegistry(state, newClassId, newClassName, registry);

    // 5. Re-evaluate Ambition.
    let ambitionFulfilled = false;
    if (state.ambition) {
        if (state.ambition.targetClassId === newClassId
            || normalizeSkillKey(state.ambition.targetName) === newNameKey
            || areClassNamesEquivalent(state.ambition.targetName, newClassName)) {
            state.ambition = null;
            ambitionFulfilled = true;
        } else if (droppedPromotionIds.has(state.ambition.targetClassId)) {
            state.ambition.status = 'blocked';
            state.ambition.blockedReason = `Switched away from prerequisite class ${oldClassName} — needs an alternate path.`;
        } else {
            evaluateAmbitionStatus(state, { level: options.level, registry });
        }
    }

    pushEvent(state, {
        type: `class_${type}`,
        oldClassId,
        oldClassName,
        newClassId,
        newClassName,
        parents: Array.isArray(transition.parents) ? [...transition.parents] : [],
        reason: cleanStr(transition.reason || transition.cause, 200),
        ambitionFulfilled,
        at: now,
    });

    return {
        ok: true,
        type,
        oldClassId,
        oldClassName,
        newClassId,
        newClassName,
        restoredMastery: state.mastery,
        ambitionFulfilled,
        state,
    };
}

/**
 * Look up a companion or NPC entry in `state.companions` by exact key/slug,
 * normalized full name, or unambiguous single-word first-name match.
 *
 * @param {object} state
 * @param {string} nameOrId
 * @returns {object|null}
 */
export function findCompanionEntry(state, nameOrId) {
    if (!state?.companions || typeof state.companions !== 'object') return null;
    const raw = cleanStr(nameOrId, 80);
    if (!raw) return null;

    const slug = slugifySkill(raw, '');
    const norm = normalizeSkillKey(raw);
    if (Object.prototype.hasOwnProperty.call(state.companions, raw) && state.companions[raw]) {
        return state.companions[raw];
    }
    if (slug && Object.prototype.hasOwnProperty.call(state.companions, slug) && state.companions[slug]) {
        return state.companions[slug];
    }

    const entries = Object.values(state.companions).filter(Boolean);
    for (const entry of entries) {
        if ((slug && entry.id === slug) || entry.id === raw) return entry;
    }
    for (const entry of entries) {
        if ((norm && normalizeSkillKey(entry.name) === norm)
            || (slug && slugifySkill(entry.name, '') === slug)) {
            return entry;
        }
    }

    const queryTokens = norm.split(/\s+/).filter(Boolean);
    if (queryTokens.length === 1) {
        const firstWord = queryTokens[0];
        const firstMatches = entries.filter(entry => {
            const entryFirst = normalizeSkillKey(entry.name).split(/\s+/).filter(Boolean)[0] || '';
            return entryFirst && entryFirst === firstWord;
        });
        if (firstMatches.length === 1) return firstMatches[0];
    }

    return null;
}

/**
 * Find or create a companion/NPC class tracking entry in `state.companions`,
 * enforcing `CLASS_SYSTEM_MAX_COMPANIONS` by evicting the oldest `'npc'`/`'benched'`
 * entry (never evicting `'party'` entries).
 *
 * @param {object} state
 * @param {string} name
 * @param {{ className?: string, role?: 'party'|'benched'|'npc', now?: number }} [options]
 * @returns {object|null}
 */
export function ensureCompanionEntry(state, name, options = {}) {
    if (!state || typeof state !== 'object') return null;
    const cleanName = cleanStr(name, 80);
    const id = slugifySkill(cleanName, '');
    if (!cleanName || !id) return null;

    if (!state.companions || typeof state.companions !== 'object' || Array.isArray(state.companions)) {
        state.companions = {};
    }
    const now = Number(options.now) || Date.now();
    const existing = findCompanionEntry(state, cleanName);
    if (existing) {
        if (!existing.history || !existing.roster) {
            const normalized = normalizeCompanionClassState(existing, existing.id || id);
            if (normalized) Object.assign(existing, normalized);
        }
        existing.lastSeenAt = now;
        if (!existing.activeClassId && options.className) {
            const rawCls = cleanStr(options.className, 80);
            const cleanCls = sanitizeClassDisplayName(rawCls, 80) || rawCls;
            const clsId = cleanCls ? slugifySkill(cleanCls, 'class') : '';
            if (clsId) {
                existing.activeClassId = clsId;
                existing.activeClassName = cleanCls;
                ensureHistoryEntry(existing, clsId, cleanCls, { now });
                existing.updatedAt = now;
            }
        }
        if (!existing.raceId && options.raceName) {
            const rawRace = cleanStr(options.raceName, 80);
            const cleanRace = sanitizeClassDisplayName(rawRace, 80) || rawRace;
            const raceId = cleanRace ? slugifySkill(cleanRace, '') : '';
            if (raceId) {
                existing.raceId = raceId;
                existing.raceName = cleanRace;
                if (!existing.raceHistory || typeof existing.raceHistory !== 'object' || Array.isArray(existing.raceHistory)) {
                    existing.raceHistory = {};
                }
                if (!existing.raceHistory[raceId]) {
                    existing.raceHistory[raceId] = {
                        raceId,
                        name: cleanRace,
                        kind: 'base',
                        awakened: false,
                        reclaimLocked: false,
                        reclaimSealedBy: '',
                        reclaimReason: '',
                        reclaimUnlocked: false,
                        lastActiveAt: now,
                    };
                }
                existing.updatedAt = now;
            }
        }
        if (options.role === 'party' && existing.role !== 'party') {
            existing.role = 'party';
            existing.updatedAt = now;
        }
        return existing;
    }

    while (Object.keys(state.companions).length >= CLASS_SYSTEM_MAX_COMPANIONS) {
        const evictable = Object.values(state.companions)
            .filter(entry => entry && entry.role !== 'party')
            .sort((a, b) => {
                const aTime = Math.max(Number(a.updatedAt) || 0, Number(a.lastSeenAt) || 0);
                const bTime = Math.max(Number(b.updatedAt) || 0, Number(b.lastSeenAt) || 0);
                if (aTime !== bTime) return aTime - bTime;
                return (Number(a.lastSeenAt) || 0) - (Number(b.lastSeenAt) || 0);
            });
        if (!evictable.length) {
            return null;
        }
        delete state.companions[evictable[0].id];
    }

    const comp = createEmptyCompanionClassState(
        cleanName,
        options.className || '',
        options.role || 'npc',
        options.raceName || '',
    );
    if (!comp?.id) return null;
    comp.lastSeenAt = now;
    comp.updatedAt = now;
    if (comp.activeClassId && comp.history?.[comp.activeClassId]) {
        comp.history[comp.activeClassId].lastActiveAt = now;
    }
    state.companions[comp.id] = comp;
    state.updatedAt = now;
    return comp;
}

/**
 * Synchronize the current `[PARTY]` companion roster into `state.companions`:
 * - Enrolls/updates each unit with `role = 'party'` (never overwriting existing `activeClassId` or `raceId`)
 * - Marks departed `'party'` companions as `'benched'` while preserving all mastery, history, forcedArc, and ambition
 *
 * @param {object} state
 * @param {Array<{ name: string, classLabel?: string, className?: string, raceName?: string, species?: string }>} [partyUnits]
 * @param {{ now?: number }} [options]
 * @returns {{ enrolled: number, updated: number, benched: number, activeIds: string[] }}
 */
export function syncPartyCompanionsIntoState(state, partyUnits = [], options = {}) {
    if (!state || typeof state !== 'object') {
        return { enrolled: 0, updated: 0, benched: 0, activeIds: [] };
    }
    if (!state.companions || typeof state.companions !== 'object' || Array.isArray(state.companions)) {
        state.companions = {};
    }

    const now = Number(options.now) || Date.now();
    let enrolled = 0;
    let updated = 0;
    let benched = 0;
    const activeIdSet = new Set();

    for (const unit of (Array.isArray(partyUnits) ? partyUnits : [])) {
        const name = cleanStr(unit?.name, 80);
        if (!name) continue;
        const className = cleanStr(unit?.classLabel || unit?.className, 80);
        const raceName = cleanStr(unit?.raceName || unit?.species, 80);
        const existed = !!findCompanionEntry(state, name);
        const entry = ensureCompanionEntry(state, name, { className, raceName, role: 'party', now });
        if (!entry) continue;
        if (!activeIdSet.has(entry.id)) {
            if (existed) updated += 1;
            else enrolled += 1;
            activeIdSet.add(entry.id);
        }
    }

    for (const entry of Object.values(state.companions)) {
        if (!entry) continue;
        if (entry.role === 'party' && !activeIdSet.has(entry.id)) {
            entry.role = 'benched';
            entry.updatedAt = now;
            benched += 1;
        }
    }

    if (enrolled > 0 || updated > 0 || benched > 0) {
        state.updatedAt = now;
    }

    return {
        enrolled,
        updated,
        benched,
        activeIds: Array.from(activeIdSet),
    };
}

function matchesCompanionNameFilter(comp, names = []) {
    const compNorm = normalizeSkillKey(comp.name);
    const compSlug = slugifySkill(comp.name, '');
    return names.some(raw => {
        const clean = cleanStr(raw, 80);
        if (!clean) return false;
        const n = normalizeSkillKey(clean);
        const s = slugifySkill(clean, '');
        return (n && n === compNorm) || (s && (s === comp.id || s === compSlug));
    });
}

/**
 * Apply deterministic combat mastery ticks to active non-paused `'party'` companions
 * (with Capstone Gate ALWAYS disabled for companions).
 *
 * @param {object} state
 * @param {object} [outcomeSummary]
 * @param {object} [options]
 * @returns {Array<{ companionId: string, companionName: string, result: object }>}
 */
export function applyPartyCombatMasteryTicks(state, outcomeSummary = {}, options = {}) {
    if (!state?.companions || typeof state.companions !== 'object') return [];
    const hasExplicitFilter = Array.isArray(outcomeSummary?.partyNames);
    const partyFilter = hasExplicitFilter ? outcomeSummary.partyNames : null;
    if (hasExplicitFilter && partyFilter.length === 0) return [];

    const results = [];
    for (const comp of Object.values(state.companions)) {
        if (!comp || comp.role !== 'party' || comp.paused === true) continue;
        if (partyFilter && !matchesCompanionNameFilter(comp, partyFilter)) continue;
        const result = applyCombatMasteryTick(comp, outcomeSummary, {
            ...options,
            requireCapstone: false,
        });
        results.push({
            companionId: comp.id,
            companionName: comp.name,
            result,
        });
    }
    return results;
}

/**
 * Apply deterministic level-up mastery ticks (`+15`) to active non-paused `'party'`
 * companions (with Capstone Gate ALWAYS disabled for companions).
 *
 * @param {object} state
 * @param {number} newLevel
 * @param {object} [options]
 * @returns {Array<{ companionId: string, companionName: string, result: object }>}
 */
export function applyPartyLevelUpMasteryTicks(state, newLevel, options = {}) {
    if (!state?.companions || typeof state.companions !== 'object') return [];
    const results = [];
    for (const comp of Object.values(state.companions)) {
        if (!comp || comp.role !== 'party' || comp.paused === true) continue;
        const result = applyLevelUpMasteryTick(comp, newLevel, {
            ...options,
            requireCapstone: false,
        });
        results.push({
            companionId: comp.id,
            companionName: comp.name,
            result,
        });
    }
    return results;
}

function matchesPcName(pcName, targetCharacter) {
    const pc = cleanStr(pcName, 80);
    const target = cleanStr(targetCharacter, 80);
    if (!pc || !target) return false;
    const pcKey = normalizeSkillKey(pc);
    const targetKey = normalizeSkillKey(target);
    if (pcKey && targetKey && pcKey === targetKey) return true;
    const pcSlug = slugifySkill(pc, '');
    const targetSlug = slugifySkill(target, '');
    if (pcSlug && targetSlug && pcSlug === targetSlug) return true;
    const pcFirst = pcKey.split(/\s+/)[0] || '';
    const targetFirst = targetKey.split(/\s+/)[0] || '';
    if (pcFirst && targetFirst && (targetKey === pcFirst || pcKey === targetFirst)) return true;
    return false;
}

function applySingleClassAnnotation(targetState, ann, registry, opts = {}) {
    if (RACE_ANNOTATION_TYPES.has(ann.type)) {
        return applyRaceSystemAnnotation(targetState, ann, registry, {
            racesEnabled: opts.racesEnabled === true,
            evolutionsEnabled: opts.evolutionsEnabled === true,
            transformationsEnabled: opts.transformationsEnabled === true,
            level: opts.level,
            now: opts.now,
        });
    }

    const now = Number(opts.now) || Date.now();
    const requireCapstone = opts.requireCapstone === true;
    const level = opts.level;

    switch (ann.type) {
        case 'mastery_progress': {
            const targetId = slugifySkill(ann.className, '');
            if (!targetState.activeClassId && targetId) {
                targetState.activeClassId = targetId;
                targetState.activeClassName = ann.className;
                ensureHistoryEntry(targetState, targetId, ann.className, { now });
            }
            if (!targetId || targetId === targetState.activeClassId || matchesActiveClass(targetState, ann.className)) {
                return applyMasteryDelta(targetState, ann.amount, ann.reason || `Narrative (${ann.amountLabel})`, {
                    requireCapstone,
                    registry,
                    level,
                    now,
                });
            }
            // Non-active class progress updates saved history mastery cleanly.
            const hist = ensureHistoryEntry(targetState, targetId, ann.className, { now });
            const clamped = clampMastery((hist.mastery || 0) + ann.amount, {
                requireCapstone,
                capstoneCompleted: hist.capstoneUnlocked || hist.mastered,
            });
            hist.mastery = hist.mastered ? 100 : clamped.mastery;
            if (clamped.mastered) {
                hist.mastered = true;
                hist.capstoneUnlocked = true;
                hist.masteredAt = hist.masteredAt || now;
            }
            return { ok: true, classId: hist.classId, mastery: hist.mastery };
        }
        case 'mastery_achieved': {
            const targetId = slugifySkill(ann.className, '');
            if (!targetId || targetId === targetState.activeClassId || matchesActiveClass(targetState, ann.className)) {
                return completeCapstoneTrial(targetState, ann.reason || 'Mastery achieved', {
                    requireCapstone,
                    registry,
                    level,
                    now,
                });
            }
            const hist = ensureHistoryEntry(targetState, targetId, ann.className, { now });
            hist.mastery = 100;
            hist.mastered = true;
            hist.capstoneUnlocked = true;
            hist.masteredAt = hist.masteredAt || now;
            return { ok: true, classId: hist.classId, mastered: true };
        }
        case 'class_reclaimed': {
            return unlockReclaimClass(targetState, ann.className, ann.reason, {
                level,
                registry,
                now,
            });
        }
        case 'class_change': {
            const targetHist = findHistoryEntry(targetState, ann.newClass);
            if (targetHist?.reclaimLocked === true) {
                const isPinnedReady = Boolean(
                    targetState.ambition
                    && targetState.ambition.status === 'ready'
                    && (targetState.ambition.targetClassId === targetHist.classId
                        || areClassNamesEquivalent(targetState.ambition.targetName, targetHist.name)),
                );
                if (targetHist.reclaimUnlocked !== true && !isPinnedReady) {
                    const blockedReason = `${targetHist.name} is sealed by a forced class change — reclaim or unlock it first.`;
                    pushEvent(targetState, {
                        type: 'class_change_blocked',
                        classId: targetHist.classId,
                        className: targetHist.name,
                        reason: blockedReason,
                        at: now,
                    });
                    return {
                        ok: false,
                        blocked: true,
                        classId: targetHist.classId,
                        className: targetHist.name,
                        reason: blockedReason,
                    };
                }
            }
            const newId = slugifySkill(ann.newClass, '');
            const rosterHit = findRosterEntry(targetState, ann.newClass) || findRosterEntry(targetState, newId);
            const transType = rosterHit?.bucket === 'promotions' ? 'promotion' : 'change';
            return transitionClass(targetState, {
                type: transType,
                toClassName: ann.newClass,
                reason: ann.reason,
            }, registry, {
                requireCapstone,
                level,
                now,
            });
        }
        case 'forced_class_change': {
            const suppress = opts.suppressPriorTraitsOnForced === true
                || /\b(suppress|sealed|stripped|overwrit|bound|cursed\s+seal)\b/i.test(ann.cause || '');
            return transitionClass(targetState, {
                type: 'forced',
                toClassName: ann.newClass,
                cause: ann.cause,
                suppressPriorTraits: suppress,
            }, registry, {
                requireCapstone,
                level,
                now,
            });
        }
        case 'hybrid_formed': {
            return transitionClass(targetState, {
                type: 'hybrid',
                toClassName: ann.className,
                parents: ann.parents,
                reason: ann.reason,
            }, registry, {
                requireCapstone,
                level,
                now,
            });
        }
        case 'potential_hybrid': {
            const entry = upsertRosterEntry(targetState, 'hybrids', {
                name: ann.className,
                parents: ann.parents,
                condition: ann.condition,
                status: 'available',
                addedAt: now,
            });
            return { ok: !!entry, entry };
        }
        case 'option_revealed': {
            const bucket = ann.category === 'promotion'
                ? 'promotions'
                : (ann.category === 'hybrid' ? 'hybrids' : 'discoverables');
            const entry = upsertRosterEntry(targetState, bucket, {
                name: ann.className,
                condition: ann.condition,
                fromClassId: bucket === 'promotions' ? targetState.activeClassId : '',
                status: 'available',
                addedAt: now,
            });
            return { ok: !!entry, bucket, entry };
        }
        case 'option_lost': {
            const hit = findRosterEntry(targetState, ann.className);
            if (hit) {
                hit.item.status = 'lost';
                hit.item.gmReady = false;
                hit.item.reason = ann.reason || 'Option lost';
                return { ok: true, bucket: hit.bucket, entry: hit.item };
            }
            // Record lost entry in discoverables so Ambition blocking works even if unseeded.
            const entry = upsertRosterEntry(targetState, 'discoverables', {
                name: ann.className,
                status: 'lost',
                gmReady: false,
                reason: ann.reason || 'Option lost',
                addedAt: now,
            });
            return { ok: !!entry, bucket: 'discoverables', entry };
        }
        case 'option_updated': {
            if (matchesActiveClass(targetState, ann.className)) {
                return { ok: false, skippedActive: true };
            }
            const hit = findRosterEntry(targetState, ann.className);
            if (hit) {
                hit.item.condition = ann.condition || hit.item.condition;
                if (hit.item.status === 'lost') {
                    hit.item.status = 'available';
                    hit.item.reason = '';
                }
                return { ok: true, bucket: hit.bucket, entry: hit.item };
            }
            const sealedHist = findHistoryEntry(targetState, ann.className);
            if (sealedHist?.reclaimLocked === true) {
                if (ann.condition) sealedHist.reclaimReason = cleanStr(ann.condition, 240);
                return { ok: true, history: sealedHist };
            }
            const entry = upsertRosterEntry(targetState, 'discoverables', {
                name: ann.className,
                condition: ann.condition,
                status: 'available',
                addedAt: now,
            });
            return { ok: !!entry, bucket: 'discoverables', entry };
        }
        case 'option_ready': {
            // If targeting a past class sealed by a forced change, unlock it for reclaim
            // instead of creating a duplicate entry in discoverables.
            const sealedHist = findHistoryEntry(targetState, ann.className);
            if (sealedHist?.reclaimLocked === true) {
                return unlockReclaimClass(targetState, sealedHist.name, ann.reason || 'Unlocked in story', {
                    level,
                    registry,
                    now,
                });
            }
            const hit = findRosterEntry(targetState, ann.className);
            let bucket = 'discoverables';
            let entry = null;
            if (hit) {
                hit.item.status = 'ready';
                hit.item.gmReady = true;
                if (ann.reason) hit.item.reason = cleanStr(ann.reason, 240);
                bucket = hit.bucket;
                entry = hit.item;
            } else {
                entry = upsertRosterEntry(targetState, 'discoverables', {
                    name: ann.className,
                    status: 'ready',
                    gmReady: true,
                    reason: ann.reason,
                    addedAt: now,
                });
            }
            const targetId = slugifySkill(ann.className, '');
            const targetKey = normalizeSkillKey(ann.className);
            if (targetState.ambition && (
                (targetId && targetState.ambition.targetClassId === targetId)
                || (targetKey && normalizeSkillKey(targetState.ambition.targetName) === targetKey)
                || areClassNamesEquivalent(targetState.ambition.targetName, ann.className)
            )) {
                for (const step of (targetState.ambition.steps || [])) {
                    if (step.type === 'narrative' && !step.done) {
                        step.done = true;
                        step.completedNote = cleanStr(ann.reason || 'Unlocked in story', 200);
                        if (Array.isArray(step.hooks)) {
                            for (const hook of step.hooks) {
                                if (hook && hook.status === 'active') {
                                    hook.status = 'resolved';
                                    hook.closedReason = 'Milestone completed';
                                    hook.updatedAt = now;
                                }
                            }
                        }
                    }
                }
                targetState.ambition.blockedReason = '';
                targetState.ambition.updatedAt = now;
                evaluateAmbitionStatus(targetState, { level, registry });
            }
            pushEvent(targetState, {
                type: 'option_ready',
                className: ann.className,
                reason: cleanStr(ann.reason, 200),
                at: now,
            });
            return { ok: !!entry, bucket, entry };
        }
        case 'ambition_set': {
            return setClassAmbition(targetState, ann.className, { registry, level, now });
        }
        case 'ambition_cleared': {
            return clearClassAmbition(targetState);
        }
        case 'ambition_progress': {
            return advanceAmbitionStep(targetState, ann.milestone, ann.stepId || '', {
                level,
                registry,
                className: ann.className,
                now,
            });
        }
        case 'ambition_hook': {
            return recordAmbitionHook(targetState, ann.summary, {
                className: ann.className,
                stepId: ann.stepId,
                now,
            });
        }
        case 'ambition_hook_closed': {
            return closeAmbitionHook(targetState, ann.summary, {
                className: ann.className,
                stepId: ann.stepId,
                reason: ann.summary,
                now,
            });
        }
        default:
            return null;
    }
}

/**
 * Parse and apply all inline Class System annotations from a narrative message
 * in exact order of appearance, with idempotency per `options.messageKey` and
 * optional targeted companion/NPC routing via `options.trackCompanions`.
 *
 * @param {object} state
 * @param {string} text
 * @param {object|null} [registry]
 * @param {{ messageKey?: string, force?: boolean, requireCapstone?: boolean, level?: number, suppressPriorTraitsOnForced?: boolean, trackCompanions?: boolean, pcName?: string, racesEnabled?: boolean, evolutionsEnabled?: boolean, transformationsEnabled?: boolean, now?: number }} [options]
 * @returns {{ applied: object[], skippedDuplicate: boolean, state: object }}
 */
export function applyClassSystemAnnotations(state, text, registry = null, options = {}) {
    if (!state || typeof state !== 'object') {
        return { applied: [], skippedDuplicate: false, state };
    }
    const messageKey = cleanStr(options.messageKey, 120);
    if (!Array.isArray(state.appliedMessageKeys)) state.appliedMessageKeys = [];
    if (messageKey && options.force !== true && state.appliedMessageKeys.includes(messageKey)) {
        return { applied: [], skippedDuplicate: true, state };
    }

    const annotations = parseClassSystemAnnotations(text);
    const applied = [];
    const now = Number(options.now) || Date.now();
    const trackCompanions = options.trackCompanions === true;
    const pcName = cleanStr(options.pcName || '', 80);
    const racesEnabled = options.racesEnabled === true;
    const evolutionsEnabled = options.evolutionsEnabled === true;
    const transformationsEnabled = options.transformationsEnabled === true;
    const mutatedCompanions = new Set();

    for (const ann of annotations) {
        let targetState = state;
        let isCompanion = false;
        let comp = null;

        if (ann.targetCharacter) {
            if (matchesPcName(pcName, ann.targetCharacter)) {
                targetState = state;
                isCompanion = false;
            } else if (trackCompanions) {
                if (RACE_ANNOTATION_TYPES.has(ann.type) && !racesEnabled) {
                    continue;
                }
                const initialClassName = ann.oldClass || (ann.type === 'mastery_progress' ? ann.className : '');
                const initialRaceName = racesEnabled ? (ann.oldRace || '') : '';
                comp = ensureCompanionEntry(state, ann.targetCharacter, {
                    className: initialClassName,
                    raceName: initialRaceName,
                    role: 'npc',
                    now,
                });
                if (!comp || comp.paused === true) {
                    applied.push({ annotation: ann, result: { ok: false, paused: !!comp?.paused } });
                    continue;
                }
                targetState = comp;
                isCompanion = true;
            } else {
                applied.push({ annotation: ann, result: { ok: false, skippedCompanion: true } });
                continue;
            }
        }

        const result = applySingleClassAnnotation(targetState, ann, registry, {
            requireCapstone: isCompanion ? false : (options.requireCapstone === true),
            level: options.level,
            suppressPriorTraitsOnForced: options.suppressPriorTraitsOnForced,
            racesEnabled,
            evolutionsEnabled,
            transformationsEnabled,
            now,
        });
        if (!result) continue;

        if (isCompanion && comp) {
            evaluateAmbitionStatus(comp, { level: options.level, registry });
            evaluateLineageAmbitionStatus(comp, { level: options.level, registry });
            mutatedCompanions.add(comp);
            comp.updatedAt = now;
            applied.push({
                annotation: ann,
                result,
                targetCharacter: comp.name,
                targetCharacterId: comp.id,
            });
        } else {
            applied.push({ annotation: ann, result });
        }
    }

    evaluateAmbitionStatus(state, { level: options.level, registry });
    evaluateLineageAmbitionStatus(state, { level: options.level, registry });
    for (const comp of mutatedCompanions) {
        evaluateLineageAmbitionStatus(comp, { level: options.level, registry });
    }

    if (messageKey) {
        state.appliedMessageKeys.push(messageKey);
        if (state.appliedMessageKeys.length > CLASS_SYSTEM_MAX_APPLIED_KEYS) {
            state.appliedMessageKeys = state.appliedMessageKeys.slice(-CLASS_SYSTEM_MAX_APPLIED_KEYS);
        }
    }
    state.updatedAt = now;
    return { applied, skippedDuplicate: false, state };
}

function addTierBonus(rawSaves, rawSkills, skillDisplayNames, bonus) {
    if (!bonus || typeof bonus !== 'object' || !bonus.target) return;
    const val = Math.max(1, Math.min(2, Math.round(Number(bonus.value) || 1)));
    if (bonus.type === 'save') {
        const key = String(bonus.target).trim().toLowerCase();
        if (Object.prototype.hasOwnProperty.call(rawSaves, key)) {
            rawSaves[key] += val;
        }
    } else if (bonus.type === 'skill') {
        const norm = normalizeSkillKey(bonus.target);
        if (!norm) return;
        if (!skillDisplayNames.has(norm)) skillDisplayNames.set(norm, cleanStr(bonus.target, 60));
        rawSkills.set(norm, (rawSkills.get(norm) || 0) + val);
    }
}

/**
 * Compute the complete active loadout for `{{user}}`:
 * - Active class unlocked skills (up to current mastery tier; held at Expert if `capstonePending`)
 * - Permanent Mastered Capstone skills from all non-suppressed mastered classes
 * - Active Race innate skills, awakened bloodline skill, and Transformation Form skills (Full-Shift vs Additive Aspect)
 * - Shelved unmastered skills from past classes (and suppressed capstones / prior races / inactive forms) for clean memo/registry pruning
 * - Bounded cumulative bonuses (`saves` each clamped `<= +2`, `skills` each clamped `<= +3`)
 * - Active class `progression` profile (`combatTier`, `hitDie`, `favoredSaves`, `preferredRow`, `primaryStats`)
 *
 * @param {object} state
 * @param {object|null} registry
 * @param {{ level?: number, racesEnabled?: boolean }} [options]
 * @returns {object}
 */
export function computeActiveClassLoadout(state, registry, options = {}) {
    const empty = {
        activeClass: null,
        activeSkills: [],
        capstoneSkills: [],
        allSkills: [],
        shelvedSkills: [],
        bonuses: {
            saves: { fort: 0, ref: 0, will: 0 },
            skills: {},
        },
        rawBonuses: {
            saves: { fort: 0, ref: 0, will: 0 },
            skills: {},
        },
        progression: null,
        masteredClasses: [],
        suppressedClasses: [],
        raceSkills: [],
        awakenedSkill: null,
        formSkills: [],
        activeRace: null,
        activeForm: null,
        formReplacesSkills: false,
    };
    if (!state || typeof state !== 'object') return empty;

    const activeId = state.activeClassId || '';
    const activeName = state.activeClassName || '';
    const activeCard = registry && activeId ? (findSkillClass(registry, activeId) || findSkillClass(registry, activeName)) : null;
    const currentTierIdx = getMasteryTierIndex(state.mastery);

    const activeSkills = [];
    const capstoneSkills = [];
    const allSkills = [];
    const activeNameSet = new Set();
    const shelvedSet = new Set();
    const shelvedList = [];

    const rawSaves = { fort: 0, ref: 0, will: 0 };
    const rawSkillsMap = new Map();
    const skillDisplayNames = new Map();

    // 1. Active class unlocked tiers (0 .. currentTierIdx).
    if (activeCard?.unlocks) {
        for (let idx = 0; idx < CLASS_MASTERY_TIER_IDS.length; idx += 1) {
            const tierId = CLASS_MASTERY_TIER_IDS[idx];
            const tierData = activeCard.unlocks[tierId];
            if (!tierData) continue;
            if (idx <= currentTierIdx) {
                if (tierData.skill?.name) {
                    const tagged = {
                        ...cloneJson(tierData.skill),
                        sourceClassId: activeCard.id,
                        sourceClassName: activeCard.name,
                        tier: tierId,
                        isCapstone: tierId === 'mastered',
                        permanent: tierId === 'mastered',
                    };
                    activeSkills.push(tagged);
                    const key = normalizeSkillKey(tagged.name);
                    if (!activeNameSet.has(key)) {
                        activeNameSet.add(key);
                        allSkills.push(tagged);
                    }
                }
                if (tierData.bonus) {
                    addTierBonus(rawSaves, rawSkillsMap, skillDisplayNames, tierData.bonus);
                }
            } else if (tierData.skill?.name) {
                // Unreached higher-tier skills of active class should not linger if rolled back.
                const key = normalizeSkillKey(tierData.skill.name);
                if (!activeNameSet.has(key) && !shelvedSet.has(key)) {
                    shelvedSet.add(key);
                    shelvedList.push(tierData.skill.name);
                }
            }
        }
    }

    // 2. Permanent Mastered Capstones & bounded permanent bonuses from history.
    const masteredClasses = [];
    const suppressedClasses = [];
    const historyEntries = Object.values(state.history || {});

    for (const hist of historyEntries) {
        if (!hist?.classId) continue;
        const card = registry ? (findSkillClass(registry, hist.classId) || findSkillClass(registry, hist.name)) : null;
        const isActive = hist.classId === activeId;
        const isMastered = hist.mastered === true || hist.capstoneUnlocked === true;

        if (hist.suppressed === true && !isActive) {
            suppressedClasses.push({
                classId: hist.classId,
                name: hist.name,
                mastered: isMastered,
                suppressedBy: hist.suppressedBy || '',
            });
            // All skills of a suppressed past class (including capstone) are temporarily shelved.
            if (card?.unlocks) {
                for (const tierId of CLASS_MASTERY_TIER_IDS) {
                    const sk = card.unlocks[tierId]?.skill;
                    if (sk?.name) {
                        const key = normalizeSkillKey(sk.name);
                        if (!activeNameSet.has(key) && !shelvedSet.has(key)) {
                            shelvedSet.add(key);
                            shelvedList.push(sk.name);
                        }
                    }
                }
            }
            continue;
        }

        if (isMastered) {
            const capstoneSkill = card?.unlocks?.mastered?.skill || null;
            masteredClasses.push({
                classId: hist.classId,
                name: hist.name,
                capstoneName: capstoneSkill?.name || '',
                suppressed: false,
            });
            if (capstoneSkill?.name) {
                const tagged = {
                    ...cloneJson(capstoneSkill),
                    sourceClassId: card.id,
                    sourceClassName: card.name,
                    tier: 'mastered',
                    isCapstone: true,
                    permanent: true,
                };
                capstoneSkills.push(tagged);
                const key = normalizeSkillKey(tagged.name);
                if (!activeNameSet.has(key)) {
                    activeNameSet.add(key);
                    allSkills.push(tagged);
                }
            }
            // Permanently retain tier bonuses from mastered non-active classes (active already counted above).
            if (!isActive && card?.unlocks) {
                for (const tierId of CLASS_MASTERY_TIER_IDS) {
                    const tierData = card.unlocks[tierId];
                    if (tierData?.bonus) {
                        addTierBonus(rawSaves, rawSkillsMap, skillDisplayNames, tierData.bonus);
                    }
                }
            }
        }

        // Shelve unmastered tier skills (novice..expert) of non-active classes.
        if (!isActive && card?.unlocks) {
            for (const tierId of ['novice', 'apprentice', 'adept', 'expert']) {
                const sk = card.unlocks[tierId]?.skill;
                if (sk?.name) {
                    const key = normalizeSkillKey(sk.name);
                    if (!activeNameSet.has(key) && !shelvedSet.has(key)) {
                        shelvedSet.add(key);
                        shelvedList.push(sk.name);
                    }
                }
            }
            // If non-active class is NOT mastered, also shelve its mastered skill if somehow present.
            if (!isMastered && card.unlocks.mastered?.skill?.name) {
                const key = normalizeSkillKey(card.unlocks.mastered.skill.name);
                if (!activeNameSet.has(key) && !shelvedSet.has(key)) {
                    shelvedSet.add(key);
                    shelvedList.push(card.unlocks.mastered.skill.name);
                }
            }
        }
    }

    // 2b. Optional Race, Awakened Bloodline, and Transformation Form integration.
    let raceLoadout = null;
    if (options?.racesEnabled !== false && (state.raceId || state.raceName || state.activeFormId || state.activeFormName)) {
        raceLoadout = computeCharacterRaceAndFormLoadout(state, registry, { level: options?.level });

        // Combine racial bonuses into rawSaves and rawSkillsMap BEFORE bounded clamping.
        if (raceLoadout?.bonuses?.saves) {
            for (const saveKey of ['fort', 'ref', 'will']) {
                const val = Number(raceLoadout.bonuses.saves[saveKey]) || 0;
                if (val > 0) rawSaves[saveKey] += val;
            }
        }
        if (raceLoadout?.bonuses?.skills && typeof raceLoadout.bonuses.skills === 'object') {
            for (const [skillName, rawVal] of Object.entries(raceLoadout.bonuses.skills)) {
                const val = Number(rawVal) || 0;
                if (val <= 0) continue;
                const norm = normalizeSkillKey(skillName);
                if (!norm) continue;
                if (!skillDisplayNames.has(norm)) skillDisplayNames.set(norm, cleanStr(skillName, 60));
                rawSkillsMap.set(norm, (rawSkillsMap.get(norm) || 0) + val);
            }
        }

        if (raceLoadout.formReplacesSkills === true && raceLoadout.activeForm) {
            // Full-Shift Form: temporarily move normal class skills, capstones, and racial skills
            // into shelvedList (except any skill explicitly granted by the active form),
            // and replace allSkills with raceLoadout.formSkills.
            for (const sk of allSkills) {
                if (!sk?.name) continue;
                const key = normalizeSkillKey(sk.name);
                if (key && !shelvedSet.has(key)) {
                    shelvedSet.add(key);
                    shelvedList.push(sk.name);
                }
            }
            for (const sk of (raceLoadout.innateSkills || [])) {
                if (!sk?.name) continue;
                const key = normalizeSkillKey(sk.name);
                if (key && !shelvedSet.has(key)) {
                    shelvedSet.add(key);
                    shelvedList.push(sk.name);
                }
            }
            if (raceLoadout.awakenedActive && raceLoadout.awakenedSkill?.name) {
                const key = normalizeSkillKey(raceLoadout.awakenedSkill.name);
                if (key && !shelvedSet.has(key)) {
                    shelvedSet.add(key);
                    shelvedList.push(raceLoadout.awakenedSkill.name);
                }
            }
            for (const shelvedName of (raceLoadout.shelvedRaceAndFormSkills || [])) {
                const key = normalizeSkillKey(shelvedName);
                if (key && !shelvedSet.has(key)) {
                    shelvedSet.add(key);
                    shelvedList.push(shelvedName);
                }
            }

            activeNameSet.clear();
            allSkills.length = 0;
            for (const sk of (raceLoadout.formSkills || [])) {
                if (!sk?.name) continue;
                const key = normalizeSkillKey(sk.name);
                if (key && !activeNameSet.has(key)) {
                    activeNameSet.add(key);
                    allSkills.push(sk);
                }
            }
        } else {
            // Normal or Additive Aspect Form: append race & form skills and shelve inactive ones.
            for (const sk of (raceLoadout.allRaceAndFormSkills || [])) {
                if (!sk?.name) continue;
                const key = normalizeSkillKey(sk.name);
                if (key && !activeNameSet.has(key)) {
                    activeNameSet.add(key);
                    allSkills.push(sk);
                }
            }
            for (const shelvedName of (raceLoadout.shelvedRaceAndFormSkills || [])) {
                const key = normalizeSkillKey(shelvedName);
                if (key && !activeNameSet.has(key) && !shelvedSet.has(key)) {
                    shelvedSet.add(key);
                    shelvedList.push(shelvedName);
                }
            }
        }
    }

    // Remove any skill from shelvedList that ended up granted by another active/mastered source.
    const finalShelved = shelvedList.filter(name => !activeNameSet.has(normalizeSkillKey(name)));

    // 3. Apply bounded accuracy caps: <= +2 per save, <= +3 per skill.
    const boundedSaves = {
        fort: Math.min(CLASS_MAX_CUMULATIVE_SAVE_BONUS, rawSaves.fort),
        ref: Math.min(CLASS_MAX_CUMULATIVE_SAVE_BONUS, rawSaves.ref),
        will: Math.min(CLASS_MAX_CUMULATIVE_SAVE_BONUS, rawSaves.will),
    };
    const boundedSkills = {};
    const rawSkillsObj = {};
    for (const [normKey, sum] of rawSkillsMap.entries()) {
        const displayName = skillDisplayNames.get(normKey) || normKey;
        rawSkillsObj[displayName] = sum;
        boundedSkills[displayName] = Math.min(CLASS_MAX_CUMULATIVE_SKILL_BONUS, sum);
    }

    const raceSkills = raceLoadout
        ? [
            ...(raceLoadout.innateSkills || []),
            ...(raceLoadout.awakenedActive && raceLoadout.awakenedSkill ? [raceLoadout.awakenedSkill] : []),
        ]
        : [];

    return {
        activeClass: activeCard ? cloneJson(activeCard) : (activeId ? { id: activeId, name: activeName } : null),
        activeSkills,
        capstoneSkills,
        allSkills,
        shelvedSkills: finalShelved,
        bonuses: {
            saves: boundedSaves,
            skills: boundedSkills,
        },
        rawBonuses: {
            saves: { ...rawSaves },
            skills: rawSkillsObj,
        },
        progression: activeCard?.progression ? cloneJson(activeCard.progression) : null,
        masteredClasses,
        suppressedClasses,
        raceSkills,
        awakenedSkill: raceLoadout?.awakenedActive ? raceLoadout.awakenedSkill : null,
        formSkills: raceLoadout ? (raceLoadout.formSkills || []) : [],
        activeRace: raceLoadout ? raceLoadout.raceCard : null,
        activeForm: raceLoadout ? raceLoadout.activeForm : null,
        formReplacesSkills: raceLoadout ? raceLoadout.formReplacesSkills === true : false,
    };
}

/**
 * Sync the active class's unlocked skills and permanent Mastered Capstones
 * (plus active Race, Awakened Bloodline, and Transformation Form skills when
 * enabled) into `registry.skills` with character/class/race/form owners, while
 * detaching character ownership from shelved skills so Tactical & Traditional
 * combat pick up the exact current loadout automatically.
 *
 * @param {Record<string, any>} settings
 * @param {object} state
 * @param {string} [ownerName]
 * @param {{ level?: number, racesEnabled?: boolean }} [options]
 * @returns {{ synced: number, shelved: number, loadout: object }}
 */
export function syncClassLoadoutToRegistry(settings, state, ownerName = 'Player', options = {}) {
    const registry = ensureSkillRegistry(settings);
    const racesEnabled = options.racesEnabled ?? (settings?.classSystemRacesEnabled === true);
    const loadout = computeActiveClassLoadout(state, registry, {
        level: options.level,
        racesEnabled,
    });
    const cleanOwner = cleanStr(ownerName, 80) || 'Player';
    const ownerKey = normalizeSkillKey(cleanOwner);

    if (racesEnabled && state?.raceName) {
        registerRaceDraftInRegistry(registry, state.raceId, state.raceName, {
            ownerName: cleanOwner,
            kind: state.raceHistory?.[state.raceId]?.kind || 'base',
            source: options.raceSource || 'memo',
        });
    }

    let synced = 0;
    for (const skill of loadout.allSkills) {
        const owners = [
            { type: 'character', name: cleanOwner },
            ...(skill.sourceClassName ? [{ type: 'class', name: skill.sourceClassName }] : []),
            ...(skill.sourceRaceName ? [{ type: 'race', name: skill.sourceRaceName }] : []),
            ...(skill.sourceFormName ? [{ type: 'form', name: skill.sourceFormName }] : []),
        ];
        const raw = {
            ...cloneJson(skill),
            source: skill.source && skill.source !== 'inferred' ? skill.source : 'compiler',
            status: skill.mechanics?.effectTemplate?.length ? 'resolved' : 'confirmed',
            owners,
        };
        const res = upsertSkillRegistryEntry(registry, raw, { force: false });
        if (res.entry) synced += 1;
    }

    let shelved = 0;
    for (const shelvedName of loadout.shelvedSkills) {
        const entry = findSkillRegistryEntry(registry, shelvedName, { ownerName: cleanOwner });
        if (!entry || !Array.isArray(entry.owners)) continue;
        const before = entry.owners.length;
        entry.owners = entry.owners.filter(owner => !(owner.type === 'character' && normalizeSkillKey(owner.name) === ownerKey));
        if (entry.owners.length !== before) shelved += 1;
    }

    if (synced > 0 || shelved > 0) {
        registry.updatedAt = Date.now();
    }

    return { synced, shelved, loadout };
}

function findRosterEntryReadonly(state, nameOrId) {
    const roster = state?.roster;
    if (!roster || typeof roster !== 'object') return null;
    const cleanName = sanitizeClassDisplayName(nameOrId, 80) || cleanStr(nameOrId, 80);
    const id = slugifySkill(cleanName, '');
    const key = normalizeSkillKey(cleanName);
    if (!id && !key) return null;
    for (const bucket of ['promotions', 'hybrids', 'discoverables']) {
        const list = Array.isArray(roster[bucket]) ? roster[bucket] : [];
        const found = list.find(item =>
            item && (
                (id && item.classId === id)
                || (key && normalizeSkillKey(item.name) === key)
                || areClassNamesEquivalent(item.name || item.classId, cleanName)
            ),
        );
        if (found) return { bucket, item: found };
    }
    return null;
}

function matchesClassRef(ref, classId, className) {
    const refId = slugifySkill(ref, '');
    const refKey = normalizeSkillKey(ref);
    if (classId && refId && refId === classId) return true;
    const nameKey = normalizeSkillKey(className);
    if (nameKey && refKey && refKey === nameKey) return true;
    if (className && areClassNamesEquivalent(ref, className)) return true;
    if (classId && areClassNamesEquivalent(ref, classId)) return true;
    return false;
}

/**
 * Purely evaluate whether transitioning to `target` is mechanically and
 * situationally eligible, returning structured lock reasons, soft warnings,
 * sandbox bypass state, forced-arc escape hybrid status, and reclaim-seal flags.
 *
 * @param {object} state
 * @param {{ kind?: 'promotion'|'hybrid'|'discoverable'|'reequip'|'reclaim'|'change', classId?: string, className?: string, status?: string, condition?: string, parents?: string[], reason?: string }} [target]
 * @param {{ settings?: object, inCombat?: boolean, sandboxBypass?: boolean, registry?: object, level?: number, chatId?: string }} [context]
 * @returns {{ allowed: boolean, locked: boolean, bypassActive: boolean, softWarning: string, reasons: string[], missingSummary: string, isForcedEscapeHybrid: boolean, isSealedClass: boolean, isReclaimReady: boolean }}
 */
export function evaluateClassTransitionEligibility(state, target = {}, context = {}) {
    const settings = context?.settings && typeof context.settings === 'object' ? context.settings : null;
    const registry = context?.registry || settings?.skillRegistry || null;
    const sandboxBypass = context?.sandboxBypass === true || settings?.classSystemSandboxBypass === true;

    let inCombat = false;
    if (typeof context?.inCombat === 'boolean') {
        inCombat = context.inCombat;
    } else if (settings) {
        const chatId = context?.chatId || state?.chatId || '';
        if (chatId && (
            settings.tacticalCombatByChat?.[chatId]?.status === 'active'
            || settings.traditionalCombatByChat?.[chatId]?.status === 'active'
        )) {
            inCombat = true;
        } else if (typeof settings.currentMemo === 'string' && settings.currentMemo) {
            const combatMatch = settings.currentMemo.match(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/i);
            if (combatMatch) {
                const blockBody = combatMatch[1] || '';
                if (!/END_COMBAT/i.test(blockBody) && !/COMBAT\s+STATE:\s*DORMANT/i.test(blockBody)) {
                    inCombat = true;
                }
            }
        }
    }

    const className = sanitizeClassDisplayName(target?.className || '', 80) || cleanStr(target?.className || '', 80);
    const classId = slugifySkill(target?.classId || className, '');
    const rosterHit = state ? findRosterEntryReadonly(state, className || classId) : null;
    const rosterEntry = rosterHit?.item || null;
    const targetHist = state ? (findHistoryEntry(state, classId) || findHistoryEntry(state, className)) : null;
    const registryCard = registry && (classId || className)
        ? (findSkillClass(registry, classId) || findSkillClass(registry, className))
        : null;

    const kind = String(
        target?.kind
        || (rosterHit?.bucket === 'promotions' ? 'promotion'
            : rosterHit?.bucket === 'hybrids' ? 'hybrid'
                : rosterHit?.bucket === 'discoverables' ? 'discoverable'
                    : 'change'),
    ).trim().toLowerCase();

    const status = target?.status !== undefined && target?.status !== ''
        ? String(target.status).trim().toLowerCase()
        : String(rosterEntry?.status || 'available').trim().toLowerCase();
    const condition = target?.condition !== undefined
        ? cleanStr(target.condition, 240)
        : cleanStr(rosterEntry?.condition || '', 240);
    const reason = target?.reason !== undefined
        ? cleanStr(target.reason, 240)
        : cleanStr(rosterEntry?.reason || '', 240);

    let parents = [];
    if (Array.isArray(target?.parents) && target.parents.length) {
        parents = target.parents.map(p => cleanStr(p, 80)).filter(Boolean);
    } else if (Array.isArray(rosterEntry?.parents) && rosterEntry.parents.length) {
        parents = rosterEntry.parents.map(p => cleanStr(p, 80)).filter(Boolean);
    } else if (Array.isArray(registryCard?.parents) && registryCard.parents.length) {
        parents = registryCard.parents.map(p => cleanStr(p, 80)).filter(Boolean);
    }

    const targetKey = normalizeSkillKey(className || classId);
    const ambition = state?.ambition || null;
    const isPinnedAmbition = Boolean(
        ambition
        && ((classId && ambition.targetClassId === classId)
            || (targetHist?.classId && ambition.targetClassId === targetHist.classId)
            || (targetKey && normalizeSkillKey(ambition.targetName) === targetKey)
            || areClassNamesEquivalent(ambition.targetName, className || classId)),
    );
    const ambitionSteps = Array.isArray(ambition?.steps) ? ambition.steps : [];
    const doneCount = ambitionSteps.filter(s => s?.done).length;
    const totalCount = ambitionSteps.length;

    const forcedArc = state?.forcedArc || null;
    const forcedId = forcedArc ? slugifySkill(forcedArc.classId || forcedArc.className, '') : '';
    const forcedName = forcedArc?.className || '';
    const priorId = forcedArc ? slugifySkill(forcedArc.priorClassId || forcedArc.priorClassName, '') : '';
    const priorName = forcedArc?.priorClassName || '';
    const historyEntries = Object.values(state?.history || {}).filter(Boolean);

    const isForcedEscapeHybrid = Boolean(
        forcedArc?.className
        && kind === 'hybrid'
        && parents.some(p => matchesClassRef(p, forcedId, forcedName))
        && (
            ((priorId || priorName) && parents.some(p => matchesClassRef(p, priorId, priorName)))
            || parents.some(p =>
                !matchesClassRef(p, forcedId, forcedName)
                && historyEntries.some(h =>
                    !matchesClassRef(h.name || h.classId, forcedId, forcedName)
                    && matchesClassRef(p, h.classId, h.name),
                ),
            )
        ),
    );

    const isSealedClass = Boolean(targetHist?.reclaimLocked === true);
    const isReclaimReady = Boolean(
        isSealedClass
        && (targetHist.reclaimUnlocked === true || (isPinnedAmbition && ambition?.status === 'ready')),
    );

    const reasons = [];
    let softWarning = '';

    // Situational locks
    if (inCombat) {
        reasons.push('Unavailable during active combat');
    }
    if (forcedArc?.className && !isForcedEscapeHybrid && !isReclaimReady) {
        reasons.push(
            isSealedClass
                ? `Locked by Forced Arc (${forcedArc.className}) — reclaim in story, Pin Reclaim Ambition, or hybridize`
                : `Locked by Forced Arc (${forcedArc.className}) — resolve in story or hybridize`,
        );
    }

    // Persistent seal lock on original class(es) overwritten by a forced class change
    if (isSealedClass && !isReclaimReady) {
        const sealedByHist = targetHist?.reclaimSealedBy ? state?.history?.[targetHist.reclaimSealedBy] : null;
        const sealedByLabel = sealedByHist?.name || targetHist?.reclaimSealedBy || '';
        if (isPinnedAmbition) {
            reasons.push(`Reclaim Ambition incomplete (${doneCount}/${totalCount})`);
        } else {
            reasons.push(
                sealedByLabel
                    ? `Sealed by forced change (${sealedByLabel}) — Pin Reclaim Ambition or unlock in story`
                    : 'Sealed by forced change — Pin Reclaim Ambition or unlock in story',
            );
        }
    }

    // Status lock
    if (status === 'lost') {
        reasons.push(reason ? `Path lost: ${reason}` : 'Path lost');
    }

    // Category gates
    if (kind === 'promotion') {
        const currentMastery = masteryForClass(state, state?.activeClassId);
        const currentMastered = currentMastery >= 100 || state?.history?.[state?.activeClassId]?.mastered === true;
        if (!currentMastered) {
            reasons.push(`Needs Mastery 100/100 (currently ${currentMastery}/100)`);
        }
        if (isPinnedAmbition && ambition.status !== 'ready' && status !== 'ready') {
            reasons.push(`Ambition incomplete (${doneCount}/${totalCount})`);
        } else if (!isPinnedAmbition && status !== 'ready' && condition) {
            softWarning = condition;
        }
    } else if (kind === 'hybrid') {
        if (status !== 'ready') {
            const hasAdeptParent = parents.some(parentName => {
                const pId = slugifySkill(parentName, '');
                if (pId && masteryForClass(state, pId) >= 50) return true;
                return historyEntries.some(h =>
                    matchesClassRef(parentName, h.classId, h.name)
                    && (h.mastered ? 100 : (Number(h.mastery) || 0)) >= 50,
                );
            });
            if (!hasAdeptParent) {
                reasons.push(`Needs Adept mastery (50/100) in ${parents[0] || 'a parent class'}`);
            }

            if (parents.length >= 2) {
                const rosterDiscoverables = Array.isArray(state?.roster?.discoverables) ? state.roster.discoverables : [];
                const rosterPromotions = Array.isArray(state?.roster?.promotions) ? state.roster.promotions : [];
                for (const parentName of parents) {
                    const isActive = Boolean(
                        (state?.activeClassId || state?.activeClassName)
                        && matchesClassRef(parentName, state.activeClassId, state.activeClassName),
                    );
                    const inHistory = historyEntries.some(h => matchesClassRef(parentName, h.classId, h.name));
                    const isForced = Boolean(
                        forcedArc?.classId
                        && matchesClassRef(parentName, forcedArc.classId, forcedArc.className),
                    );
                    const inRoster = [...rosterDiscoverables, ...rosterPromotions].some(item =>
                        item && item.status !== 'lost' && matchesClassRef(parentName, item.classId, item.name),
                    );
                    if (!isActive && !inHistory && !isForced && !inRoster) {
                        reasons.push(`Needs history or exposure to ${parentName}`);
                    }
                }
            }
        }
        if (isPinnedAmbition && ambition.status !== 'ready' && status !== 'ready') {
            reasons.push(`Ambition incomplete (${doneCount}/${totalCount})`);
        } else if (!isPinnedAmbition && status !== 'ready' && condition) {
            softWarning = condition;
        }
    } else if (kind === 'discoverable' || kind === 'change') {
        if (condition && status !== 'ready' && !(isPinnedAmbition && ambition.status === 'ready')) {
            if (isPinnedAmbition) {
                reasons.push(`Ambition incomplete (${doneCount}/${totalCount})`);
            } else {
                reasons.push('Pin Ambition or unlock in story');
            }
        }
    }
    // 'reequip' / 'reclaim': no extra mastery gate beyond situational combat, Forced Arc, and persistent reclaim-seal locks above.

    const hasHardReasons = reasons.length > 0;
    const bypassActive = sandboxBypass && (hasHardReasons || Boolean(softWarning));
    const allowed = !hasHardReasons || sandboxBypass;
    const locked = !allowed;
    const missingSummary = reasons[0] || '';

    return {
        allowed,
        locked,
        bypassActive,
        softWarning: sandboxBypass ? '' : softWarning,
        reasons,
        missingSummary,
        isForcedEscapeHybrid,
        isSealedClass,
        isReclaimReady,
    };
}

