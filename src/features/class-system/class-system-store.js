/**
 * class-system-store.js — pure per-chat state creation, normalization,
 * persistence over `settings.classSystemByChat[chatId]`, and message-index
 * snapshot rollback for swipe/edit recovery.
 */

import {
    CLASS_KINDS,
    CLASS_SYSTEM_BY_CHAT_KEY,
    CLASS_SYSTEM_MAX_APPLIED_KEYS,
    CLASS_SYSTEM_MAX_RECENT_EVENTS,
    CLASS_SYSTEM_MAX_SNAPSHOTS,
    CLASS_SYSTEM_VERSION,
    getMasteryTier,
} from './class-system-constants.js';
import { slugifySkill } from '../skill-registry/skill-registry.js';

const CLASS_KIND_SET = new Set(CLASS_KINDS);
const ROSTER_STATUS_SET = new Set(['available', 'ready', 'locked', 'formed', 'lost']);
const AMBITION_STATUS_SET = new Set(['active', 'ready', 'blocked']);
const AMBITION_KIND_SET = new Set(['promotion', 'hybrid', 'discoverable', 'custom']);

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
    const name = cleanStr(raw.name || fallbackId, 80);
    const classId = slugifySkill(raw.classId || fallbackId || name, '');
    if (!classId) return null;
    const mastery = clampInt(raw.mastery, 0, 100, 0);
    const mastered = raw.mastered === true || mastery >= 100;
    const kindRaw = cleanStr(raw.kind, 20).toLowerCase();
    return {
        classId,
        name: name || classId,
        mastery: mastered ? 100 : mastery,
        mastered,
        masteredAt: mastered ? clampInt(raw.masteredAt, 0, Number.MAX_SAFE_INTEGER, 0) : 0,
        capstoneUnlocked: raw.capstoneUnlocked === true || mastered,
        suppressed: raw.suppressed === true,
        suppressedBy: raw.suppressed === true ? slugifySkill(raw.suppressedBy || '', '') : '',
        kind: CLASS_KIND_SET.has(kindRaw) ? kindRaw : 'base',
        lastActiveAt: clampInt(raw.lastActiveAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

function normalizeRosterItem(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const name = cleanStr(raw.name, 80);
    if (!name) return null;
    const classId = slugifySkill(raw.classId || raw.id || name, 'class');
    const statusRaw = cleanStr(raw.status, 20).toLowerCase();
    const parents = Array.isArray(raw.parents)
        ? [...new Set(raw.parents.map(p => cleanStr(p, 80)).filter(Boolean))].slice(0, 6)
        : [];
    return {
        id: slugifySkill(raw.id || classId, 'class'),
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

function normalizeRosterList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
        const item = normalizeRosterItem(raw);
        if (!item || seen.has(item.classId)) continue;
        seen.add(item.classId);
        out.push(item);
        if (out.length >= 24) break;
    }
    return out;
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
        targetClassId: slugifySkill(raw.targetClassId || targetName, 'class'),
        kind: AMBITION_KIND_SET.has(kindRaw) ? kindRaw : 'custom',
        steps,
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

function stripSnapshotsForClone(state) {
    const copy = cloneJson(state);
    if (copy && typeof copy === 'object') {
        delete copy.snapshots;
    }
    return copy;
}

/**
 * Create a clean per-chat Dynamic Class System state object.
 * @param {string} [chatId]
 * @param {string} [initialClassName]
 * @returns {object}
 */
export function createEmptyClassSystemState(chatId = '', initialClassName = '') {
    const now = Date.now();
    const name = cleanStr(initialClassName, 80);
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
    const activeClassName = cleanStr(raw.activeClassName, 80);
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
    const roster = {
        promotions: normalizeRosterList(rawRoster.promotions),
        hybrids: normalizeRosterList(rawRoster.hybrids),
        discoverables: normalizeRosterList(rawRoster.discoverables),
    };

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
