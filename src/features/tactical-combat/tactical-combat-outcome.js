/**
 * tactical-combat-outcome.js — end-of-combat handoff to the main narration.
 *
 * When a tactical encounter ends:
 *  1. the [COMBAT] memo block is closed (or left alone if the tracker already
 *     resolved it),
 *  2. the authoritative result is queued for the next narrator generation,
 *  3. the caller can immediately continue the main story.
 *
 * The narration interceptor consumes the queued block and this module clears it
 * after GENERATION_ENDED, so the result cannot leak into later turns.
 */

import { getActiveChatId } from '../../../state-manager.js';
import { mergeMemo } from '../../../memo-processor.js';
import { refreshRenderedView, saveSettings, syncMemoView } from '../../app/runtime-bridge.js';
import { DEFAULT_TACTICAL_OUTCOME_PROMPT, renderTacticalTemplate } from './tactical-combat-prompts.js';
import { DEFAULT_TRADITIONAL_OUTCOME_PROMPT } from '../traditional-combat/traditional-combat-prompts.js';
import { buildOutcomeSummary, restoreCombatScopedState } from './tactical-combat-engine.js';
import { syncCombatResultToMemo } from './tactical-combat-memo.js';
import { buildResourceLedger, formatResourceLedger } from './tactical-combat-resources.js';
import { clearPendingNarration, getPendingNarration, hasPendingNarration, setPendingNarration } from './tactical-combat-store.js';
import { buildLewdNarrationBlock } from '../lewd-combat/lewd-combat-outcome.js';

function defaultPersist() {
    try { saveSettings(); } catch (error) { console.warn('[RPG Tracker] Tactical Combat outcome save deferred:', error); }
}

function defaultRefresh() {
    try { syncMemoView(); } catch (_) { /* runtime bridge not ready */ }
    try { refreshRenderedView(); } catch (_) { /* runtime bridge not ready */ }
}

/**
 * Close the active [COMBAT] block in the memo. Returns the new memo.
 * @param {string} memo
 * @param {{ merge?: (memo: string, ai: string) => string }} [options]
 * @returns {string}
 */
export function closeCombatBlockInMemo(memo, options = {}) {
    const source = String(memo || '');
    const block = source.match(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/i);
    if (!block) return source;
    if (/^\s*END_COMBAT\s*$/i.test(block[1])) return source;
    const merge = options.merge || mergeMemo;
    try {
        const merged = merge(source, '[COMBAT]END_COMBAT[/COMBAT]');
        return typeof merged === 'string' ? merged : source;
    } catch (error) {
        console.warn('[RPG Tracker] Could not close the COMBAT block cleanly:', error);
        // Fail safe: remove the stale block rather than leaving dead enemies in context.
        return source.replace(/\[COMBAT\][\s\S]*?\[\/COMBAT\]/i, '[COMBAT]END_COMBAT[/COMBAT]');
    }
}

/**
 * @param {object} state
 * @param {{ outcome?: object }} [options]
 * @returns {object}
 */
export function buildOutcomePayload(state, options = {}) {
    const outcome = options.outcome || state.outcome || buildOutcomeSummary(state);
    return {
        chatId: String(state.chatId || getActiveChatId() || ''),
        stateId: state.id,
        kind: state.mode === 'traditional' || state.format === 'multihog-traditional-combat' ? 'traditional' : 'tactical',
        title: state.title,
        location: state.location,
        outcome,
        resources: buildResourceLedger(state),
        trigger: state.opening?.text || '',
        finalState: outcome.finalUnits || [],
        createdAt: Date.now(),
        injectedAt: 0,
        injectedFor: '',
    };
}

/**
 * Queue the outcome for the next narration and close the memo's combat block.
 * Idempotent.
 *
 * @param {object} state
 * @param {Record<string, any>} settings
 * @param {{ persist?: boolean, refresh?: boolean, merge?: Function, save?: Function, refreshView?: Function }} [options]
 * @returns {object} the queued payload
 */
export function queueCombatOutcome(state, settings, options = {}) {
    const payload = buildOutcomePayload(state);
    if (state.finalization?.narrationQueued) {
        // A chat switch or an older single-slot save can leave the board marked
        // queued while its per-chat narration is missing. Restore it instead of
        // leaving finalization permanently stalled.
        const restored = state.finalization.payload || payload;
        const targetChatId = restored.chatId || payload.chatId || getActiveChatId();
        if (!hasPendingNarration(settings, targetChatId)) {
            setPendingNarration(settings, restored, { persist: options.persist !== false, chatId: targetChatId });
        }
        return restored;
    }

    // Capture the outcome first, then revert encounter-scoped side changes and
    // temporary transformations before the deterministic memo sync.
    restoreCombatScopedState(state);

    // Board state wins over prose. This is the machinery that updates the
    // tracker state before the narrator ever sees the result block.
    syncCombatResultToMemo(state, settings);

    state.finalization = {
        ...(state.finalization || {}),
        narrationQueued: true,
        queuedAt: Date.now(),
        payload,
        outcome: payload.outcome,
    };
    setPendingNarration(settings, payload, { persist: false });

    if (options.persist !== false) {
        if (typeof options.save === 'function') options.save();
        else defaultPersist();
    }
    if (options.refresh !== false) {
        if (typeof options.refreshView === 'function') options.refreshView();
        else defaultRefresh();
    }
    return payload;
}

/**
 * The text injected into the narrator prompt. Returns '' for other chats.
 * @param {Record<string, any>} settings
 * @param {string} [chatId]
 * @returns {string}
 */
function describeUnitList(units, empty = 'None') {
    const list = Array.isArray(units) ? units : [];
    if (!list.length) return empty;
    return list.map(unit => {
        const hp = unit.hp != null ? ` (${unit.hp}/${unit.maxHp} HP${unit.maxWillpower ? `, ${unit.willpower ?? 0}/${unit.maxWillpower} WP` : ''})` : '';
        return `${unit.name}${hp}`;
    }).join(', ');
}

function describeHighlights(outcome) {
    const list = Array.isArray(outcome.highlights) ? outcome.highlights : [];
    return list.length ? list.map(item => `- ${item}`).join('\n') : '- No decisive highlight was recorded.';
}

function describeFinalUnits(outcome) {
    const list = Array.isArray(outcome.finalUnits) ? outcome.finalUnits : [];
    if (!list.length) return 'None recorded.';
    return list.map(unit => {
        const flags = [
            unit.defeated && unit.defeatCause !== 'surrender' ? (unit.defeatCause === 'willpower' ? 'willpower-broken' : 'defeated') : '',
            unit.willpowerBroken && !unit.defeated ? 'willpower-broken' : '',
            unit.fled ? 'fled' : '',
            unit.surrendered ? 'surrendered' : '',
            unit.observing ? 'non-combatant observer' : '',
            unit.switchedSides ? 'switched sides / defected' : '',
            unit.incapacitated ? 'incapacitated' : '',
            unit.sideChanged ? `changed side (${unit.originalSide} → ${unit.side})` : '',
            unit.transformed ? 'transformed' : '',
        ].filter(Boolean).join(', ');
        const wp = unit.maxWillpower ? `, ${unit.willpower ?? 0}/${unit.maxWillpower} WP` : '';
        return `- ${unit.name} [${unit.side}]: ${unit.hp}/${unit.maxHp} HP${wp}${flags ? ` (${flags})` : ''}`;
    }).join('\n');
}

export function buildNarrationBlock(settings, chatId = getActiveChatId()) {
    if (!settings) return '';
    const pending = getPendingNarration(settings, chatId || null);
    if (!pending) return '';
    if (pending.kind === 'lewd') return buildLewdNarrationBlock(settings, chatId);
    if (!pending.outcome) return '';
    if (chatId && pending.chatId && String(pending.chatId) !== String(chatId)) return '';
    const outcome = pending.outcome;
    const isTraditional = pending.kind === 'traditional' || outcome.mode === 'traditional';
    const template = String(isTraditional
        ? (settings.traditionalCombatOutcomePrompt || DEFAULT_TRADITIONAL_OUTCOME_PROMPT)
        : (settings.tacticalCombatOutcomePrompt || DEFAULT_TACTICAL_OUTCOME_PROMPT));
    const details = Array.isArray(outcome.details) && outcome.details.length
        ? `Details:\n${outcome.details.map(item => `- ${item}`).join('\n')}`
        : '';
    const survivors = describeUnitList(outcome.survivors);
    const fallen = (outcome.fallen || []).map(unit => unit.name).join(', ');
    const fled = (outcome.fled || []).map(unit => unit.name).join(', ');
    const surrendered = (outcome.surrendered || []).map(unit => unit.name).join(', ');
    const observers = (outcome.observers || []).map(unit => unit.name).join(', ');
    const defectors = (outcome.defectors || []).map(unit => unit.name).join(', ');
    const defeated = (outcome.defeatedEnemies || []).map(unit => unit.name).join(', ');
    const enemiesRemaining = describeUnitList(outcome.enemySurvivors);
    const partyState = describeUnitList(outcome.survivors);
    const allyState = [
        describeUnitList(outcome.allySurvivors, ''),
        (outcome.allyFallen || []).length ? `Fallen: ${(outcome.allyFallen || []).map(unit => unit.name).join(', ')}` : '',
        (outcome.allyFled || []).length ? `Withdrawn: ${(outcome.allyFled || []).map(unit => unit.name).join(', ')}` : '',
    ].filter(Boolean).join('; ') || 'None';
    const trigger = pending.trigger || outcome.opening?.text || 'The player triggered the encounter.';
    const willpowerBreaks = (outcome.willpowerBreaks || []).length
        ? outcome.willpowerBreaks.map(entry => `${entry.name} (${String(entry.outcome || 'broken').replace(/_/g, ' ')}${entry.source ? `; ${entry.source}` : ''})`).join(', ')
        : 'None';
    const sideChanges = (outcome.sideChanges || []).length
        ? outcome.sideChanges.map(entry => `${entry.name} (${entry.originalSide} → ${entry.side})`).join(', ')
        : 'None';
    const transformations = (outcome.transformations || []).length
        ? outcome.transformations.map(entry => `${entry.originalName || entry.name}${entry.permanent ? ' (permanent)' : ' (temporary)'}`).join(', ')
        : 'None';
    const resources = pending.resources
        ? formatResourceLedger(pending.resources, { includeEnemies: false })
        : 'None tracked.';
    const rendered = renderTacticalTemplate(template, {
        title: pending.title || outcome.title || (isTraditional ? 'Traditional encounter' : 'Tactical encounter'),
        location: pending.location || outcome.location || 'the battlefield',
        outcome: outcome.label || outcome.status || 'Ended',
        rounds: outcome.rounds || 0,
        survivors,
        fallen: fallen || 'None',
        fled: fled || 'None',
        surrendered: surrendered || 'None',
        observers: observers || 'None',
        defectors: defectors || 'None',
        defeated: defeated || 'None',
        enemies_remaining: enemiesRemaining,
        enemiesRemaining,
        partyState,
        allyState,
        trigger,
        willpowerBreaks,
        sideChanges,
        transformations,
        resources,
        highlights: describeHighlights(outcome),
        finalState: describeFinalUnits(outcome),
        details,
        summary: outcome.summary || '',
    }).trim();
    if (!rendered) return '';
    const label = isTraditional ? 'TRADITIONAL_COMBAT_CONTEXT' : 'TACTICAL_COMBAT_CONTEXT';
    const participationNote = outcome.status === 'defected'
        ? ' The player character switched sides / defected to join the opposing faction; narrate the betrayal and immediate shift in allegiance rather than replaying combat.'
        : outcome.status === 'surrender'
            ? ' The party voluntarily surrendered and laid down their arms; narrate the surrender, terms, or capture rather than replaying combat, and remember that surrendered characters remain at the victor\'s mercy until released or resolved.'
            : outcome.status === 'defeat'
                ? ' The party was defeated; combat is OVER even though surviving enemies remain standing. 0 HP means defeated and unable to fight — NOT strictly unconscious. Narrate the defeat aftermath (unconsciousness, conscious subdual, being held at the victor\'s mercy, capture, mercy, rescue, or fallout) rather than restarting combat; defeated characters cannot simply stand back up and fight again.'
                : outcome.status === 'retreat'
                    ? ' The party retreated from the encounter; combat is OVER even though surviving enemies remain behind. Narrate the escape and aftermath rather than restarting combat.'
                    : '';
    const bridge = `[${label}]\nA ${isTraditional ? 'traditional turn-based' : 'tactical'} encounter triggered by the player's previous message has just been resolved on the board. Combat is OVER — even if enemies remain standing; this is the post-combat aftermath. That previous message is not a new action and must not be replayed. Treat the result below as authoritative over stale State Memo or chat-history assumptions.${participationNote} Do not restart combat; the State Tracker must close [COMBAT] with [COMBAT]END_COMBAT[/COMBAT] (or omit [COMBAT]), or at most record still-present surviving enemies as COMBAT STATE: DORMANT — never ACTIVE or HOSTILE — and must never re-open [COMBAT] for defeated, fled, surrendered, or withdrawn enemies from this result.\n[/${label}]\n\n`;
    return `${bridge}${rendered}\n\n`;
}

/**
 * Build State Tracker options for the immediate post-aftermath pass right after
 * the narrator consumes a board combat outcome. Ensures the tracker knows the
 * fight already concluded, clamps any accidental ACTIVE/HOSTILE block to DORMANT,
 * and prevents defeated/fled foes from being resurrected into [COMBAT].
 *
 * @param {object} payload
 * @returns {{ extraContext: string, extraInstruction: string, clampCombatToDormant: boolean, excludedCombatEnemies: string[] } | null}
 */
export function buildPostAftermathTrackerContext(payload) {
    if (!payload || !payload.outcome) return null;
    if (payload.kind !== 'tactical' && payload.kind !== 'traditional') return null;
    const outcome = payload.outcome;
    const modeLabel = payload.kind === 'traditional' ? 'Traditional' : 'Tactical';
    const title = String(payload.title || outcome.title || `${modeLabel} encounter`).trim();
    const statusLabel = String(outcome.label || outcome.status || 'Ended').trim();
    const surviving = (outcome.enemySurvivors || []).map(unit => unit?.name).filter(Boolean);
    const resolved = [
        ...(outcome.defeatedEnemies || []).map(unit => unit?.name),
        ...(outcome.enemyFled || []).map(unit => unit?.name),
    ].filter(Boolean);

    const lines = [
        `## POST-COMBAT AFTERMATH GUARD (${modeLabel.toUpperCase()} BOARD CONCLUDED)`,
        `The ${modeLabel.toLowerCase()} encounter "${title}" has ALREADY ENDED on the board (Outcome: ${statusLabel}).`,
        'Combat is OVER — even if surviving enemies remain physically present in the aftermath scene.',
    ];
    if (surviving.length) {
        lines.push(`Surviving enemies from the concluded fight: ${surviving.join(', ')}.`);
    }
    if (resolved.length) {
        lines.push(`Already defeated/fled enemies (NEVER list in [COMBAT]): ${resolved.join(', ')}.`);
    }
    lines.push(
        'Do NOT write COMBAT STATE: ACTIVE or COMBAT STATE: HOSTILE.',
        'Either omit [COMBAT] / output [COMBAT]END_COMBAT[/COMBAT], or — ONLY if surviving enemies are still physically present in an ongoing scene — list only those surviving enemies under COMBAT STATE: DORMANT (with no COMBAT ROUND).',
    );
    const isDefeatOrSurrender = outcome.status === 'defeat' || outcome.status === 'surrender';
    if (isDefeatOrSurrender) {
        lines.push(
            'For defeated/surrendered party members in [CHARACTER]/[PARTY], refine Status: to match the aftermath prose: use Unconscious (Dying) / Unconscious (Stabilized) ONLY if actually knocked out, or Subdued, At Mercy (naming the victor if clear), or Captured / Restrained if conscious and defeated, pinned, or bound.',
            'Keep 0/X HP unless the prose explicitly healed them; never leave Unconscious on a character who woke up in the prose, and never silently clear defeat, mercy, or restraint statuses without explicit healing, release, rescue, or escape.',
        );
    }
    const extraInstruction = isDefeatOrSurrender
        ? 'This message is post-combat aftermath from a concluded board encounter. Do NOT set COMBAT STATE: ACTIVE or HOSTILE. Close [COMBAT] (or omit it), or at most list surviving still-present enemies as COMBAT STATE: DORMANT. Update defeated/surrendered party members\' Status: in [CHARACTER]/[PARTY] to match the aftermath prose (Unconscious (Dying)/(Stabilized) only if actually knocked out, or Subdued, At Mercy, Captured/Restrained if conscious); keep 0/X HP unless explicitly healed, never leave Unconscious on a character who woke up, and never silently clear defeat/mercy/restraint statuses without explicit healing, release, rescue, or escape.'
        : 'This message is post-combat aftermath from a concluded board encounter. Do NOT set COMBAT STATE: ACTIVE or HOSTILE. Close [COMBAT] (or omit it), or at most list surviving still-present enemies as COMBAT STATE: DORMANT.';
    return {
        extraContext: lines.join('\n'),
        extraInstruction,
        clampCombatToDormant: true,
        excludedCombatEnemies: resolved,
    };
}

/**
 * Mark that the pending result was actually placed in this generation's prompt.
 * @param {Record<string, any>} settings
 * @param {string} [chatId]
 */
export function markNarrationInjected(settings, chatId = getActiveChatId()) {
    const pending = getPendingNarration(settings, chatId || null);
    if (!pending) return;
    pending.injectedAt = Date.now();
    pending.injectedFor = String(chatId || pending.chatId || '');
}

/**
 * Called after a real narrator generation ended. Quiet/agent generations must
 * not clear the result before the narrator sees it.
 * @param {Record<string, any>} settings
 * @param {string} [chatId]
 * @param {{ save?: boolean }} [options]
 */
export function clearNarrationAfterGeneration(settings, chatId = getActiveChatId(), options = {}) {
    const pending = getPendingNarration(settings, chatId || null);
    if (!pending) return;
    if (!options.force && !pending.injectedAt) return;
    if (!options.force && pending.injectedFor && chatId && String(pending.injectedFor) !== String(chatId)) return;
    clearPendingNarration(settings, { chatId, persist: options.save === true });
}

/**
 * Recreate a lost per-chat narration payload after a chat switch or migration.
 * @param {object} state
 * @param {Record<string, any>} settings
 * @returns {boolean}
 */
export function requeueCombatOutcomeIfMissing(state, settings) {
    if (!state?.finalization?.narrationQueued || !settings) return false;
    const chatId = String(state.chatId || getActiveChatId() || '');
    if (!chatId || hasPendingNarration(settings, chatId)) return false;
    const payload = state.finalization.payload || buildOutcomePayload({ ...state, chatId });
    setPendingNarration(settings, payload, { chatId, persist: false });
    try { saveSettings(); } catch (_) { /* runtime bridge not ready */ }
    return true;
}

/**
 * Trigger the main model so the queued aftermath is narrated immediately.
 * Returns false when no generation API is available; the queued block then
 * applies to the user's next message instead.
 *
 * @param {Record<string, any>} settings
 * @returns {Promise<boolean>}
 */
export async function continueToNarration(settings) {
    if (!getPendingNarration(settings, getActiveChatId() || null)) return false;
    try {
        const ctx = (typeof SillyTavern !== 'undefined' && SillyTavern.getContext) ? SillyTavern.getContext() : null;
        if (!ctx || typeof ctx.generate !== 'function') return false;
        await ctx.generate('normal');
        return true;
    } catch (error) {
        console.warn('[RPG Tracker] Could not continue narration automatically:', error);
        return false;
    }
}
