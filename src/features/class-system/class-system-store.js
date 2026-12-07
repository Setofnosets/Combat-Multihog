/**
 * class-system-store.js — pure per-chat state creation, normalization,
 * persistence over `settings.classSystemByChat[chatId]`, and message-index
 * snapshot rollback for swipe/edit recovery.
 */

import {
    CLASS_AMBITION_MAX_GENERAL_HOOKS,
    CLASS_AMBITION_MAX_HOOKS_PER_STEP,
    CLASS_KINDS,
    CLASS_SYSTEM_BY_CHAT_KEY,
    CLASS_SYSTEM_MAX_APPLIED_KEYS,
    CLASS_SYSTEM_MAX_COMPANIONS,
    CLASS_SYSTEM_MAX_RECENT_EVENTS,
    CLASS_SYSTEM_MAX_SNAPSHOTS,
    CLASS_SYSTEM_VERSION,
    RACE_KINDS,
    areClassNamesEquivalent,
    getMasteryTier,
    sanitizeClassDisplayName,
} from './class-system-constants.js';
import { slugifySkill } from '../skill-registry/skill-registry.js';

const CLASS_KIND_SET = new Set(CLASS_KINDS);
const RACE_KIND_SET = new Set(RACE_KINDS);
const ROSTER_STATUS_SET = new Set(['available', 'ready', 'locked', 'formed', 'lost']);
const EVOLUTION_STATUS_SET = new Set(['available', 'ready', 'lost']);
const TRANSFORM_STATUS_SET = new Set(['available', 'ready', 'unlocked', 'lost']);
const AMBITION_STATUS_SET = new Set(['active', 'ready', 'blocked']);
const AMBITION_KIND_SET = new Set([
    'promotion',
    'hybrid',
    'discoverable',
    'reclaim',
    'evolution',
    'transformation',
    'reclaim_race',
    'custom',
]);
const HOOK_STATUS_SET = new Set(['active', 'resolved', 'closed']);
const COMPANION_ROLE_SET = new Set(['party', 'benched', 'npc']);

function cloneJson(value) {
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
}

function cleanStr(value, max = 240) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function clampInt(value, min, max, fallback = 0) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function normalizeHistoryEntry(raw, fallbackId = '') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rawName = cleanStr(raw.name || fallbackId, 80);
    const name = sanitizeClassDisplayName(rawName, 80) || rawName;
    const classId = slugifySkill(raw.classId || fallbackId || name, '');
    if (!classId) return null;
    const mastery = clampInt(raw.mastery, 0, 100, 0);
    const mastered = raw.mastered === true || mastery >= 100;
    const kindRaw = cleanStr(raw.kind, 20).toLowerCase();
    const reclaimLocked = raw.reclaimLocked === true;
    return {
        classId,
        name: name || classId,
        mastery: mastered ? 100 : mastery,
        mastered,
        masteredAt: mastered ? clampInt(raw.masteredAt, 0, Number.MAX_SAFE_INTEGER, 0) : 0,
        capstoneUnlocked: raw.capstoneUnlocked === true || mastered,
        suppressed: raw.suppressed === true,
        suppressedBy: raw.suppressed === true ? slugifySkill(raw.suppressedBy || '', '') : '',
        reclaimLocked,
        reclaimSealedBy: reclaimLocked ? slugifySkill(raw.reclaimSealedBy || '', '') : '',
        reclaimReason: reclaimLocked ? cleanStr(raw.reclaimReason, 240) : '',
        reclaimUnlocked: reclaimLocked && raw.reclaimUnlocked === true,
        kind: CLASS_KIND_SET.has(kindRaw) ? kindRaw : 'base',
        lastActiveAt: clampInt(raw.lastActiveAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

function normalizeRosterItem(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rawName = cleanStr(raw.name, 80);
    const name = sanitizeClassDisplayName(rawName, 80) || rawName;
    if (!name) return null;
    const rawClassId = raw.classId ? slugifySkill(raw.classId, '') : '';
    const rawNameSlug = slugifySkill(rawName, '');
    const cleanSlug = slugifySkill(name, 'class');
    const classId = (!rawClassId || rawClassId === rawNameSlug)
        ? cleanSlug
        : slugifySkill(sanitizeClassDisplayName(raw.classId, 80) || raw.classId, 'class');
    const statusRaw = cleanStr(raw.status, 20).toLowerCase();
    const parents = Array.isArray(raw.parents)
        ? [...new Set(raw.parents.map(p => sanitizeClassDisplayName(p, 80) || cleanStr(p, 80)).filter(Boolean))].slice(0, 6)
        : [];
    return {
        id: classId,
        name,
        classId,
        condition: cleanStr(raw.condition, 240),
        parents,
        status: ROSTER_STATUS_SET.has(statusRaw) ? statusRaw : 'available',
        gmReady: raw.gmReady === true,
        reason: cleanStr(raw.reason, 240),
        fromClassId: raw.fromClassId ? slugifySkill(raw.fromClassId, '') : '',
        addedAt: clampInt(raw.addedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

function mergeDuplicateRosterItem(existing, incoming) {
    if (!existing || !incoming) return existing;
    const incomingNewer = (Number(incoming.addedAt) || 0) >= (Number(existing.addedAt) || 0);
    if (incoming.condition && (incomingNewer || !existing.condition)) {
        existing.condition = incoming.condition;
    }
    if (!existing.parents.length && incoming.parents.length) {
        existing.parents = [...incoming.parents];
    }
    if (incoming.gmReady === true) {
        existing.gmReady = true;
    }
    if (incoming.status === 'ready' || existing.gmReady) {
        if (!(incoming.status === 'lost' && incomingNewer && !incoming.gmReady)) {
            existing.status = 'ready';
        }
    } else if (existing.status === 'lost' && incoming.status === 'available' && incomingNewer) {
        existing.status = 'available';
        existing.reason = incoming.reason || '';
    } else if (incoming.status === 'lost' && incomingNewer) {
        existing.status = 'lost';
        if (incoming.reason) existing.reason = incoming.reason;
    }
    if (incoming.reason && (incomingNewer || !existing.reason)) {
        existing.reason = incoming.reason;
    }
    if (!existing.fromClassId && incoming.fromClassId) {
        existing.fromClassId = incoming.fromClassId;
    }
    if (incoming.addedAt > existing.addedAt) {
        existing.addedAt = incoming.addedAt;
    }
    return existing;
}

function isSameRosterClass(a, b) {
    if (!a || !b) return false;
    if (a.classId && b.classId && a.classId === b.classId) return true;
    return areClassNamesEquivalent(a.name || a.classId, b.name || b.classId);
}

function matchesActiveClass(item, activeClassId, activeClassName) {
    if (!item) return false;
    if (activeClassId && item.classId === activeClassId) return true;
    if (activeClassName && areClassNamesEquivalent(item.name || item.classId, activeClassName)) return true;
    if (activeClassId && areClassNamesEquivalent(item.name || item.classId, activeClassId)) return true;
    return false;
}

function normalizeRosterBuckets(rawRoster, activeClassId = '', activeClassName = '') {
    const src = rawRoster && typeof rawRoster === 'object' ? rawRoster : {};
    const out = { promotions: [], hybrids: [], discoverables: [] };
    const accepted = [];

    for (const bucket of ['promotions', 'hybrids', 'discoverables']) {
        const list = Array.isArray(src[bucket]) ? src[bucket] : [];
        for (const raw of list) {
            const item = normalizeRosterItem(raw);
            if (!item) continue;
            if (matchesActiveClass(item, activeClassId, activeClassName)) continue;

            const duplicate = accepted.find(existing => isSameRosterClass(existing, item));
            if (duplicate) {
                mergeDuplicateRosterItem(duplicate, item);
                continue;
            }
            if (out[bucket].length >= 24) continue;
            out[bucket].push(item);
            accepted.push(item);
        }
    }

    return out;
}

export function normalizeAmbitionHook(raw, index = 0) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const summary = cleanStr(raw.summary || raw.text, 240);
    if (!summary) return null;
    const id = cleanStr(raw.id, 60) || cleanStr(`hook-${index + 1}`, 60);
    const statusRaw = cleanStr(raw.status, 20).toLowerCase();
    return {
        id,
        summary,
        status: HOOK_STATUS_SET.has(statusRaw) ? statusRaw : 'active',
        plantedAt: clampInt(raw.plantedAt, 0, Number.MAX_SAFE_INTEGER, 0),
        updatedAt: clampInt(raw.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0),
        closedReason: cleanStr(raw.closedReason, 200),
    };
}

function normalizeAmbitionHookList(rawHooks, maxTotal) {
    if (!Array.isArray(rawHooks)) return [];
    const deduped = [];
    const byId = new Map();
    const bySummary = new Map();

    for (let i = 0; i < rawHooks.length; i += 1) {
        const hook = normalizeAmbitionHook(rawHooks[i], i);
        if (!hook) continue;
        const idKey = hook.id.toLowerCase();
        const summaryKey = hook.summary.toLowerCase();
        const existingIdx = byId.has(idKey)
            ? byId.get(idKey)
            : (bySummary.has(summaryKey) ? bySummary.get(summaryKey) : -1);

        if (existingIdx >= 0) {
            const prev = deduped[existingIdx];
            const prevTime = Math.max(prev.updatedAt || 0, prev.plantedAt || 0);
            const nextTime = Math.max(hook.updatedAt || 0, hook.plantedAt || 0);
            if (nextTime > prevTime || (nextTime === prevTime && hook.status !== 'active' && prev.status === 'active')) {
                deduped[existingIdx] = hook;
                byId.set(hook.id.toLowerCase(), existingIdx);
                bySummary.set(hook.summary.toLowerCase(), existingIdx);
            }
            continue;
        }

        const idx = deduped.length;
        deduped.push(hook);
        byId.set(idKey, idx);
        bySummary.set(summaryKey, idx);
    }

    if (deduped.length <= maxTotal) return deduped;

    const indexed = deduped.map((hook, idx) => ({
        hook,
        idx,
        recency: Math.max(hook.updatedAt || 0, hook.plantedAt || 0),
    }));
    const active = indexed.filter(entry => entry.hook.status === 'active');
    const closed = indexed.filter(entry => entry.hook.status !== 'active');

    const byRecencyDesc = (a, b) => (b.recency - a.recency) || (b.idx - a.idx);
    const kept = new Set();

    if (active.length >= maxTotal) {
        active.sort(byRecencyDesc);
        for (const entry of active.slice(0, maxTotal)) {
            kept.add(entry.idx);
        }
    } else {
        for (const entry of active) {
            kept.add(entry.idx);
        }
        const remaining = maxTotal - active.length;
        closed.sort(byRecencyDesc);
        for (const entry of closed.slice(0, remaining)) {
            kept.add(entry.idx);
        }
    }

    return deduped.filter((_, idx) => kept.has(idx));
}

function normalizeAmbitionStep(raw, index = 0) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const label = cleanStr(raw.label, 240);
    if (!label) return null;
    const type = cleanStr(raw.type, 20).toLowerCase() === 'mechanical' ? 'mechanical' : 'narrative';
    const rule = type === 'mechanical' && raw.rule && typeof raw.rule === 'object' && !Array.isArray(raw.rule)
        ? cloneJson(raw.rule)
        : null;
    return {
        id: cleanStr(raw.id || `step-${index + 1}`, 60),
        label,
        type,
        done: raw.done === true,
        rule,
        completedNote: cleanStr(raw.completedNote, 200),
        hooks: normalizeAmbitionHookList(raw.hooks, CLASS_AMBITION_MAX_HOOKS_PER_STEP * 3),
    };
}

function normalizeAmbition(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const targetName = cleanStr(raw.targetName || raw.name, 80);
    if (!targetName) return null;
    const kindRaw = cleanStr(raw.kind, 20).toLowerCase();
    const statusRaw = cleanStr(raw.status, 20).toLowerCase();
    const steps = (Array.isArray(raw.steps) ? raw.steps : [])
        .map((step, idx) => normalizeAmbitionStep(step, idx))
        .filter(Boolean)
        .slice(0, 6);
    return {
        targetName,
        targetClassId: slugifySkill(raw.targetClassId || raw.targetRaceId || targetName, 'class'),
        kind: AMBITION_KIND_SET.has(kindRaw) ? kindRaw : 'custom',
        steps,
        hooks: normalizeAmbitionHookList(raw.hooks, CLASS_AMBITION_MAX_GENERAL_HOOKS * 3),
        status: AMBITION_STATUS_SET.has(statusRaw) ? statusRaw : 'active',
        blockedReason: cleanStr(raw.blockedReason, 240),
        setAt: clampInt(raw.setAt, 0, Number.MAX_SAFE_INTEGER, 0),
        updatedAt: clampInt(raw.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

function normalizeForcedArc(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const className = cleanStr(raw.className, 80);
    const classId = slugifySkill(raw.classId || className, '');
    if (!classId) return null;
    return {
        classId,
        className: className || classId,
        priorClassId: raw.priorClassId ? slugifySkill(raw.priorClassId, '') : '',
        priorClassName: cleanStr(raw.priorClassName, 80),
        cause: cleanStr(raw.cause, 240),
        suppressPriorTraits: raw.suppressPriorTraits === true,
        startedAt: clampInt(raw.startedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

export function normalizeRaceHistoryEntry(raw, fallbackId = '') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rawName = cleanStr(raw.name || fallbackId, 80);
    const name = sanitizeClassDisplayName(rawName, 80) || rawName;
    const raceId = slugifySkill(raw.raceId || fallbackId || name, '');
    if (!raceId) return null;
    const kindRaw = cleanStr(raw.kind, 20).toLowerCase();
    const reclaimLocked = raw.reclaimLocked === true;
    return {
        raceId,
        name: name || raceId,
        kind: RACE_KIND_SET.has(kindRaw) ? kindRaw : 'base',
        awakened: raw.awakened === true,
        reclaimLocked,
        reclaimSealedBy: reclaimLocked ? slugifySkill(raw.reclaimSealedBy || '', '') : '',
        reclaimReason: reclaimLocked ? cleanStr(raw.reclaimReason, 240) : '',
        reclaimUnlocked: reclaimLocked && raw.reclaimUnlocked === true,
        lastActiveAt: clampInt(raw.lastActiveAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

export function normalizeForcedRaceArc(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rawRaceName = cleanStr(raw.raceName || raw.name, 80);
    const raceName = sanitizeClassDisplayName(rawRaceName, 80) || rawRaceName;
    const raceId = slugifySkill(raw.raceId || raceName, '');
    if (!raceId) return null;
    const rawPriorName = cleanStr(raw.priorRaceName, 80);
    const priorRaceName = sanitizeClassDisplayName(rawPriorName, 80) || rawPriorName;
    return {
        raceId,
        raceName: raceName || raceId,
        priorRaceId: slugifySkill(raw.priorRaceId || priorRaceName, ''),
        priorRaceName,
        cause: cleanStr(raw.cause, 240),
        startedAt: clampInt(raw.startedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

export function normalizeEvolutionRosterItem(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rawName = cleanStr(raw.name, 80);
    const name = sanitizeClassDisplayName(rawName, 80) || rawName;
    if (!name) return null;
    const rawIdSource = raw.raceId || raw.id || '';
    const rawRaceId = rawIdSource ? slugifySkill(rawIdSource, '') : '';
    const rawNameSlug = slugifySkill(rawName, '');
    const cleanSlug = slugifySkill(name, 'race');
    const raceId = (!rawRaceId || rawRaceId === rawNameSlug)
        ? cleanSlug
        : slugifySkill(sanitizeClassDisplayName(rawIdSource, 80) || rawIdSource, 'race');
    const statusRaw = cleanStr(raw.status, 20).toLowerCase();
    const parents = Array.isArray(raw.parents)
        ? [...new Set(raw.parents.map(p => sanitizeClassDisplayName(p, 80) || cleanStr(p, 80)).filter(Boolean))].slice(0, 6)
        : [];
    return {
        id: raceId,
        raceId,
        name,
        condition: cleanStr(raw.condition, 240),
        parents,
        status: EVOLUTION_STATUS_SET.has(statusRaw) ? statusRaw : 'available',
        gmReady: raw.gmReady === true,
        reason: cleanStr(raw.reason, 240),
        fromRaceId: raw.fromRaceId ? slugifySkill(raw.fromRaceId, '') : '',
        addedAt: clampInt(raw.addedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

export function normalizeTransformationRosterItem(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rawName = cleanStr(raw.name, 80);
    const name = sanitizeClassDisplayName(rawName, 80) || rawName;
    if (!name) return null;
    const rawIdSource = raw.formId || raw.id || '';
    const rawFormId = rawIdSource ? slugifySkill(rawIdSource, '') : '';
    const rawNameSlug = slugifySkill(rawName, '');
    const cleanSlug = slugifySkill(name, 'form');
    const formId = (!rawFormId || rawFormId === rawNameSlug)
        ? cleanSlug
        : slugifySkill(sanitizeClassDisplayName(rawIdSource, 80) || rawIdSource, 'form');
    const statusRaw = cleanStr(raw.status, 20).toLowerCase();
    return {
        id: formId,
        formId,
        name,
        condition: cleanStr(raw.condition, 240),
        status: TRANSFORM_STATUS_SET.has(statusRaw) ? statusRaw : 'available',
        gmReady: raw.gmReady === true,
        reason: cleanStr(raw.reason, 240),
        replaceSkills: raw.replaceSkills === true,
        addedAt: clampInt(raw.addedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

function mergeDuplicateEvolutionItem(existing, incoming) {
    if (!existing || !incoming) return existing;
    const incomingNewer = (Number(incoming.addedAt) || 0) >= (Number(existing.addedAt) || 0);
    if (incoming.condition && (incomingNewer || !existing.condition)) {
        existing.condition = incoming.condition;
    }
    if (!existing.parents.length && incoming.parents.length) {
        existing.parents = [...incoming.parents];
    }
    if (incoming.gmReady === true) {
        existing.gmReady = true;
    }
    if (incoming.status === 'ready' || existing.gmReady) {
        if (!(incoming.status === 'lost' && incomingNewer && !incoming.gmReady)) {
            existing.status = 'ready';
        }
    } else if (existing.status === 'lost' && incoming.status === 'available' && incomingNewer) {
        existing.status = 'available';
        existing.reason = incoming.reason || '';
    } else if (incoming.status === 'lost' && incomingNewer) {
        existing.status = 'lost';
        if (incoming.reason) existing.reason = incoming.reason;
    }
    if (incoming.reason && (incomingNewer || !existing.reason)) {
        existing.reason = incoming.reason;
    }
    if (!existing.fromRaceId && incoming.fromRaceId) {
        existing.fromRaceId = incoming.fromRaceId;
    }
    if (incoming.addedAt > existing.addedAt) {
        existing.addedAt = incoming.addedAt;
    }
    return existing;
}

function mergeDuplicateTransformationItem(existing, incoming) {
    if (!existing || !incoming) return existing;
    const incomingNewer = (Number(incoming.addedAt) || 0) >= (Number(existing.addedAt) || 0);
    if (incoming.condition && (incomingNewer || !existing.condition)) {
        existing.condition = incoming.condition;
    }
    if (incoming.gmReady === true) {
        existing.gmReady = true;
    }
    if (incoming.replaceSkills === true && incomingNewer) {
        existing.replaceSkills = true;
    }
    if (incoming.status === 'unlocked' || (existing.status === 'unlocked' && !(incoming.status === 'lost' && incomingNewer))) {
        existing.status = 'unlocked';
    } else if (incoming.status === 'ready' || existing.gmReady) {
        if (!(incoming.status === 'lost' && incomingNewer && !incoming.gmReady)) {
            existing.status = 'ready';
        }
    } else if (existing.status === 'lost' && incoming.status === 'available' && incomingNewer) {
        existing.status = 'available';
        existing.reason = incoming.reason || '';
    } else if (incoming.status === 'lost' && incomingNewer) {
        existing.status = 'lost';
        if (incoming.reason) existing.reason = incoming.reason;
    }
    if (incoming.reason && (incomingNewer || !existing.reason)) {
        existing.reason = incoming.reason;
    }
    if (incoming.addedAt > existing.addedAt) {
        existing.addedAt = incoming.addedAt;
    }
    return existing;
}

function isSameRosterRace(a, b) {
    if (!a || !b) return false;
    if (a.raceId && b.raceId && a.raceId === b.raceId) return true;
    return areClassNamesEquivalent(a.name || a.raceId, b.name || b.raceId);
}

function isSameRosterTransformation(a, b) {
    if (!a || !b) return false;
    if (a.formId && b.formId && a.formId === b.formId) return true;
    return areClassNamesEquivalent(a.name || a.formId, b.name || b.formId);
}

function matchesActiveRace(item, activeRaceId, activeRaceName) {
    if (!item) return false;
    if (activeRaceId && item.raceId === activeRaceId) return true;
    if (activeRaceName && areClassNamesEquivalent(item.name || item.raceId, activeRaceName)) return true;
    if (activeRaceId && areClassNamesEquivalent(item.name || item.raceId, activeRaceId)) return true;
    return false;
}

export function normalizeRaceRoster(rawRoster, activeRaceId = '', activeRaceName = '') {
    const src = rawRoster && typeof rawRoster === 'object' ? rawRoster : {};
    const evolutions = [];
    const transformations = [];

    const evoList = Array.isArray(src.evolutions) ? src.evolutions : [];
    for (const raw of evoList) {
        const item = normalizeEvolutionRosterItem(raw);
        if (!item) continue;
        if (matchesActiveRace(item, activeRaceId, activeRaceName)) continue;

        const duplicate = evolutions.find(existing => isSameRosterRace(existing, item));
        if (duplicate) {
            mergeDuplicateEvolutionItem(duplicate, item);
            continue;
        }
        if (evolutions.length >= 24) continue;
        evolutions.push(item);
    }

    const transformList = Array.isArray(src.transformations) ? src.transformations : [];
    for (const raw of transformList) {
        const item = normalizeTransformationRosterItem(raw);
        if (!item) continue;

        const duplicate = transformations.find(existing => isSameRosterTransformation(existing, item));
        if (duplicate) {
            mergeDuplicateTransformationItem(duplicate, item);
            continue;
        }
        if (transformations.length >= 24) continue;
        transformations.push(item);
    }

    return { evolutions, transformations };
}

export function createEmptyRaceFields(now = Date.now(), initialRaceName = '') {
    const rawRaceName = cleanStr(initialRaceName, 80);
    const raceName = sanitizeClassDisplayName(rawRaceName, 80) || rawRaceName;
    const raceId = raceName ? slugifySkill(raceName, 'race') : '';
    const raceHistory = {};
    if (raceId) {
        raceHistory[raceId] = {
            raceId,
            name: raceName,
            kind: 'base',
            awakened: false,
            reclaimLocked: false,
            reclaimSealedBy: '',
            reclaimReason: '',
            reclaimUnlocked: false,
            lastActiveAt: now,
        };
    }
    return {
        raceId,
        raceName,
        bloodlineAwakened: false,
        raceHistory,
        forcedRaceArc: null,
        raceRoster: { evolutions: [], transformations: [] },
        activeFormId: '',
        activeFormName: '',
        raceAmbition: null,
    };
}

export function normalizeRaceFields(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return createEmptyRaceFields(0);
    }
    const rawRaceName = cleanStr(raw.raceName, 80);
    const raceName = sanitizeClassDisplayName(rawRaceName, 80) || rawRaceName;
    const raceId = slugifySkill(raw.raceId || raceName, '');
    const bloodlineAwakened = raw.bloodlineAwakened === true;

    const raceHistory = {};
    if (raw.raceHistory && typeof raw.raceHistory === 'object' && !Array.isArray(raw.raceHistory)) {
        for (const [key, entry] of Object.entries(raw.raceHistory)) {
            const normalized = normalizeRaceHistoryEntry(entry, key);
            if (normalized) raceHistory[normalized.raceId] = normalized;
        }
    }
    if (raceId && !raceHistory[raceId]) {
        raceHistory[raceId] = normalizeRaceHistoryEntry({
            raceId,
            name: raceName || raceId,
            awakened: bloodlineAwakened,
        }, raceId);
    }

    const resolvedRaceName = raceName || raceHistory[raceId]?.name || '';
    const rawRaceRoster = raw.raceRoster && typeof raw.raceRoster === 'object' ? raw.raceRoster : {};
    const raceRoster = normalizeRaceRoster(rawRaceRoster, raceId, resolvedRaceName);

    const rawActiveFormName = cleanStr(raw.activeFormName, 80);
    const activeFormName = sanitizeClassDisplayName(rawActiveFormName, 80) || rawActiveFormName;
    const activeFormId = slugifySkill(raw.activeFormId || activeFormName, '');

    return {
        raceId,
        raceName: resolvedRaceName,
        bloodlineAwakened,
        raceHistory,
        forcedRaceArc: normalizeForcedRaceArc(raw.forcedRaceArc),
        raceRoster,
        activeFormId,
        activeFormName: activeFormName || raceRoster.transformations.find(t => t.formId === activeFormId)?.name || '',
        raceAmbition: normalizeAmbition(raw.raceAmbition),
    };
}

function stripSnapshotsForClone(state) {
    const copy = cloneJson(state);
    if (copy && typeof copy === 'object') {
        delete copy.snapshots;
    }
    return copy;
}

/**
 * Create a clean companion or NPC class tracking state object.
 * @param {string} [name]
 * @param {string} [initialClassName]
 * @param {'party'|'benched'|'npc'} [role]
 * @param {string} [initialRaceName]
 * @returns {object}
 */
export function createEmptyCompanionClassState(name = '', initialClassName = '', role = 'party', initialRaceName = '') {
    const now = Date.now();
    const cleanName = cleanStr(name, 80);
    const id = slugifySkill(cleanName, '');
    const rawClassName = cleanStr(initialClassName, 80);
    const cleanClassName = sanitizeClassDisplayName(rawClassName, 80) || rawClassName;
    const classId = cleanClassName ? slugifySkill(cleanClassName, 'class') : '';
    const history = {};
    if (classId) {
        history[classId] = {
            classId,
            name: cleanClassName,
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
            kind: 'base',
            lastActiveAt: now,
        };
    }
    const roleRaw = cleanStr(role, 20).toLowerCase();
    return {
        id,
        name: cleanName,
        role: COMPANION_ROLE_SET.has(roleRaw) ? roleRaw : 'party',
        paused: false,
        activeClassId: classId,
        activeClassName: cleanClassName,
        mastery: 0,
        tier: 'novice',
        capstonePending: false,
        history,
        roster: { promotions: [], hybrids: [], discoverables: [] },
        ambition: null,
        forcedArc: null,
        ...createEmptyRaceFields(now, initialRaceName),
        recentEvents: [],
        lastSeenAt: now,
        updatedAt: now,
    };
}

/**
 * Normalize an arbitrary saved/serialized companion or NPC class tracking state.
 * Returns `null` if no valid `id` or `name` can be resolved.
 * @param {any} raw
 * @param {string} [fallbackId]
 * @returns {object|null}
 */
export function normalizeCompanionClassState(raw, fallbackId = '') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const name = cleanStr(raw.name, 80);
    const id = slugifySkill(raw.id || fallbackId || name, '');
    if (!id || !name) return null;

    const roleRaw = cleanStr(raw.role, 20).toLowerCase();
    const role = COMPANION_ROLE_SET.has(roleRaw) ? roleRaw : 'party';
    const rawActiveName = cleanStr(raw.activeClassName, 80);
    const activeClassName = sanitizeClassDisplayName(rawActiveName, 80) || rawActiveName;
    const activeClassId = slugifySkill(raw.activeClassId || activeClassName, '');
    const mastery = clampInt(raw.mastery, 0, 100, 0);
    const tier = getMasteryTier(mastery).id;

    const history = {};
    if (raw.history && typeof raw.history === 'object' && !Array.isArray(raw.history)) {
        for (const [key, entry] of Object.entries(raw.history)) {
            const normalized = normalizeHistoryEntry(entry, key);
            if (normalized) history[normalized.classId] = normalized;
        }
    }
    if (activeClassId && !history[activeClassId]) {
        history[activeClassId] = normalizeHistoryEntry({
            classId: activeClassId,
            name: activeClassName || activeClassId,
            mastery,
            mastered: mastery >= 100,
            capstoneUnlocked: mastery >= 100,
        }, activeClassId);
    }

    const rawRoster = raw.roster && typeof raw.roster === 'object' ? raw.roster : {};
    const roster = normalizeRosterBuckets(rawRoster, activeClassId, activeClassName || history[activeClassId]?.name || '');

    const recentEvents = Array.isArray(raw.recentEvents)
        ? raw.recentEvents
            .filter(ev => ev && typeof ev === 'object')
            .slice(-CLASS_SYSTEM_MAX_RECENT_EVENTS)
            .map(ev => cloneJson(ev))
        : [];

    return {
        id,
        name,
        role,
        paused: raw.paused === true,
        activeClassId,
        activeClassName: activeClassName || history[activeClassId]?.name || '',
        mastery,
        tier,
        capstonePending: false,
        history,
        roster,
        ambition: normalizeAmbition(raw.ambition),
        forcedArc: normalizeForcedArc(raw.forcedArc),
        ...normalizeRaceFields(raw),
        recentEvents,
        lastSeenAt: clampInt(raw.lastSeenAt, 0, Number.MAX_SAFE_INTEGER, 0),
        updatedAt: clampInt(raw.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

/**
 * Create a clean per-chat Dynamic Class System state object.
 * @param {string} [chatId]
 * @param {string} [initialClassName]
 * @param {string} [initialRaceName]
 * @returns {object}
 */
export function createEmptyClassSystemState(chatId = '', initialClassName = '', initialRaceName = '') {
    const now = Date.now();
    const rawName = cleanStr(initialClassName, 80);
    const name = sanitizeClassDisplayName(rawName, 80) || rawName;
    const classId = name ? slugifySkill(name, 'class') : '';
    const history = {};
    if (classId) {
        history[classId] = {
            classId,
            name,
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
            kind: 'base',
            lastActiveAt: now,
        };
    }
    return {
        version: CLASS_SYSTEM_VERSION,
        chatId: String(chatId || ''),
        activeClassId: classId,
        activeClassName: name,
        mastery: 0,
        tier: 'novice',
        capstonePending: false,
        history,
        roster: {
            promotions: [],
            hybrids: [],
            discoverables: [],
        },
        ambition: null,
        forcedArc: null,
        ...createEmptyRaceFields(now, initialRaceName),
        companions: {},
        appliedMessageKeys: [],
        snapshots: [],
        recentEvents: [],
        updatedAt: now,
    };
}

/**
 * Normalize an arbitrary saved/serialized class system state into the canonical shape.
 * @param {any} raw
 * @param {string} [chatId]
 * @returns {object}
 */
export function normalizeClassSystemState(raw, chatId = '') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return createEmptyClassSystemState(chatId);
    }
    const resolvedChatId = String(chatId || raw.chatId || '');
    const rawActiveName = cleanStr(raw.activeClassName, 80);
    const activeClassName = sanitizeClassDisplayName(rawActiveName, 80) || rawActiveName;
    const activeClassId = slugifySkill(raw.activeClassId || activeClassName, '');
    const mastery = clampInt(raw.mastery, 0, 100, 0);
    const tier = getMasteryTier(mastery).id;
    const capstonePending = raw.capstonePending === true && mastery === 99;

    const history = {};
    if (raw.history && typeof raw.history === 'object' && !Array.isArray(raw.history)) {
        for (const [key, entry] of Object.entries(raw.history)) {
            const normalized = normalizeHistoryEntry(entry, key);
            if (normalized) history[normalized.classId] = normalized;
        }
    }
    if (activeClassId && !history[activeClassId]) {
        history[activeClassId] = normalizeHistoryEntry({
            classId: activeClassId,
            name: activeClassName || activeClassId,
            mastery,
            mastered: mastery >= 100,
            capstoneUnlocked: mastery >= 100,
        }, activeClassId);
    }

    const rawRoster = raw.roster && typeof raw.roster === 'object' ? raw.roster : {};
    const roster = normalizeRosterBuckets(rawRoster, activeClassId, activeClassName || history[activeClassId]?.name || '');

    const companionById = new Map();
    if (raw.companions && typeof raw.companions === 'object' && !Array.isArray(raw.companions)) {
        for (const [key, entry] of Object.entries(raw.companions)) {
            const normalized = normalizeCompanionClassState(entry, key);
            if (!normalized) continue;
            const existing = companionById.get(normalized.id);
            if (!existing || normalized.updatedAt >= existing.updatedAt) {
                companionById.set(normalized.id, normalized);
            }
        }
    }
    let companionEntries = Array.from(companionById.values());
    if (companionEntries.length > CLASS_SYSTEM_MAX_COMPANIONS) {
        companionEntries.sort((a, b) => {
            const aParty = a.role === 'party' ? 1 : 0;
            const bParty = b.role === 'party' ? 1 : 0;
            if (aParty !== bParty) return bParty - aParty;
            const updatedDiff = (b.updatedAt || 0) - (a.updatedAt || 0);
            if (updatedDiff !== 0) return updatedDiff;
            return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
        });
        companionEntries = companionEntries.slice(0, CLASS_SYSTEM_MAX_COMPANIONS);
    }
    const companions = {};
    for (const entry of companionEntries) {
        companions[entry.id] = entry;
    }

    const appliedMessageKeys = Array.isArray(raw.appliedMessageKeys)
        ? [...new Set(raw.appliedMessageKeys.map(k => cleanStr(k, 120)).filter(Boolean))]
            .slice(-CLASS_SYSTEM_MAX_APPLIED_KEYS)
        : [];

    const recentEvents = Array.isArray(raw.recentEvents)
        ? raw.recentEvents
            .filter(ev => ev && typeof ev === 'object')
            .slice(-CLASS_SYSTEM_MAX_RECENT_EVENTS)
            .map(ev => cloneJson(ev))
        : [];

    const snapshots = Array.isArray(raw.snapshots)
        ? raw.snapshots
            .filter(snap => snap && typeof snap === 'object' && Number.isFinite(Number(snap.messageIndex)) && snap.state && typeof snap.state === 'object')
            .map(snap => ({
                messageIndex: Math.trunc(Number(snap.messageIndex)),
                savedAt: clampInt(snap.savedAt, 0, Number.MAX_SAFE_INTEGER, 0),
                state: stripSnapshotsForClone(snap.state),
            }))
            .sort((a, b) => a.messageIndex - b.messageIndex)
            .slice(-CLASS_SYSTEM_MAX_SNAPSHOTS)
        : [];

    return {
        version: CLASS_SYSTEM_VERSION,
        chatId: resolvedChatId,
        activeClassId,
        activeClassName: activeClassName || history[activeClassId]?.name || '',
        mastery,
        tier,
        capstonePending,
        history,
        roster,
        ambition: normalizeAmbition(raw.ambition),
        forcedArc: normalizeForcedArc(raw.forcedArc),
        ...normalizeRaceFields(raw),
        companions,
        appliedMessageKeys,
        snapshots,
        recentEvents,
        updatedAt: clampInt(raw.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

function ensureChatMap(settings) {
    if (!settings || typeof settings !== 'object') return null;
    if (!settings[CLASS_SYSTEM_BY_CHAT_KEY]
        || typeof settings[CLASS_SYSTEM_BY_CHAT_KEY] !== 'object'
        || Array.isArray(settings[CLASS_SYSTEM_BY_CHAT_KEY])) {
        settings[CLASS_SYSTEM_BY_CHAT_KEY] = {};
    }
    return settings[CLASS_SYSTEM_BY_CHAT_KEY];
}

/**
 * Retrieve and normalize the per-chat class system state, or `null` if none exists.
 * @param {Record<string, any>} settings
 * @param {string} chatId
 * @returns {object|null}
 */
export function getClassSystemState(settings, chatId) {
    const id = String(chatId || '').trim();
    if (!id || !settings || typeof settings !== 'object') return null;
    const map = settings[CLASS_SYSTEM_BY_CHAT_KEY];
    if (!map || typeof map !== 'object' || !map[id]) return null;
    return normalizeClassSystemState(map[id], id);
}

/**
 * Store a normalized per-chat class system state into `settings.classSystemByChat[chatId]`.
 * @param {Record<string, any>} settings
 * @param {string} chatId
 * @param {object} state
 * @returns {object|null}
 */
export function setClassSystemState(settings, chatId, state) {
    const id = String(chatId || '').trim();
    if (!id || !settings || typeof settings !== 'object' || !state) return null;
    const map = ensureChatMap(settings);
    const normalized = normalizeClassSystemState(state, id);
    normalized.updatedAt = Date.now();
    map[id] = normalized;
    return normalized;
}

/**
 * Delete the persisted class system state for a chat.
 * @param {Record<string, any>} settings
 * @param {string} chatId
 * @returns {boolean}
 */
export function removeClassSystemState(settings, chatId) {
    const id = String(chatId || '').trim();
    if (!id || !settings || typeof settings !== 'object') return false;
    const map = settings[CLASS_SYSTEM_BY_CHAT_KEY];
    if (!map || typeof map !== 'object' || !Object.prototype.hasOwnProperty.call(map, id)) {
        return false;
    }
    delete map[id];
    return true;
}

/**
 * Push a message-index snapshot onto `state.snapshots` (capped at 20 entries)
 * for deterministic swipe/edit rollback.
 * @param {object} state
 * @param {number} messageIndex
 * @returns {{ messageIndex: number, savedAt: number, state: object }|null}
 */
export function saveClassSystemSnapshot(state, messageIndex) {
    if (!state || typeof state !== 'object') return null;
    const idx = Math.trunc(Number(messageIndex));
    if (!Number.isFinite(idx)) return null;
    if (!Array.isArray(state.snapshots)) state.snapshots = [];

    const snapshot = {
        messageIndex: idx,
        savedAt: Date.now(),
        state: stripSnapshotsForClone(state),
    };
    state.snapshots = state.snapshots
        .filter(entry => Number(entry?.messageIndex) !== idx);
    state.snapshots.push(snapshot);
    state.snapshots.sort((a, b) => a.messageIndex - b.messageIndex);
    if (state.snapshots.length > CLASS_SYSTEM_MAX_SNAPSHOTS) {
        state.snapshots = state.snapshots.slice(-CLASS_SYSTEM_MAX_SNAPSHOTS);
    }
    return snapshot;
}

/**
 * Roll back `state` to the latest snapshot at or before `messageIndex`,
 * trimming any invalidated newer snapshots.
 *
 * @param {object} state
 * @param {number} messageIndex
 * @returns {{ ok: boolean, restoredMessageIndex: number|null, state: object }}
 */
export function rollbackClassSystemToMessage(state, messageIndex) {
    if (!state || typeof state !== 'object') {
        return { ok: false, restoredMessageIndex: null, state };
    }
    const targetIdx = Math.trunc(Number(messageIndex));
    if (!Number.isFinite(targetIdx) || !Array.isArray(state.snapshots) || !state.snapshots.length) {
        return { ok: false, restoredMessageIndex: null, state };
    }

    const candidates = state.snapshots
        .filter(entry => Number.isFinite(Number(entry?.messageIndex)) && Number(entry.messageIndex) <= targetIdx)
        .sort((a, b) => Number(a.messageIndex) - Number(b.messageIndex));
    if (!candidates.length) {
        return { ok: false, restoredMessageIndex: null, state };
    }

    const matched = candidates[candidates.length - 1];
    const restored = normalizeClassSystemState(cloneJson(matched.state), state.chatId);
    const preservedSnapshots = state.snapshots
        .filter(entry => Number(entry.messageIndex) <= matched.messageIndex)
        .sort((a, b) => Number(a.messageIndex) - Number(b.messageIndex));

    for (const key of Object.keys(state)) delete state[key];
    Object.assign(state, restored, {
        snapshots: preservedSnapshots,
        updatedAt: Date.now(),
    });
    return {
        ok: true,
        restoredMessageIndex: matched.messageIndex,
        state,
    };
}

/**
 * Capture a lightweight, snapshots-free deep clone of a class system state
 * suitable for attaching to `msg.extra` per-swipe rollback/result maps.
 *
 * @param {object|null} state
 * @returns {object|null}
 */
export function captureClassSystemSnapshot(state) {
    if (!state || typeof state !== 'object') return null;
    const normalized = normalizeClassSystemState(state, state.chatId);
    return stripSnapshotsForClone(normalized);
}

/**
 * Stamp before/after class system snapshots for `swipeId` onto `msg.extra`,
 * preserving an immutable pre-message baseline (`rpgClassSystemBase`) shared
 * across all swipes of that message.
 *
 * @param {object} msg
 * @param {number|string} swipeId
 * @param {object|null} beforeSnap
 * @param {object|null} afterSnap
 * @param {{ overwriteBase?: boolean, overwriteBefore?: boolean }} [options]
 */
export function stampClassSystemSwipeSnapshot(msg, swipeId, beforeSnap, afterSnap, options = {}) {
    if (!msg || typeof msg !== 'object') return;
    if (!msg.extra || typeof msg.extra !== 'object' || Array.isArray(msg.extra)) {
        msg.extra = {};
    }
    if (!msg.extra.rpgClassSystemRollback || typeof msg.extra.rpgClassSystemRollback !== 'object' || Array.isArray(msg.extra.rpgClassSystemRollback)) {
        msg.extra.rpgClassSystemRollback = {};
    }
    if (!msg.extra.rpgClassSystemResult || typeof msg.extra.rpgClassSystemResult !== 'object' || Array.isArray(msg.extra.rpgClassSystemResult)) {
        msg.extra.rpgClassSystemResult = {};
    }

    const numericSwipe = swipeId ?? 0;
    const key = String(numericSwipe);
    const cleanBefore = beforeSnap && typeof beforeSnap === 'object' ? captureClassSystemSnapshot(beforeSnap) : null;
    const cleanAfter = afterSnap && typeof afterSnap === 'object' ? captureClassSystemSnapshot(afterSnap) : null;

    if (cleanBefore) {
        if (!msg.extra.rpgClassSystemBase || options.overwriteBase === true) {
            msg.extra.rpgClassSystemBase = cloneJson(cleanBefore);
        }
        if (!msg.extra.rpgClassSystemRollback[key] || options.overwriteBefore === true) {
            msg.extra.rpgClassSystemRollback[key] = cloneJson(cleanBefore);
        }
    }
    if (cleanAfter) {
        msg.extra.rpgClassSystemResult[key] = cloneJson(cleanAfter);
    }
    msg.extra.rpgClassSystemActiveSwipe = numericSwipe;
}

/**
 * Restore per-chat class system state when swiping, regenerating, or editing
 * the latest assistant message. Mirrors `restoreScriptSwipeSnapshot` and
 * falls back cleanly to `state.snapshots` for legacy messages.
 *
 * @param {object} msg
 * @param {Record<string, any>} settings
 * @param {string} chatId
 * @param {{ forceRollbackToBase?: boolean, clearTargetResult?: boolean, markPending?: boolean, messageIndex?: number|null }} [options]
 * @returns {{ anyChanged: boolean, mode: 'result'|'base'|'snapshot_fallback'|'none', restored: object|null }}
 */
export function restoreClassSystemSwipeSnapshot(msg, settings, chatId, options = {}) {
    const id = String(chatId || '').trim();
    if (!msg || typeof msg !== 'object' || !settings || typeof settings !== 'object' || !id) {
        return { anyChanged: false, mode: 'none', restored: null };
    }
    if (!msg.extra || typeof msg.extra !== 'object' || Array.isArray(msg.extra)) {
        msg.extra = {};
    }

    const swipeId = msg.swipe_id ?? 0;
    const key = String(swipeId);
    const prevSwipeId = msg.extra.rpgClassSystemActiveSwipe;
    const prevKey = prevSwipeId !== undefined && prevSwipeId !== null ? String(prevSwipeId) : null;
    const resultMap = msg.extra.rpgClassSystemResult && typeof msg.extra.rpgClassSystemResult === 'object'
        ? msg.extra.rpgClassSystemResult
        : null;
    const rollbackMap = msg.extra.rpgClassSystemRollback && typeof msg.extra.rpgClassSystemRollback === 'object'
        ? msg.extra.rpgClassSystemRollback
        : null;
    const baseSnap = msg.extra.rpgClassSystemBase && typeof msg.extra.rpgClassSystemBase === 'object'
        ? msg.extra.rpgClassSystemBase
        : null;

    const existingState = getClassSystemState(settings, id);
    const existingSnapshots = Array.isArray(existingState?.snapshots) ? cloneJson(existingState.snapshots) : [];
    const msgIdx = Number.isFinite(Number(options.messageIndex)) ? Math.trunc(Number(options.messageIndex)) : null;

    const commitRestored = (targetSnap, mode) => {
        const normalized = normalizeClassSystemState(cloneJson(targetSnap), id);
        if (existingSnapshots.length) {
            normalized.snapshots = msgIdx !== null
                ? existingSnapshots.filter(entry => Number(entry?.messageIndex) <= msgIdx - 1)
                : existingSnapshots;
        }
        if (msgIdx !== null && mode === 'result') {
            saveClassSystemSnapshot(normalized, msgIdx);
        }
        const persisted = setClassSystemState(settings, id, normalized) || normalized;
        msg.extra.rpgClassSystemActiveSwipe = options.markPending === true ? null : swipeId;
        return { anyChanged: true, mode, restored: persisted };
    };

    const pickBase = () => (
        baseSnap
        || (prevKey !== null ? rollbackMap?.[prevKey] : null)
        || rollbackMap?.[key]
        || null
    );

    if (options.forceRollbackToBase === true) {
        if (options.clearTargetResult === true && resultMap && Object.prototype.hasOwnProperty.call(resultMap, key)) {
            delete resultMap[key];
        }
        const baseline = pickBase();
        if (baseline && typeof baseline === 'object') {
            return commitRestored(baseline, 'base');
        }
        if (existingState && msgIdx !== null) {
            const rolled = rollbackClassSystemToMessage(existingState, msgIdx - 1);
            if (rolled.ok) {
                const persisted = setClassSystemState(settings, id, existingState) || existingState;
                msg.extra.rpgClassSystemActiveSwipe = options.markPending === true ? null : swipeId;
                return { anyChanged: true, mode: 'snapshot_fallback', restored: persisted };
            }
        }
        if (options.markPending === true) {
            msg.extra.rpgClassSystemActiveSwipe = null;
        }
        return { anyChanged: false, mode: 'none', restored: null };
    }

    const swipeChanged = prevKey !== null && prevKey !== key;
    if (swipeChanged) {
        const savedResult = resultMap?.[key];
        if (savedResult && typeof savedResult === 'object') {
            return commitRestored(savedResult, 'result');
        }
        const baseline = pickBase();
        if (baseline && typeof baseline === 'object') {
            return commitRestored(baseline, 'base');
        }
        if (existingState && msgIdx !== null) {
            const rolled = rollbackClassSystemToMessage(existingState, msgIdx - 1);
            if (rolled.ok) {
                const persisted = setClassSystemState(settings, id, existingState) || existingState;
                msg.extra.rpgClassSystemActiveSwipe = swipeId;
                return { anyChanged: true, mode: 'snapshot_fallback', restored: persisted };
            }
        }
        msg.extra.rpgClassSystemActiveSwipe = swipeId;
        return { anyChanged: false, mode: 'none', restored: null };
    }

    if (prevSwipeId === undefined && resultMap?.[key]) {
        msg.extra.rpgClassSystemActiveSwipe = swipeId;
    }
    return { anyChanged: false, mode: 'none', restored: null };
}

