/**
 * narrative-hooks.js — Multihog D&D Framework
 * RNG engine, dice tools, chat interceptor, and narrative collector.
 * This file is the primary hook into the SillyTavern chat pipeline:
 * it intercepts outgoing messages to inject context (RNG queue, state memo,
 * quests) and collects incoming AI narrative for the state model pass.
 *
 * Imports: state-manager.js
 * Imported by: index.js (registration)
 *
 * NOTE: runStateModelPass is resolved at call-time via globalThis to avoid a
 * circular import. This will be cleaned up when index.js is split.
 */

import { getSettings, hydrateWorldProgressionFromChatState, persistWorldProgressionTimer, persistRouterLastRunWatermark, persistMapUpdaterLastRunTimestamp, persistMapUpdaterLastRunWatermark, persistMapUpdaterState, getNpcRelationshipMax, clampRelationshipValue, relationshipBarPct, getFriendshipTier, getAffectionTier, applyRelTierBadgeElement, showRelationshipFloatFeedback, saveChatState, getActiveChatId, getRelationshipUpdateMode, RELATIONSHIP_UPDATE_MODES, shouldProcessRegexRelationshipUpdates, stripCoreMarkersForNarrator } from './state-manager.js';
import { syncCombatProfile, isCombatEngaged, getCombatState } from './llm-client.js';
import { parseQuestsFromMemo, extractCurrentTimeStr, cleanMessageContent, cleanToolCallMessage, formatInWorldTime, memoForGmContext, stripPromptInjectionsFromUserText, stripCyoaAndPacingInjections, mergeMemo, applyQuestSyncAndStripMemo, computeDelta } from './memo-processor.js';
import { parseMemoBlocks } from './renderer.js';
import { runRouterPass, saveSceneToLorebook, scanAssistantOutputForKeywords, parseInWorldMinutes, runWorldProgressionPass, updateLorebookEntry, getLorebookManifest, rollbackRouterPass, isRouterRunning, syncDungeonMapsToLocationLorebook, captureActiveDungeonMapHistory } from './router.js';
import { getActiveMapUpdaterSiteRoot, maybeRollbackMapUpdaterForSwipe, runMapUpdaterPass, shouldForceBuildingPopulationPass, stopMapUpdaterPass } from './map-updater.js';
import { maybeRollbackMapEvolutionForSwipe, maybeRunMapEvolution, stopMapEvolutionPass } from './map-evolution.js';
import { formatNarratorSiteActivity } from './map-evolution-lib.js';
import { ensureDungeonMapHistory, previousMapForHistoryArchive, sliceMemoAndMapHistory, syncLiveMemoHistoryAfterSwipe, unshiftMemoAndMapHistory } from './src/state/dungeon-map-history.js';
import { HISTORY_ENTRY_LIMIT } from './src/state/history-retention.js';
import { canCommitPassForChat, createChatCommitGuard, chatCommitResult } from './src/state/pass-affinity.js';
import { logTransaction } from './debug-viewer.js';
import { recordSchedulerEvent } from './swipe-scheduler-debug.js';
import { saveSettings } from './src/app/runtime-bridge.js';
import { runtimeState } from './src/app/runtime-state.js';
import { isPercentFormula, resolveDiceCompare } from './src/state/dice-compare.js';
import { buildCyoaModeBlock, STATE_MEMO_INJECT_PREAMBLE } from './constants.js';
import { buildNarrationBlock, buildPostAftermathTrackerContext, clearNarrationAfterGeneration, markNarrationInjected } from './src/features/tactical-combat/tactical-combat-outcome.js';
import { getPendingNarration, hasPendingNarration } from './src/features/tactical-combat/tactical-combat-store.js';
import {
    LEWD_CHANGED_EVENT,
    resolveLewdCombatTriggerMode,
} from './src/features/lewd-combat/lewd-combat-constants.js';
import { LEWD_COMBAT_RESULT_NOTICE } from './src/features/lewd-combat/lewd-combat-outcome.js';
import {
    consumeDeliveredLewdResolution,
    isLewdStartLatched,
    markLewdResolutionDelivered,
} from './src/features/lewd-combat/lewd-combat-context.js';
import { hasFightingPlayerInMemo, inspectPartyIncapacitation, stripEndedCombatFromMemo } from './src/state/combat-persistence.js';
import { isTacticalCombatMode, isTraditionalCombatMode } from './src/features/combat/combat-mode.js';
import { isCyoaEnabled, isEffectiveSectionEnabled, isLorebookAgentRuntimeActive, isLocationMappingEnabled } from './src/state/section-enabled.js';
import { buildNarrativeModeTags, hasInjectableNarrativePacing } from './src/state/narrative-pacing.js';
import { areClassNamesEquivalent } from './src/features/class-system/class-system-constants.js';
import { buildClassSystemGmSection } from './src/features/class-system/class-system-prompts.js';
import {
    captureClassSystemSnapshot,
    createEmptyClassSystemState,
    getClassSystemState,
    restoreClassSystemSwipeSnapshot,
    rollbackClassSystemToMessage,
    saveClassSystemSnapshot,
    setClassSystemState,
    stampClassSystemSwipeSnapshot,
} from './src/features/class-system/class-system-store.js';
import {
    applyClassSystemAnnotations,
    applyPartyCombatMasteryTicks,
    applyPartyLevelUpMasteryTicks,
    computeActiveClassLoadout,
    evaluateAmbitionStatus,
    syncClassLoadoutToRegistry,
    syncPartyCompanionsIntoState,
} from './src/features/class-system/class-system-engine.js';
import {
    buildClassSystemMemoBlock,
    extractPcIdentityFromMemo,
    replaceClassSystemBlock,
    syncClassSkillsIntoMemo,
    syncCompanionClassHeaderInPartyMemo,
    syncSpeciesInMemo,
} from './src/features/class-system/class-system-memo.js';
export { applyPartyCombatMasteryTicks, applyPartyLevelUpMasteryTicks };
import {
    compileAmbitionChecklistWithAgent,
    compileClassCardWithAgent,
    compilePartyCompanionClasses,
} from './src/features/class-system/class-system-compiler.js';
import {
    compileRaceCardWithAgent,
    compileTransformationFormWithAgent,
    extractPartySpeciesFromMemo,
    extractPcSpeciesFromContext,
    extractSpeciesFromMemo,
    registerRaceDraftInRegistry,
    setCharacterRace,
} from './src/features/class-system/class-system-races.js';
import { loadClassLorebookSummaryForGm } from './src/features/class-system/class-system-lorebooks.js';
import {
    ensureSkillRegistry,
    findSkillClass,
    findSkillForm,
    findSkillRace,
    upsertSkillClass,
    upsertSkillForm,
    upsertSkillRace,
} from './src/features/skill-registry/skill-registry.js';
import { mirrorSkillRegistryToLorebook } from './src/features/skill-registry/skill-lorebook.js';
import {
    buildDungeonRealityInjection,
    buildMappedSitesInjection,
    findLatestDungeonLocation,
    getDungeonMessageText,
    getSiteRootFromLocation,
    looksLikeDungeonSite,
    normalizeDungeonLabel,
    resolveActiveDungeonSite,
    resolveMentionedDungeonSites,
    stripCapturedDungeonMapsFromPrompt,
    stripDungeonRealityBlocksFromPrompt,
} from './dungeon-reality.js';
import { runMapArchitect } from './map-architect.js';
import {
    applyMapArchitectTextOpenerCyoaCaveat,
    buildMapArchitectContinueBrief,
    clearAssistantReasoning,
    createAreaMapCommandIsComplete,
    isMapArchitectTextOpener,
    seedMapArchitectContinueText,
    stripCreateAreaMapCommand,
} from './map-architect-opener.js';
import {
    runHostScriptsBeforeGenerate,
    runHostScriptsAfterGenerate,
    handleHostScriptSwipeRollback,
    syncScriptToolRegistrations,
} from './src/features/scripting/script-host-adapter.js';
export { isPercentFormula, resolveDiceCompare };

const dungeonMissingMapWarnings = new Set();
let _pendingMapArchitectResult = null;
let _mapArchitectTextOpenerBusy = false;
let _mapArchitectNarrationContinue = false;

/** Keep mapped root lore visible while its root is active or named exactly this turn. */
function syncDungeonLoreAgentActivation(settings, dungeonState, currentLocation, mentionedSites = []) {
    const mappedIds = new Set(Object.values(dungeonState?.sites || {}).map(site => site?.entryId).filter(Boolean));
    const activeSite = resolveActiveDungeonSite(dungeonState, currentLocation);
    const wantedIds = new Set([
        activeSite?.entryId,
        ...mentionedSites.map(site => site?.entryId),
    ].filter(Boolean));
    const pinned = new Set(settings.pinnedRouterKeys || []);
    const before = JSON.stringify({
        active: settings.activeRouterKeys || [],
        keyword: settings.keywordActivatedKeys || [],
    });
    settings.activeRouterKeys = (settings.activeRouterKeys || [])
        .filter(id => !mappedIds.has(id) || wantedIds.has(id) || pinned.has(id));
    for (const wantedId of wantedIds) {
        if (!settings.activeRouterKeys.includes(wantedId)) settings.activeRouterKeys.push(wantedId);
    }
    // Exact map-name mentions are owned by this turn's map layer, not the
    // general keyword pool (which supports aliases and substring hits).
    if (Array.isArray(settings.keywordActivatedKeys)) {
        settings.keywordActivatedKeys = settings.keywordActivatedKeys.filter(id => !mappedIds.has(id));
    }
    const after = JSON.stringify({
        active: settings.activeRouterKeys || [],
        keyword: settings.keywordActivatedKeys || [],
    });
    if (before !== after) void saveSettings();
    return activeSite;
}

/** Write plain text back onto a chat message (string or multimodal content). */
function setChatMessageText(msg, text) {
    if (!msg) return;
    if (typeof msg.content === 'string') {
        msg.content = text;
    } else if (Array.isArray(msg.content)) {
        const nonText = msg.content.filter(p => p && p.type !== 'text');
        msg.content = [{ type: 'text', text }, ...nonText];
    }
    if (typeof msg.mes === 'string' || msg.mes == null) {
        msg.mes = text;
    }
}

/**
 * Strip prior CYOA/pacing from older user turns; recover raw typed text on the
 * current user turn so pacing + CYOA + RNG can be freshly re-injected.
 * @param {object[]} chat
 * @param {number} currentUserIdx
 */
function prepareUserMessagesForContextInject(chat, currentUserIdx) {
    if (!Array.isArray(chat)) return;
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m) continue;
        const role = String(m.role || '').toLowerCase();
        const isUser = m.is_user || role === 'user' || role === 'human' || role === 'player';
        if (!isUser) continue;

        const raw = extractTextContent(m);
        if (i === currentUserIdx) {
            setChatMessageText(m, stripPromptInjectionsFromUserText(raw));
        } else {
            const cleaned = stripCyoaAndPacingInjections(raw);
            if (cleaned !== raw) setChatMessageText(m, cleaned);
        }
    }
}

/**
 * Remove leftover CYOA / narrative-pacing tags from the outgoing prompt copy
 * when the State Tracker master toggle is off (do not mutate persisted chat).
 * @param {object[]} chat
 */
function stripLeftoverCyoaAndPacingFromPrompt(chat) {
    if (!Array.isArray(chat)) return;
    for (const m of chat) {
        if (!m) continue;
        const role = String(m.role || '').toLowerCase();
        const isUser = m.is_user || role === 'user' || role === 'human' || role === 'player';
        if (!isUser) continue;
        const raw = extractTextContent(m);
        const cleaned = stripCyoaAndPacingInjections(raw);
        if (cleaned !== raw) setChatMessageText(m, cleaned);
    }
}

/** Resolve ST macros (e.g. {{user}}) in lore text at injection time — storage keeps macros verbatim. */
function substituteLoreMacros(content) {
    if (!content) return '';
    try {
        const substituteParams = SillyTavern.getContext()?.substituteParams;
        return typeof substituteParams === 'function' ? substituteParams(content) : content;
    } catch (_) {
        return content;
    }
}

/**
 * Resolve Control Room / unlocked state for `<end_of_output_footer>`.
 * @param {object} settings
 * @returns {{ enabled: boolean, inner: string }}
 */
function resolveEndOfOutputFooterSection(settings) {
    const library = settings.customSyspromptLibrary || [];
    const override = library.find(p =>
        p.origin === 'unlocked_base'
        && p.baseTag === 'end_of_output_footer'
        && p._chatSetupMember !== false,
    );
    if (override) {
        const raw = String(override.content || '').trim();
        const innerMatch = raw.match(/<end_of_output_footer>([\s\S]*?)<\/end_of_output_footer>/i);
        return { enabled: !!override.enabled, inner: (innerMatch ? innerMatch[1] : raw).trim() };
    }

    const enabled = settings.syspromptModules?.end_of_output_footer !== false;
    if (!enabled) return { enabled: false, inner: '' };

    // Prefer the live Main prompt (already Control-Room-assembled + time-format transforms).
    const mainTa = /** @type {HTMLTextAreaElement|null} */ (document.getElementById('main_prompt_quick_edit_textarea'));
    const mainVal = mainTa?.value || '';
    const liveMatch = mainVal.match(/<end_of_output_footer>([\s\S]*?)<\/end_of_output_footer>/i);
    if (liveMatch) return { enabled: true, inner: liveMatch[1].trim() };

    // Fallback: shipped default body with the same time/date transforms as transformBaseSectionContent.
    let inner = `ALWAYS end every output (even after tool chains) with:
*(Status: [HP]) | (XP: [current]/[next level]) | (Location: [Main, Sub, Sub-sub, etc])*
*Level [X] | [HH:MM AM/PM], Day [X]*
Footer shows ONLY {{user}}'s HP/XP/level/location — never party/NPC status or names.
Location is coarse-to-fine and may be four or more tiers.

- For an unmapped settlement building use Settlement, District, Building.
- Never refer to unmapped BUILDINGs positionally in the footer (e.g. "Main Street, General Store rear loading dock".) Either "Main Street" or "Main Street, General Store" if actually inside.`;
    if (settings.use24hTime) {
        inner = inner.replace(/\[HH:MM AM\/PM\]/g, '[HH:MM] (24-hour clock, NO AM/PM)');
    }
    if (settings.useDdMmYyFormat) {
        inner = inner.replace(/Day\s+\[X\]/g, '[DD/MM/YYYY]');
    }
    return { enabled: true, inner };
}

/**
 * Take only the footer format that follows the first "with" in the section body.
 * @param {string} inner
 * @returns {string}
 */
function extractFooterFormatAfterWith(inner) {
    if (!inner) return '';
    const m = String(inner).match(/\bwith\b\s*:?\s*([\s\S]*)/i);
    return (m ? m[1] : '').trim();
}

/**
 * Stealth end-of-output footer reminder for the first user turn of a chat.
 * Honors System Prompt Control Room enable/disable and uses the live section's
 * format (the part after "with") instead of a hardcoded template.
 * @param {object} settings
 * @returns {string} empty when footer section is disabled or has no format
 */
function buildEndOfOutputFooterReminder(settings) {
    const { enabled, inner } = resolveEndOfOutputFooterSection(settings);
    if (!enabled) return '';

    const afterWith = extractFooterFormatAfterWith(inner);
    if (!afterWith) return '';

    const block = `<end_of_output_footer>
ALWAYS end every output (even after tool chains) with:
${afterWith}
</end_of_output_footer>

`;
    return substituteLoreMacros(block);
}

/** @param {any[]} chat */
function countUserMessagesInChat(chat) {
    if (!Array.isArray(chat)) return 0;
    let n = 0;
    for (const m of chat) {
        if (m?.is_user) {
            n++;
            continue;
        }
        const role = String(m?.role || m?.Role || '').toLowerCase().trim();
        if (role === 'user') n++;
    }
    return n;
}

/** True when this generation is the chat's first user turn (inject footer once). */
function shouldInjectEndOfOutputFooterReminder(chat, content) {
    if (content && content.includes('<end_of_output_footer>')) return false;
    return countUserMessagesInChat(chat) <= 1;
}

// ── Dice naming helpers ────────────────────────────────────────────────────────

export function getDiceToolName() {
    const settings = getSettings();
    return settings.diceD100Mode ? 'RollTheDiceD100' : 'RollTheDice';
}

export function getDiceCommandName() {
    return 'roll';
}

export function getDiceCommandAliases() {
    return ['r'];
}

// ── RNG Engine ─────────────────────────────────────────────────────────────────

export const RNG_QUEUE_LEN = 12;
export const RNG_QUEUE_VERSION = 'v7.0';
export const RNG_QUEUE_TAG_D20 = `[RNG_QUEUE ${RNG_QUEUE_VERSION}]`;
export const RNG_QUEUE_TAG_D100 = `[RNG_QUEUE_d100 ${RNG_QUEUE_VERSION}]`;

export function rollDie(sides) {
    const buf = new Uint32Array(1);
    const limit = Math.floor(4294967296 / sides) * sides;
    let roll;
    do { crypto.getRandomValues(buf); roll = buf[0]; } while (roll >= limit);
    return (roll % sides) + 1;
}

export function makeRngQueue(n, forceD100) {
    const settings = getSettings();
    const d100Mode = forceD100 !== undefined ? !!forceD100 : !!settings.diceD100Mode;
    const len = n !== undefined && n !== RNG_QUEUE_LEN ? n : (d100Mode ? 30 : RNG_QUEUE_LEN);
    const out = [];
    for (let i = 0; i < len; i++) {
        if (d100Mode) {
            out.push({
                d100: rollDie(100),
            });
        } else {
            out.push({
                d20: rollDie(20),
                d4:  rollDie(4),
                d6:  rollDie(6),
                d8:  rollDie(8),
                d10: rollDie(10),
                d12: rollDie(12),
            });
        }
    }
    return out;
}

export function formatRngQueueLine(lineNum, dice, d100Mode = false) {
    if (d100Mode) {
        return `${lineNum}: d100=${dice.d100}`;
    }
    return `${lineNum}: d20=${dice.d20} d4=${dice.d4} d6=${dice.d6} d8=${dice.d8} d10=${dice.d10} d12=${dice.d12}`;
}

export function buildRngBlock(queue, d100Mode = false) {
    const turnId = Date.now();
    const lines = queue.map((dice, i) => formatRngQueueLine(i + 1, dice, d100Mode));
    if (d100Mode) {
        return `${RNG_QUEUE_TAG_D100}\nturn_id=${turnId}\nscope=this_response\n${lines.join('\n')}\n[/RNG_QUEUE_d100]\n\n`;
    }
    return `${RNG_QUEUE_TAG_D20}\nturn_id=${turnId}\nscope=this_response\n${lines.join('\n')}\n[/RNG_QUEUE]\n\n`;
}

// ── Dice rolling ───────────────────────────────────────────────────────────────

/**
 * Rolls a single die-group term (e.g. "2d6kh1", "d20", "3d8dl1") and returns
 * the sum of the kept dice, plus an array of all individual raw rolls.
 * Returns null if the token isn't a valid die-group.
 */
function rollSingleGroup(token) {
    // Matches: optional count, dSides, optional keep/drop op, optional trailing int modifiers
    const regex = /^([1-9]\d*)?d([1-9]\d*)(?:([kd][hl]?)([1-9]\d*))?((?:[+-]\d+)*)$/i;
    const match = token.match(regex);
    if (!match) return null;

    const numDice = match[1] ? parseInt(match[1], 10) : 1;
    const numSides = parseInt(match[2], 10);
    const opType   = match[3] ? match[3].toLowerCase() : null;
    const opCount  = match[4] ? parseInt(match[4], 10) : 0;
    const modifierStr = match[5] || '';

    if (numDice > 100) return null;

    const rolls = [];
    for (let i = 0; i < numDice; i++) rolls.push(rollDie(numSides));

    let keptRolls = [...rolls];
    if (opType && opCount > 0) {
        keptRolls.sort((a, b) => a - b);
        if (opType.startsWith('k')) {
            keptRolls = opType === 'kl'
                ? keptRolls.slice(0, opCount)
                : keptRolls.slice(-opCount);
        } else if (opType.startsWith('d')) {
            keptRolls = opType === 'dh'
                ? keptRolls.slice(0, Math.max(0, numDice - opCount))
                : keptRolls.slice(opCount);
        }
    }

    let modifier = 0;
    const modMatches = modifierStr.match(/[+-]\d+/g);
    if (modMatches) {
        for (const m of modMatches) modifier += parseInt(m, 10);
    }

    return {
        kept: keptRolls.reduce((s, v) => s + v, 0) + modifier,
        rolls,
    };
}

/**
 * Parses and rolls a (possibly compound) dice formula such as:
 *   "1d20+1d4+10"  →  rolls 1d20, rolls 1d4, adds flat 10
 *   "2d6kh1-1"     →  keep-highest-1 of 2d6, subtract 1
 *   "d20+7"        →  simple 1d20 + 7
 *
 * Returns { total: string, rolls: string[] } or null if the formula is invalid.
 * The `rolls` array contains every individual raw die value across all groups,
 * in left-to-right order.
 */
function parseAndRoll(formula) {
    const cleanFormula = formula.replace(/\s+/g, '');

    // Tokenise into signed terms: split on + or - that is NOT inside a die-group's
    // trailing modifier (we re-attach the sign to each token for signed integers).
    // Strategy: split on any + or - that is preceded by a digit (end of a term).
    const tokenRegex = /([+-]?(?:[1-9]\d*)?d[1-9]\d*(?:[kd][hl]?[1-9]\d*)?(?:[+-]\d+)*|[+-]?\d+)/gi;
    const tokens = cleanFormula.match(tokenRegex);

    // Must have at least one token and the whole formula must be covered
    if (!tokens || tokens.join('').replace(/\+/g, '').length !== cleanFormula.replace(/\+/g, '').length) {
        // Fallback: try legacy single-group path for full backwards compat
        return rollSingleGroup(cleanFormula);
    }

    // Need at least one die-group for this to be meaningful
    const hasDie = tokens.some(t => /d/i.test(t));
    if (!hasDie) return null;

    let total = 0;
    const allRolls = [];

    for (const rawToken of tokens) {
        // Determine sign prefix
        const sign   = rawToken.startsWith('-') ? -1 : 1;
        const token  = rawToken.replace(/^[+-]/, '');

        if (/d/i.test(token)) {
            // Die group
            const result = rollSingleGroup(token);
            if (!result) return null;           // malformed — abort entirely
            total += sign * result.kept;
            for (const r of result.rolls) allRolls.push(String(sign < 0 ? -r : r));
        } else {
            // Plain integer
            const n = parseInt(token, 10);
            if (isNaN(n)) return null;
            total += sign * n;
        }
    }

    return {
        total: String(total),
        rolls: allRolls,
    };
}

/**
 * Some callers (usually an LLM tool call) mangle the formula by joining
 * multiple die groups with a comma instead of `+` (e.g. "1d20+1,1d20+1"),
 * often just the same formula repeated. Since the tool only ever returns a
 * single result, we recover by taking the first comma-separated segment
 * that parses as a valid formula, rather than failing the whole roll.
 * Returns the original string unchanged if there's no comma.
 */
function sanitizeFormula(value) {
    if (!value.includes(',')) return value;
    const parts = value.split(',').map(p => p.trim()).filter(Boolean);
    for (const part of parts) {
        if (parseAndRoll(part) || (SillyTavern.libs.droll && SillyTavern.libs.droll.validate(part))) {
            return part;
        }
    }
    return parts[0] || value;
}

export async function doDiceRoll(customDiceFormula, quiet = false) {
    const settings = getSettings();
    const d100Mode = !!settings.diceD100Mode;
    const defaultFormula = d100Mode ? '1d100' : '1d20';
    const nullValue = { total: '', rolls: [] };
    let value = typeof customDiceFormula === 'string' ? customDiceFormula.trim() : defaultFormula;

    if (value === 'custom') {
        const { Popup } = SillyTavern.getContext();
        value = await Popup.show.input('Enter the dice formula:<br><i>(for example, <tt>2d6</tt>)</i>', '', 'Roll', { cancelButton: 'Cancel' });
    }

    if (!value) return nullValue;

    value = sanitizeFormula(value);

    // Try custom/advanced parser first
    const customResult = parseAndRoll(value);
    if (customResult) {
        if (!quiet) {
            const context = SillyTavern.getContext();
            context.sendSystemMessage('generic', `${context.name1} rolls a ${value}. The result is: ${customResult.total} (${customResult.rolls.join(', ')})`, { isSmallSys: true });
        }
        return { ...customResult, formula: value };
    }

    // Fall back to standard droll library
    const droll = SillyTavern.libs.droll;
    if (droll) {
        const isValid = droll.validate(value);
        if (isValid) {
            const result = droll.roll(value);
            if (result) {
                if (!quiet) {
                    const context = SillyTavern.getContext();
                    context.sendSystemMessage('generic', `${context.name1} rolls a ${value}. The result is: ${result.total} (${result.rolls.join(', ')})`, { isSmallSys: true });
                }
                return { total: String(result.total), rolls: result.rolls.map(String), formula: value };
            }
        }
    } else {
        toastr['error']('Dice library (droll) not found.');
    }

    // Failsafe: never return empty/zero — that would auto-fail any DC check.
    toastr['warning'](`Invalid dice formula "${value}" — defaulting to ${defaultFormula}.`);
    const fallbackRoll = rollDie(d100Mode ? 100 : 20);
    if (!quiet) {
        const context = SillyTavern.getContext();
        context.sendSystemMessage('generic', `${context.name1} tried to roll an invalid formula ("${value}"), defaulting to ${defaultFormula}. The result is: ${fallbackRoll}`, { isSmallSys: true });
    }
    return { total: String(fallbackRoll), rolls: [String(fallbackRoll)], formula: defaultFormula, invalidFormula: value };
}

// ── Tool & slash command registration ─────────────────────────────────────────

/**
 * Shared RollTheDice / RollTheDiceD100 action body.
 * @param {object} args
 * @param {{ defaultFormula?: string, forceLte?: boolean, isLegacy?: boolean }} [opts]
 */
async function executeDiceToolAction(args, opts = {}) {
    const isLegacy = !!opts.isLegacy;
    const requestedFormula = args?.formula || opts.defaultFormula || (isLegacy ? '1d6' : '1d20');
    const roll = await doDiceRoll(requestedFormula, true);
    const total = parseInt(roll.total) || 0;
    const formula = roll.formula || requestedFormula;
    const invalidNote = roll.invalidFormula
        ? ` (requested formula "${roll.invalidFormula}" was invalid, defaulted to ${formula})`
        : '';

    if (isLegacy) {
        return (args.who
            ? `${args.who} rolls a ${formula}. The result is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`
            : `The result of a ${formula} roll is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`) + invalidNote;
    }

    const dc = Number(args?.dc) || 0;
    const compare = opts.forceLte ? 'lte' : resolveDiceCompare(args?.compare, formula);
    const forStr = args.for ? ` (${args.for})` : ''
    let result = (args.who
        ? `${args.who}${forStr} rolls a ${formula} against DC ${dc}. The result is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`
        : `The result${forStr} of a ${formula} roll against DC ${dc} is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`) + invalidNote;

    if (dc > 0) {
        if (compare === 'lte') {
            const success = total <= dc;
            result += ` (Result: ${total} ≤ ${dc}% → ${success ? 'HIT' : 'MISS'})`;
        } else {
            const success = total >= dc;
            result += ` (Result: ${success ? 'SUCCESS' : 'FAILURE'})`;
        }
    }
    return result;
}

export function registerMapArchitectTool() {
    try {
        const ctx = SillyTavern.getContext();
        const { registerFunctionTool, unregisterFunctionTool } = ctx;
        if (!registerFunctionTool || !unregisterFunctionTool) return;
        unregisterFunctionTool('CreateDungeonMap');
        unregisterFunctionTool('CreateAreaMap');

        const settings = getSettings();
        if (!isLocationMappingEnabled(settings)) return;
        if (isMapArchitectTextOpener(settings)) return;
        registerFunctionTool({
            name: 'CreateAreaMap',
            displayName: 'Map Architect',
            description: 'Create and save one private objective map. You are also a soft map editor: a map may be created and attached from anywhere, without moving the player and without first creating a BUILDING. For a standalone map, omit attachTo. For a nested map, set attachTo.site to the exact existing parent map and attachTo.cell to the exact parent AREA that receives the gateway. site names the new child map; attachTo.cell names where it belongs, so similar names such as Cellar Crypt and Cellar Crypt Dungeon remain different. Example: site="Cellar Crypt Dungeon", attachTo={site:"Malarkey Monument", cell:"Cellar Crypt"}. Request only DUNGEON, INTERIOR, or SETTLEMENT; runtime creates/promotes the appropriate SUB* gateway, canonical path, host metadata, and inactive-parent edit. Explicit attachTo never changes the Location footer or implies entry. Nesting is limited to three mapped levels. If attachTo is omitted while a mapped site is active, runtime may use the active cell as shorthand. Never create placeholder structures, move the party merely to authorize creation, map OBJECT props/wilderness/roads/districts, or call again after success. include[] remains creation-only for a new SETTLEMENT that absorbs exact standalone DUNGEON/INTERIOR peers.',
            parameters: {
                type: 'object',
                properties: {
                    site: { type: 'string', description: 'Name of the map being created. For a new dungeon/interior you are about to enter, invent this name now — it does not need to match the current Location footer. After the map is saved, copy this exact name into the footer. Never translate an already-mapped name.' },
                    entrance: { type: 'string', description: 'Exact first area inside the new map: a gate, threshold, landing, door, square, or docks. Never translate it. Explicit offsite attachment leaves it UNREVEALED; active-location creation marks it VISITED.' },
                    kind: { type: 'string', enum: ['DUNGEON', 'SETTLEMENT', 'INTERIOR'], description: 'DUNGEON = high-risk room-scale site. INTERIOR = significant lower-risk multi-room site. SETTLEMENT = city/town/village district-scale graph.' },
                    scale: { type: 'string', enum: ['SMALL', 'MEDIUM', 'LARGE'], description: 'Geographic size, not danger. DUNGEON: SMALL 4-7 rooms, MEDIUM 7-12, LARGE 12-20. SETTLEMENT: SMALL 4-7 districts, MEDIUM 6-10, LARGE 8-14.' },
                    threat: { type: 'string', enum: ['NONE', 'LOW', 'MODERATE', 'HIGH', 'DEADLY'], description: 'Site danger for occupancy and trap density. NONE forbids invented active danger. Independent of party level and scale.' },
                    prompt: { type: 'string', description: 'Complete private map-generation guidance: purpose/history, topology, expected inhabitants or danger, tone, and anything that must not be contradicted. This can be detailed. Prompt facts do not by themselves grant player knowledge.' },
                    brief_description: { type: 'string', description: 'Brief current description of the site (1–2 sentences: what it is, notable features, typical atmosphere). Stored as the Location CORE General field, and as parent SUBDUNGEON/SUBINTERIOR gateway detail. Do not copy the full prompt.' },
                    attachTo: {
                        type: 'object',
                        additionalProperties: false,
                        description: 'Optional structural address for a nested map. Use it from any player location. Omit it only for a standalone map or when deliberately using the active-cell shorthand.',
                        properties: {
                            site: { type: 'string', description: 'Exact canonical name/path of the existing parent map being edited.' },
                            cell: { type: 'string', description: 'Exact existing AREA name on the parent map that receives the new map gateway. No BUILDING or asset is required.' },
                        },
                        required: ['site', 'cell'],
                    },
                    include: { type: 'array', items: { type: 'string' }, description: 'Optional only for first creation of a SETTLEMENT. Exact existing mapped DUNGEON/INTERIOR names to absorb as SUBDUNGEON/SUBINTERIOR peers.' },
                },
                required: ['site', 'entrance', 'kind', 'scale', 'threat', 'prompt', 'brief_description'],
            },
            action: async args => runMapArchitect(args),
            // Map Architect owns one persistent lifecycle toast. Returning no
            // tool-call message prevents SillyTavern from showing a duplicate.
            formatMessage: () => '',
        });
    } catch (error) {
        console.warn('[RPG Tracker] Could not register Map Architect tool:', error);
    }
}

/** Unregister CreateAreaMap and abort Map Updater / Map Evolution when Persistent Maps is off. */
export function syncLocationMappingRuntime() {
    registerMapArchitectTool();
    if (isLocationMappingEnabled(getSettings())) return;
    stopMapUpdaterPass();
    stopMapEvolutionPass();
    if (runtimeState.hasActiveDungeonMap) {
        runtimeState.hasActiveDungeonMap = false;
        globalThis._rpgSyncAgentImmersionUi?.();
        void globalThis._rpgRefreshImmersionView?.();
    }
}

/**
 * Narrator-callable tool: open the tactical board and begin an encounter for
 * the current scene. The board itself is the focus; the tool returns a short
 * status string to the model.
 */
const TACTICAL_COMBAT_FAILURE_COOLDOWN_MS = 30 * 1000;
const _tacticalCombatToolFailureUntil = new Map();
let _tacticalCombatToolSyncBound = false;
let _tacticalCombatToolRegistered = false;

const TRADITIONAL_COMBAT_FAILURE_COOLDOWN_MS = 30 * 1000;
const _traditionalCombatToolFailureUntil = new Map();
let _traditionalCombatToolSyncBound = false;
let _traditionalCombatToolRegistered = false;

function bindTacticalCombatToolSync() {
    if (_tacticalCombatToolSyncBound || typeof document === 'undefined') return;
    _tacticalCombatToolSyncBound = true;
    document.addEventListener('rt_tactical_combat_changed', () => syncTacticalCombatToolRegistration());
}

function bindTraditionalCombatToolSync() {
    if (_traditionalCombatToolSyncBound || typeof document === 'undefined') return;
    _traditionalCombatToolSyncBound = true;
    document.addEventListener('rt_traditional_combat_changed', () => syncTraditionalCombatToolRegistration());
}

/** Runtime prompt override: once [COMBAT] exists, regular combat narration is prohibited. */
export function buildTacticalCombatRuntimeOverride(settings) {
    try {
        const chatId = getActiveChatId();
        const board = settings.tacticalCombatByChat?.[chatId];
        // An active board owns the fight even if the style was changed by an
        // older save or an external integration. The mode-switch guard prevents
        // this in the UI, but the narrator must never start narrating over it.
        if (board?.status === 'active') {
            return `[TACTICAL_COMBAT_OVERRIDE]\nTactical Combat is currently being resolved on the board. Do not narrate attacks, damage, Willpower loss, mental defeats, initiative, saves, enemy turns, or the outcome. Do not call StartTacticalCombat again. If the player writes in chat, acknowledge that the fight is paused on the tactical board and wait for its result.\n[/TACTICAL_COMBAT_OVERRIDE]\n\n`;
        }
        if (board?.finalization?.finalizing) return '';
        if (!isTacticalCombatMode(settings)) return '';
        if (hasPendingNarration(settings, chatId)) return '';
        if (!hasFightingPlayerInMemo(settings.currentMemo)) return '';
        const combatState = getCombatState(settings.currentMemo);
        if (combatState === 'absent' || combatState === 'ended') return '';
        if (combatState !== 'engaged') {
            return `[DORMANT_ENCOUNTER]\nA potential encounter roster is present in [COMBAT] (COMBAT STATE: DORMANT). This is Beat 1 — the prelude/standoff. Narrate the threat and stop for the player's reaction; do not roll initiative or simulate attacks. Do not call StartTacticalCombat unless the player's current input initiates hostilities or the NPCs attack in response to this turn. Never introduce a fresh enemy group and call the tool in the same turn; prelude first, engagement next turn.\n[/DORMANT_ENCOUNTER]\n\n`;
        }
        const hasTool = isEffectiveSectionEnabled('tactical_combat', settings)
            && settings.tacticalCombatAutoStartOnHostility !== false;
        const instruction = hasTool
            ? 'Call the StartTacticalCombat function tool exactly once now. Do not narrate attacks, damage, Willpower loss, mental defeats, initiative, saves, enemy turns, or any combat resolution. After the tool opens the board, wait for the player.'
            : 'Do not narrate attacks, damage, Willpower loss, mental defeats, initiative, saves, enemy turns, or any combat resolution. Automatic tactical start is disabled or the tool is unavailable; tell the player to open the Tactical Combat board from the tracker header or Settings; the board owns this fight.';
        return `[TACTICAL_COMBAT_OVERRIDE]\nTactical Combat is enabled and [COMBAT] is engaged. ${instruction}\nNever continue a combat scene narratively while this override is present.\n[/TACTICAL_COMBAT_OVERRIDE]\n\n`;
    } catch (_) {
        return '';
    }
}

/** Runtime prompt override for the no-grid traditional board. */
export function buildTraditionalCombatRuntimeOverride(settings) {
    try {
        const chatId = getActiveChatId();
        const board = settings.traditionalCombatByChat?.[chatId];
        if (board?.status === 'active') {
            return `[TRADITIONAL_COMBAT_OVERRIDE]\nTraditional Combat is currently being resolved on the board. Do not narrate attacks, damage, Willpower loss, mental defeats, initiative, saves, enemy turns, or the outcome. Do not call StartTraditionalCombat again. If the player writes in chat, acknowledge that the fight is paused on the traditional board and wait for its result.\n[/TRADITIONAL_COMBAT_OVERRIDE]\n\n`;
        }
        if (!isTraditionalCombatMode(settings)) return '';
        if (board?.finalization?.finalizing) return '';
        if (hasPendingNarration(settings, chatId)) return '';
        if (!hasFightingPlayerInMemo(settings.currentMemo)) return '';
        const combatState = getCombatState(settings.currentMemo);
        if (combatState === 'absent' || combatState === 'ended') return '';
        if (combatState !== 'engaged') {
            return `[DORMANT_ENCOUNTER]\nA potential encounter roster is present in [COMBAT] (COMBAT STATE: DORMANT). This is Beat 1 — the prelude/standoff. Narrate the threat and stop for the player's reaction; do not roll initiative or simulate attacks. Do not call StartTraditionalCombat unless the player's current input initiates hostilities or the NPCs attack in response to this turn. Never introduce a fresh enemy group and call the tool in the same turn; prelude first, engagement next turn.\n[/DORMANT_ENCOUNTER]\n\n`;
        }
        const hasTool = isEffectiveSectionEnabled('traditional_combat', settings)
            && settings.traditionalCombatAutoStartOnHostility !== false;
        const instruction = hasTool
            ? 'Call the StartTraditionalCombat function tool exactly once now. Do not narrate attacks, damage, Willpower loss, mental defeats, initiative, saves, enemy turns, or any combat resolution. After the tool opens the board, wait for the player.'
            : 'Do not narrate attacks, damage, Willpower loss, mental defeats, initiative, saves, enemy turns, or any combat resolution. Automatic traditional start is disabled or the tool is unavailable; tell the player to open the Traditional Combat board from the tracker header or Settings; the board owns this fight.';
        return `[TRADITIONAL_COMBAT_OVERRIDE]\nTraditional Combat is selected and [COMBAT] is engaged. ${instruction}\nNever continue a combat scene narratively while this override is present.\n[/TRADITIONAL_COMBAT_OVERRIDE]\n\n`;
    } catch (_) {
        return '';
    }
}

function tacticalCombatToolConfigured() {
    try {
        const s = getSettings();
        return isTacticalCombatMode(s) && isEffectiveSectionEnabled('tactical_combat', s);
    } catch (_) {
        return false;
    }
}

function tacticalCombatToolCoolingDown(chatId) {
    const until = Number(_tacticalCombatToolFailureUntil.get(String(chatId || '')) || 0);
    return Date.now() < until;
}

function tacticalCombatToolAvailable() {
    try {
        if (!tacticalCombatToolConfigured()) return false;
        const s = getSettings();
        const chatId = getActiveChatId();
        if (!chatId) return false;
        const board = s.tacticalCombatByChat?.[chatId];
        if (board?.status === 'active' || board?.finalization?.finalizing) return false;
        if (hasPendingNarration(s, chatId)) return false;
        if (!hasFightingPlayerInMemo(s.currentMemo)) return false;
        if (s.tacticalCombatAutoStartOnHostility === false) return false;
        if (s.tacticalCombatEncounterSource === 'existing') {
            const rosterState = getCombatState(s.currentMemo);
            if (rosterState === 'absent' || rosterState === 'ended') return false;
        }
        return !tacticalCombatToolCoolingDown(chatId);
    } catch (_) {
        return false;
    }
}

/**
 * Keep the tool in the host registry whenever Tactical Combat and its narrator
 * component are enabled. shouldRegister() limits actual exposure to active
 * [COMBAT] turns; this sync removes it while a board encounter is running or
 * during a failure cooldown.
 */
let _tacticalCombatToolRegKey = '';
let _traditionalCombatToolRegKey = '';

export function syncTacticalCombatToolRegistration() {
    bindTacticalCombatToolSync();
    try {
        const s = getSettings();
        const chatId = getActiveChatId();
        const board = s.tacticalCombatByChat?.[chatId];
        const boardActive = board?.status === 'active' || !!board?.finalization?.finalizing;
        const pendingResult = hasPendingNarration(s, chatId);
        const partyCanFight = hasFightingPlayerInMemo(s.currentMemo);
        const rosterState = getCombatState(s.currentMemo);
        const waitingForExistingRoster = s.tacticalCombatEncounterSource === 'existing'
            && (rosterState === 'absent' || rosterState === 'ended');
        const coolingDown = tacticalCombatToolCoolingDown(chatId);
        const shouldExist = tacticalCombatToolConfigured()
            && s.tacticalCombatAutoStartOnHostility !== false
            && !boardActive
            && !pendingResult
            && partyCanFight
            && !waitingForExistingRoster
            && !coolingDown;
        const requirePcKey = s.combatRequirePcInvolvement === true ? 'pc_only' : 'any';
        if (shouldExist && (!_tacticalCombatToolRegistered || _tacticalCombatToolRegKey !== requirePcKey)) {
            registerTacticalCombatTool();
            _tacticalCombatToolRegKey = requirePcKey;
        } else if (!shouldExist) {
            unregisterTacticalCombatTool();
            _tacticalCombatToolRegKey = '';
        }
    } catch (error) {
        console.warn('[RPG Tracker] Could not sync Tactical Combat tool registration:', error);
    }
}

export function registerTacticalCombatTool() {
    try {
        const ctx = SillyTavern.getContext();
        const { registerFunctionTool, unregisterFunctionTool } = ctx;
        if (!registerFunctionTool || !unregisterFunctionTool) return;
        const requirePc = getSettings()?.combatRequirePcInvolvement === true;
        const pcRule = requirePc
            ? ' PC Involvement Rule (ENABLED): Do NOT call this tool unless {{user}} personally declares a hostile action or is directly attacked/targeted — resolve companion-only or bystander skirmishes narratively instead.'
            : ' PC Participation: If party companions engage enemies while {{user}} refuses to fight, stands back, or is undecided/changing sides, set pcParticipation to "observer" so {{user}} enters as a non-combatant observer whom enemies do not target.';
        unregisterFunctionTool('StartTacticalCombat');
        registerFunctionTool({
            name: 'StartTacticalCombat',
            displayName: 'Tactical Combat',
            description: `Open the tactical combat board and begin a grid encounter for the current scene. Follow the Two-Beat Encounter Rule. Beat 1 — Prelude (DO NOT CALL): when enemies first appear, are spotted, block the path, or set up an ambush, narrate the introduction and stop for the player to react; the State Tracker records COMBAT STATE: DORMANT. Never introduce new enemies and call this tool in the same turn unless the player's immediately preceding message already declared an attack, hostile spell, charge, or ambush. Beat 2 — Engagement (CALL): call this only when a real fight begins: the player declares a concrete hostile action, a prelude standoff/parley breaks into blows, or [COMBAT] explicitly says COMBAT STATE: HOSTILE or ACTIVE.${pcRule} Do not call it for mere enemy presence, threats, standoffs, negotiation, intimidation, surrender offers, or a COMBAT STATE: DORMANT block. Do not call it merely to inspect the board; the board can also be opened from the tracker header. If an encounter is already active, this reopens it instead of starting another. If the player declared a concrete opening action (a spell, ambush, charge, or attack), copy it into openingAction and do not resolve it narratively. After calling, do not resolve the fight yourself.`,
            parameters: {
                $schema: 'http://json-schema.org/draft-04/schema#',
                type: 'object',
                properties: {
                    title: { type: 'string', description: 'Optional short encounter title, e.g. "Ambush at the Gatehouse".' },
                    location: { type: 'string', description: 'Optional exact current location, if the footer/memo is ambiguous.' },
                    description: { type: 'string', description: 'Optional 1–3 sentence setup for the encounter brief.' },
                    reason: { type: 'string', description: 'Optional short reason the fight started, used as extra context for the encounter architect.' },
                    openingAction: { type: 'string', description: 'If the player’s immediately preceding message declared a concrete opening action, copy it verbatim here. The board resolves it before normal turns. Do not resolve it yourself.' },
                    openingTarget: { type: 'string', description: 'Optional exact target name or id for the opening action.' },
                    openingSkill: { type: 'string', description: 'Optional exact spell, skill, or item name used in the opening action.' },
                    surprise: { type: 'boolean', description: 'True when the player’s opening action catches the enemy off guard (ambush, sneak attack, sudden assault). The enemy loses its first activation.' },
                    enemyNames: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Exact present enemy instances established in the current scene (e.g. ["Iron Golem"] for a solo 3v1 boss, ["Goblin", "Goblin"] for two Goblins, or ["Captain Vane", "City Guard"]). List ONLY enemies already present; never pad or invent extra foes.',
                    },
                    rosterLocked: {
                        type: 'boolean',
                        description: 'Set true whenever the exact enemy roster and headcount are already established in the scene or [COMBAT] so the encounter architect must not add extra enemies.',
                    },
                    engagementRange: {
                        type: 'string',
                        enum: ['close', 'medium', 'far'],
                        description: 'Optional starting separation matching the fiction: "close" (ambush/indoors/melee standoff), "medium" (standard room/street), or "far" (open field/snipers).',
                    },
                    pcParticipation: {
                        type: 'string',
                        enum: ['active', 'observer'],
                        description: 'Set to "observer" when companions/allies start a fight while {{user}} is standing back, unwilling to fight, or undecided/changing sides. Defaults to "active".',
                    },
                },
                required: [],
            },
            shouldRegister: tacticalCombatToolAvailable,
            stealth: false,
            action: async args => {
                const chatId = getActiveChatId();
                const liveSettings = getSettings();
                if (liveSettings?.combatRequirePcInvolvement === true && String(args?.pcParticipation || '').toLowerCase() === 'observer') {
                    return 'Tactical Combat skipped because "Only auto-start combat when {{user}} is directly involved" is enabled and {{user}} is not fighting. Resolve the companion skirmish narratively (the player can still open the board manually if they choose to join).';
                }
                unregisterTacticalCombatTool();
                try {
                    const { startTacticalCombatFromNarrator } = await import('./src/features/tactical-combat/tactical-combat-ui.js');
                    const result = await startTacticalCombatFromNarrator(args || {}, { source: liveSettings.tacticalCombatEncounterSource || 'auto' });
                    if (!result?.ok) {
                        _tacticalCombatToolFailureUntil.set(String(chatId || ''), Date.now() + TACTICAL_COMBAT_FAILURE_COOLDOWN_MS);
                    } else {
                        _tacticalCombatToolFailureUntil.delete(String(chatId || ''));
                    }
                    return result.message;
                } catch (error) {
                    _tacticalCombatToolFailureUntil.set(String(chatId || ''), Date.now() + TACTICAL_COMBAT_FAILURE_COOLDOWN_MS);
                    return `Tactical Combat could not start: ${error?.message || error}`;
                }
            },
            formatMessage: () => 'Tactical Combat: the board is open. Resolve the encounter on the grid; the result will return to the narrator when combat ends.',
        });
        _tacticalCombatToolRegistered = true;
    } catch (error) {
        console.warn('[RPG Tracker] Could not register Tactical Combat tool:', error);
    }
}

export function unregisterTacticalCombatTool() {
    try {
        SillyTavern.getContext().unregisterFunctionTool?.('StartTacticalCombat');
    } catch (error) {
        console.warn('[RPG Tracker] Could not unregister Tactical Combat tool:', error);
    }
    _tacticalCombatToolRegistered = false;
}

function traditionalCombatToolConfigured() {
    try {
        const s = getSettings();
        return isTraditionalCombatMode(s) && isEffectiveSectionEnabled('traditional_combat', s);
    } catch (_) {
        return false;
    }
}

function traditionalCombatToolCoolingDown(chatId) {
    const until = Number(_traditionalCombatToolFailureUntil.get(String(chatId || '')) || 0);
    return Date.now() < until;
}

function traditionalCombatToolAvailable() {
    try {
        if (!traditionalCombatToolConfigured()) return false;
        const s = getSettings();
        const chatId = getActiveChatId();
        if (!chatId) return false;
        const board = s.traditionalCombatByChat?.[chatId];
        if (board?.status === 'active' || board?.finalization?.finalizing) return false;
        if (hasPendingNarration(s, chatId)) return false;
        if (!hasFightingPlayerInMemo(s.currentMemo)) return false;
        if (s.traditionalCombatAutoStartOnHostility === false) return false;
        if (s.traditionalCombatEncounterSource === 'existing') {
            const rosterState = getCombatState(s.currentMemo);
            if (rosterState === 'absent' || rosterState === 'ended') return false;
        }
        return !traditionalCombatToolCoolingDown(chatId);
    } catch (_) {
        return false;
    }
}

export function syncTraditionalCombatToolRegistration() {
    bindTraditionalCombatToolSync();
    try {
        const s = getSettings();
        const chatId = getActiveChatId();
        const board = s.traditionalCombatByChat?.[chatId];
        const boardActive = board?.status === 'active' || !!board?.finalization?.finalizing;
        const pendingResult = hasPendingNarration(s, chatId);
        const partyCanFight = hasFightingPlayerInMemo(s.currentMemo);
        const rosterState = getCombatState(s.currentMemo);
        const waitingForExistingRoster = s.traditionalCombatEncounterSource === 'existing'
            && (rosterState === 'absent' || rosterState === 'ended');
        const coolingDown = traditionalCombatToolCoolingDown(chatId);
        const shouldExist = traditionalCombatToolConfigured()
            && s.traditionalCombatAutoStartOnHostility !== false
            && !boardActive
            && !pendingResult
            && partyCanFight
            && !waitingForExistingRoster
            && !coolingDown;
        const requirePcKey = s.combatRequirePcInvolvement === true ? 'pc_only' : 'any';
        if (shouldExist && (!_traditionalCombatToolRegistered || _traditionalCombatToolRegKey !== requirePcKey)) {
            registerTraditionalCombatTool();
            _traditionalCombatToolRegKey = requirePcKey;
        } else if (!shouldExist) {
            unregisterTraditionalCombatTool();
            _traditionalCombatToolRegKey = '';
        }
    } catch (error) {
        console.warn('[RPG Tracker] Could not sync Traditional Combat tool registration:', error);
    }
}

export function registerTraditionalCombatTool() {
    try {
        const ctx = SillyTavern.getContext();
        const { registerFunctionTool, unregisterFunctionTool } = ctx;
        if (!registerFunctionTool || !unregisterFunctionTool) return;
        const requirePc = getSettings()?.combatRequirePcInvolvement === true;
        const pcRule = requirePc
            ? ' PC Involvement Rule (ENABLED): Do NOT call this tool unless {{user}} personally declares a hostile action or is directly attacked/targeted — resolve companion-only or bystander skirmishes narratively instead.'
            : ' PC Participation: If party companions engage enemies while {{user}} refuses to fight, stands back, or is undecided/changing sides, set pcParticipation to "observer" so {{user}} enters as a non-combatant observer whom enemies do not target.';
        unregisterFunctionTool('StartTraditionalCombat');
        registerFunctionTool({
            name: 'StartTraditionalCombat',
            displayName: 'Traditional Combat',
            description: `Open the traditional turn-based combat board and begin an encounter for the current scene. Follow the Two-Beat Encounter Rule. Beat 1 — Prelude (DO NOT CALL): when enemies first appear, are spotted, block the path, or set up an ambush, narrate the introduction and stop for the player to react; the State Tracker records COMBAT STATE: DORMANT. Never introduce new enemies and call this tool in the same turn unless the player's immediately preceding message already declared an attack, hostile spell, charge, or ambush. Beat 2 — Engagement (CALL): call this only when a real fight begins: the player declares a concrete hostile action, a prelude standoff/parley breaks into blows, or [COMBAT] explicitly says COMBAT STATE: HOSTILE or ACTIVE.${pcRule} Do not call it for mere enemy presence, threats, standoffs, negotiation, intimidation, surrender offers, or a COMBAT STATE: DORMANT block. Do not call it merely to inspect the board. If an encounter is already active, this reopens it instead of starting another. If the player declared a concrete opening action, copy it into openingAction and do not resolve it narratively. After calling, do not resolve the fight yourself.`,
            parameters: {
                $schema: 'http://json-schema.org/draft-04/schema#',
                type: 'object',
                properties: {
                    title: { type: 'string', description: 'Optional short encounter title, e.g. "Ambush at the Gatehouse".' },
                    location: { type: 'string', description: 'Optional exact current location, if the footer/memo is ambiguous.' },
                    description: { type: 'string', description: 'Optional 1–3 sentence setup for the encounter brief.' },
                    reason: { type: 'string', description: 'Optional short reason the fight started, used as extra context for the encounter architect.' },
                    openingAction: { type: 'string', description: 'If the player’s immediately preceding message declared a concrete opening action, copy it verbatim here. The board resolves it before normal turns. Do not resolve it yourself.' },
                    openingTarget: { type: 'string', description: 'Optional exact target name or id for the opening action.' },
                    openingSkill: { type: 'string', description: 'Optional exact spell, skill, or item name used in the opening action.' },
                    surprise: { type: 'boolean', description: 'True when the player’s opening action catches the enemy off guard (ambush, sneak attack, sudden assault). The enemy loses its first activation.' },
                    enemyNames: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Exact present enemy instances established in the current scene (e.g. ["Iron Golem"] for a solo 3v1 boss, ["Goblin", "Goblin"] for two Goblins). List ONLY enemies already present; never pad or invent extra foes.',
                    },
                    rosterLocked: {
                        type: 'boolean',
                        description: 'Set true whenever the exact enemy roster and headcount are already established in the scene or [COMBAT] so the encounter architect must not add extra enemies.',
                    },
                    pcParticipation: {
                        type: 'string',
                        enum: ['active', 'observer'],
                        description: 'Set to "observer" when companions/allies start a fight while {{user}} is standing back, unwilling to fight, or undecided/changing sides. Defaults to "active".',
                    },
                },
                required: [],
            },
            shouldRegister: traditionalCombatToolAvailable,
            stealth: false,
            action: async args => {
                const chatId = getActiveChatId();
                const liveSettings = getSettings();
                if (liveSettings?.combatRequirePcInvolvement === true && String(args?.pcParticipation || '').toLowerCase() === 'observer') {
                    return 'Traditional Combat skipped because "Only auto-start combat when {{user}} is directly involved" is enabled and {{user}} is not fighting. Resolve the companion skirmish narratively (the player can still open the board manually if they choose to join).';
                }
                unregisterTraditionalCombatTool();
                try {
                    const { startTraditionalCombatFromNarrator } = await import('./src/features/traditional-combat/traditional-combat-ui.js');
                    const result = await startTraditionalCombatFromNarrator(args || {}, { source: liveSettings.traditionalCombatEncounterSource || 'auto' });
                    if (!result?.ok) {
                        _traditionalCombatToolFailureUntil.set(String(chatId || ''), Date.now() + TRADITIONAL_COMBAT_FAILURE_COOLDOWN_MS);
                    } else {
                        _traditionalCombatToolFailureUntil.delete(String(chatId || ''));
                    }
                    return result.message;
                } catch (error) {
                    _traditionalCombatToolFailureUntil.set(String(chatId || ''), Date.now() + TRADITIONAL_COMBAT_FAILURE_COOLDOWN_MS);
                    return `Traditional Combat could not start: ${error?.message || error}`;
                }
            },
            formatMessage: () => 'Traditional Combat: the board is open. Choose actions and targets; the result will return to the narrator when combat ends.',
        });
        _traditionalCombatToolRegistered = true;
    } catch (error) {
        console.warn('[RPG Tracker] Could not register Traditional Combat tool:', error);
    }
}

export function unregisterTraditionalCombatTool() {
    try {
        SillyTavern.getContext().unregisterFunctionTool?.('StartTraditionalCombat');
    } catch (error) {
        console.warn('[RPG Tracker] Could not unregister Traditional Combat tool:', error);
    }
    _traditionalCombatToolRegistered = false;
}

const LEWD_COMBAT_FAILURE_COOLDOWN_MS = 30 * 1000;
const _lewdCombatToolFailureUntil = new Map();
let _lewdCombatToolSyncBound = false;
let _lewdCombatUserTurnBound = false;
let _lewdCombatToolRegistered = false;

function bindLewdCombatToolSync() {
    if (!_lewdCombatToolSyncBound && typeof document !== 'undefined') {
        _lewdCombatToolSyncBound = true;
        document.addEventListener(LEWD_CHANGED_EVENT, () => syncLewdCombatToolRegistration());
    }
    // Only a player MESSAGE_SENT acknowledges the aftermath. GENERATION_STARTED
    // (including swipes/continues) and GENERATION_ENDED must never release the
    // latch, otherwise a swipe could re-arm StartLewdCombat. Retry binding on a
    // later sync if the host bridge was not ready yet.
    if (_lewdCombatUserTurnBound) return;
    try {
        const ctx = globalThis.SillyTavern?.getContext?.();
        const eventSource = ctx?.eventSource;
        const eventTypes = ctx?.eventTypes || ctx?.event_types;
        const sent = eventTypes?.MESSAGE_SENT;
        if (eventSource && typeof eventSource.on === 'function' && sent) {
            eventSource.on(sent, () => onLewdUserTurn());
            _lewdCombatUserTurnBound = true;
        }
    } catch (_) {
        // No host event bridge (unit tests); a later sync retries.
    }
}

/**
 * User-turn entry point: acknowledge a delivered aftermath, then refresh the
 * tool registration. Exported for the host wiring and regression tests.
 */
export function onLewdUserTurn() {
    try {
        const s = getSettings();
        const chatId = getActiveChatId();
        if (chatId) consumeDeliveredLewdResolution(s, chatId);
    } catch (error) {
        if (getSettings()?.debugMode) console.warn('[RPG Tracker] Lewd Combat latch release failed:', error);
    }
    syncLewdCombatToolRegistration();
    syncScriptToolRegistrations();
}

/** Lewd Combat is opt-in twice: module setting + Narrator Configuration section. */
export function lewdCombatToolConfigured() {
    try {
        const s = getSettings();
        return !!s.lewdCombatEnabled && isEffectiveSectionEnabled('lewd_combat', s);
    } catch (_) {
        return false;
    }
}

function lewdCombatToolCoolingDown(chatId) {
    const until = Number(_lewdCombatToolFailureUntil.get(String(chatId || '')) || 0);
    return Date.now() < until;
}

function lewdCombatToolAvailable() {
    try {
        if (!lewdCombatToolConfigured()) return false;
        const s = getSettings();
        const chatId = getActiveChatId();
        if (!chatId) return false;
        const board = s.lewdCombatByChat?.[chatId];
        if (board?.status === 'active' || board?.finalization?.finalizing) return false;
        if (isLewdStartLatched(s, chatId).latched) return false;
        if (hasPendingNarration(s, chatId)) return false;
        if (s.tacticalCombatByChat?.[chatId]?.status === 'active') return false;
        if (s.traditionalCombatByChat?.[chatId]?.status === 'active') return false;
        return !lewdCombatToolCoolingDown(chatId);
    } catch (_) {
        return false;
    }
}

/**
 * Keep StartLewdCombat registered exactly while the opt-in module and its
 * narrator section are enabled and no board/result owns this chat.
 */
export function syncLewdCombatToolRegistration() {
    bindLewdCombatToolSync();
    try {
        const s = getSettings();
        const chatId = getActiveChatId();
        const board = s.lewdCombatByChat?.[chatId];
        const boardActive = board?.status === 'active' || !!board?.finalization?.finalizing;
        const pendingResult = hasPendingNarration(s, chatId);
        const coolingDown = lewdCombatToolCoolingDown(chatId);
        const latched = !!chatId && isLewdStartLatched(s, chatId).latched;
        const shouldExist = lewdCombatToolConfigured()
            && !!chatId
            && !boardActive
            && !latched
            && !pendingResult
            && s.tacticalCombatByChat?.[chatId]?.status !== 'active'
            && s.traditionalCombatByChat?.[chatId]?.status !== 'active'
            && !coolingDown;
        if (shouldExist && !_lewdCombatToolRegistered) registerLewdCombatTool();
        else if (!shouldExist) unregisterLewdCombatTool();
    } catch (error) {
        console.warn('[RPG Tracker] Could not sync Lewd Combat tool registration:', error);
    }
}

export function registerLewdCombatTool() {
    try {
        const ctx = SillyTavern.getContext();
        const { registerFunctionTool, unregisterFunctionTool } = ctx;
        if (!registerFunctionTool || !unregisterFunctionTool) return;
        unregisterFunctionTool('StartLewdCombat');
        const triggerMode = resolveLewdCombatTriggerMode(getSettings()?.lewdCombatTriggerMode);
        const triggerNote = triggerMode === 'competitions'
            ? 'The current trigger mode is competitions: call this ONLY when the player initiates an intimate competition with stakes and a winner, and pass isContest=true. Routine intimacy, affection, flirting, kissing, and casual acts must be narrated normally; if unsure, do not call it.'
            : 'The current trigger mode is always: call this once when the scene becomes intimate and the player initiates.';
        registerFunctionTool({
            name: 'StartLewdCombat',
            displayName: 'Lewd Combat',
            description: `Open the Lewd Combat board for a player-initiated intimate scene. ${triggerNote} Do not call it for ordinary hostile combat, which stays on the selected primary combat style and its own tool. Do not use the Two-Beat Encounter Rule or a dormant prelude for this scene. Pass the participant names, any spectators, a short title, the location, a reason, the scene tone, and the mode. Pass openingTechnique/openingZone only when the player already declared a concrete opening act, and set mode to duel, group, or free-for-all. Pass controlMode only when the player stated who should be AI-controlled. After calling, do not narrate or resolve the scene yourself; the board owns it and returns the authoritative aftermath.`,
            parameters: {
                $schema: 'http://json-schema.org/draft-04/schema#',
                type: 'object',
                properties: {
                    participantNames: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Exact names of the active participants in the intimate scene.',
                    },
                    spectatorNames: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Optional exact names of characters watching rather than participating.',
                    },
                    title: { type: 'string', description: 'Optional short scene title.' },
                    location: { type: 'string', description: 'Optional exact current location, if the footer/memo is ambiguous.' },
                    reason: { type: 'string', description: 'Optional short reason the scene began, used as extra context for the board.' },
                    openingTechnique: { type: 'string', description: 'Only when the player already declared a concrete opening act; copy the act\'s name. Do not resolve it yourself.' },
                    openingZone: { type: 'string', description: 'Optional body zone for the declared opening act.' },
                    tone: { type: 'string', description: 'Optional tone/explicitness for this scene, e.g. explicit, suggestive, or fade-to-black.' },
                    mode: { type: 'string', enum: ['duel', 'group', 'free-for-all'], description: 'Optional scene shape. Defaults to duel.' },
                    controlMode: { type: 'string', enum: ['auto', 'player-all', 'ai-others'], description: 'Optional control policy. auto keeps the player and party on the player side and hands everyone else to the AI; player-all lets the player control every participant; ai-others hands every non-party participant to the AI.' },
                    isContest: { type: 'boolean', description: 'Set true only when this scene is a genuine intimate competition with stakes and a winner (struggle for dominance, wager, challenge, or duel of technique). Required to start while the trigger mode is competitions.' },
                },
                required: [],
            },
            shouldRegister: lewdCombatToolAvailable,
            stealth: false,
            action: async args => {
                const chatId = getActiveChatId();
                unregisterLewdCombatTool();
                try {
                    const { startLewdCombatFromNarrator } = await import('./src/features/lewd-combat/lewd-combat-ui.js');
                    const result = await startLewdCombatFromNarrator(args || {});
                    if (!result?.ok) {
                        if (result?.rejected) {
                            // A policy rejection is guidance, not a failure: do not
                            // start the cooldown, and re-register so a later genuine
                            // competition can start immediately.
                            syncLewdCombatToolRegistration();
                        } else {
                            _lewdCombatToolFailureUntil.set(String(chatId || ''), Date.now() + LEWD_COMBAT_FAILURE_COOLDOWN_MS);
                        }
                    } else {
                        _lewdCombatToolFailureUntil.delete(String(chatId || ''));
                    }
                    return result.message;
                } catch (error) {
                    _lewdCombatToolFailureUntil.set(String(chatId || ''), Date.now() + LEWD_COMBAT_FAILURE_COOLDOWN_MS);
                    return `Lewd Combat could not start: ${error?.message || error}`;
                }
            },
            formatMessage: () => 'Lewd Combat: the board is open. Resolve the scene on the board; the result returns to the narrator when it ends.',
        });
        _lewdCombatToolRegistered = true;
    } catch (error) {
        console.warn('[RPG Tracker] Could not register Lewd Combat tool:', error);
    }
}

export function unregisterLewdCombatTool() {
    try {
        SillyTavern.getContext().unregisterFunctionTool?.('StartLewdCombat');
    } catch (error) {
        console.warn('[RPG Tracker] Could not unregister Lewd Combat tool:', error);
    }
    _lewdCombatToolRegistered = false;
}

/** Runtime prompt override while an intimate scene is being resolved on the board. */
export function buildLewdCombatRuntimeOverride(settings) {
    try {
        if (!settings?.lewdCombatEnabled) return '';
        const chatId = getActiveChatId();
        const board = settings.lewdCombatByChat?.[chatId];
        const handoffPending = board?.status === 'ended'
            && board?.resolution
            && !Number(board.resolution.consumedAt)
            && settings.lewdCombatPostEncounterLatch !== false;
        if (handoffPending) {
            return `[LEWD_COMBAT_OVERRIDE]\nThe previous Lewd Combat scene is OVER. This is its aftermath; do not resume or restart the encounter, do not replay exchanges, and do not call StartLewdCombat in this turn. Treat the result notice as authoritative and continue the story from its aftermath. Defeated or surrendered participants are at the winner's mercy and remain in the scene with status At Mercy; they are not new hostiles and must not be attacked or treated as a new encounter. There is no new sexual encounter unless the player explicitly starts one after a new scene turn. A new intimate scene may begin only after a later player turn explicitly initiates one.\n[/LEWD_COMBAT_OVERRIDE]\n\n`;
        }
        if (board?.status !== 'active') return '';
        if (hasPendingNarration(settings, chatId)) return '';
        return `[LEWD_COMBAT_OVERRIDE]\nLewd Combat is currently being resolved on the board. Do not narrate the intimate contest, exchanges, Arousal, Stamina, Poise, climaxes, or the outcome yourself. Do not call StartLewdCombat again. If the player writes in chat, acknowledge that the scene is paused on the Lewd Combat board and wait for its result. Ordinary hostile combat still uses the selected primary combat style.\n[/LEWD_COMBAT_OVERRIDE]\n\n`;
    } catch (_) {
        return '';
    }
}

/** Per-unit runtime narrator guard for defeated, unconscious, dead, or captured party members. */
export function buildDefeatAftermathRuntimeGuard(settings) {
    try {
        if (!settings?.currentMemo) return '';
        const chatId = getActiveChatId();
        if (
            settings.tacticalCombatByChat?.[chatId]?.status === 'active'
            || settings.traditionalCombatByChat?.[chatId]?.status === 'active'
            || settings.lewdCombatByChat?.[chatId]?.status === 'active'
            || hasPendingNarration(settings, chatId)
        ) {
            return '';
        }

        const report = inspectPartyIncapacitation(settings.currentMemo);
        const affected = [
            ...(report.pc ? [{ ...report.pc, role: 'PC' }] : []),
            ...report.companions.map(c => ({ ...c, role: 'Companion' })),
        ];
        if (!affected.length) return '';

        const lines = affected.map(unit => {
            const hpPart = unit.hp !== null ? ` (${unit.hp} HP)` : '';
            const statusPart = unit.status ? ` — Status: ${unit.status}` : '';
            const explicitlyConscious = /\b(?:subdued|at\s+mercy|captured|restrained|bound|surrendered|willpower\s+broken)\b/i.test(unit.status);
            const stateNote = unit.tier === 'dead'
                ? '[dead, cannot act]'
                : unit.tier === 'unconscious'
                    ? '[unconscious/dying, cannot take voluntary actions]'
                    : explicitlyConscious
                        ? '[conscious, unable to fight]'
                        : '[defeated, unable to fight]';
            return `- [${unit.role}] ${unit.name}${hpPart}${statusPart} ${stateNote}`;
        });

        const rules = [];
        if (affected.some(u => u.tier === 'dead')) {
            rules.push('Deceased characters cannot act unless explicitly resurrected.');
        }
        if (affected.some(u => u.tier === 'unconscious')) {
            rules.push('Unconscious or dying characters cannot take voluntary actions, speak, or resist until woken, healed, or rescued. If narration wakes a 0 HP unconscious character without healing them, they remain at 0 HP and unable to fight (transitioning to Subdued or At Mercy, not healthy or combat-ready).');
        }
        if (affected.some(u => u.tier === 'at_mercy')) {
            rules.push('Subdued, defeated, captured, restrained, surrendered, willpower-broken, or 0 HP conscious characters may speak, observe, plead, negotiate, or comply, **but are physically unable to fight back and remain at the victor\'s mercy**. They MUST NOT simply stand back up, shrug off 0 HP/defeat, or resume normal combat without genuine healing, release by the victor, ally rescue, or a genuinely earned high-DC escape/turning point.');
        }
        if (report.hasHealthyCompanion) {
            rules.push('Healthy companions remain free to act, intervene, or attempt a rescue, while the incapacitated unit(s) stay unable to fight.');
        }
        rules.push('Lewd Combat aftermath/triggers remain unaffected when appropriate.');

        return `[DEFEAT_AFTERMATH_GUARD]\n${lines.join('\n')}\n${rules.join('\n')}\n[/DEFEAT_AFTERMATH_GUARD]\n\n`;
    } catch (_) {
        return '';
    }
}

export function registerDiceFunctionTool() {
    try {
        const ctx = SillyTavern.getContext();
        const { registerFunctionTool, unregisterFunctionTool } = ctx;
        if (!registerFunctionTool || !unregisterFunctionTool) return;

        unregisterFunctionTool('RollTheDice');
        unregisterFunctionTool('RollTheDiceD100');
        unregisterFunctionTool('FatbodyRollTheDice');
        unregisterFunctionTool('MultihogRollTheDice');

        const settings = getSettings();
        const isLegacy = settings.legacyDiceNaming;

        // Unified roller: skill/attack DCs (gte) and percentage/existence checks (lte / 1d100).
        // Global d100 Mode still uses RollTheDiceD100 below; it is not removed.
        if (settings.rngToolD20) {
            const baseFormula = '1d20';
            const formulaDescription = `A SINGLE dice formula to roll per invocation, e.g. "${baseFormula}", "1d100", "2d6+3", "${baseFormula}+5". Supports one or more die groups joined by + or - (e.g. "${baseFormula}+1d4+2"), and keep/drop modifiers (e.g. "2d20kh1" for advantage, "2d20kl1" for disadvantage). Provide EXACTLY ONE formula string per call — do NOT comma-separate multiple formulas in one invocation. When several independent rolls are needed, issue multiple parallel RollTheDice invocations in the same turn (e.g. initiative for each combatant, existence check then detection, or random-event occurrence + type). Use formula "1d100" with compare "lte" for percentage / existence checks.`;

            const rollDiceSchema = isLegacy ? {
                type: 'object',
                properties: {
                    who: { type: 'string', description: 'The name of the persona rolling the dice' },
                    formula: { type: 'string', description: formulaDescription.replace(baseFormula, '1d6') },
                },
                required: ['who', 'formula'],
            } : {
                type: 'object',
                properties: {
                    who: { type: 'string', description: 'The name of the persona rolling the dice' },
                    for: { type: 'string', description: 'What is being rolled for, 1-3 words' },
                    formula: { type: 'string', description: formulaDescription },
                    dc: { type: 'number', description: 'For skill/attack checks (compare=gte): Difficulty Class — roll ≥ dc = SUCCESS. For percentage / existence checks (compare=lte or formula 1d100): the trigger % chance — roll ≤ dc = HIT. Always pass the probability directly (e.g. 35 for Dangerous-tier existence). Anchors difficulty BEFORE the roll is made.' },
                    compare: { type: 'string', description: 'Optional. "gte" (default for non-d100 formulas): roll ≥ dc = SUCCESS. "lte" (default for 1d100 / percentage formulas): roll ≤ dc% = HIT. Use lte for existence checks and other percentage odds.' },
                },
                required: ['who', 'for', 'formula', 'dc'],
            };

            registerFunctionTool({
                name: 'RollTheDice',
                displayName: isLegacy ? 'Dice Roll' : 'Dice Roll (with DC)',
                description: 'Rolls dice using the provided formula and returns the numeric result. Use for skill/attack checks (1d20+mod vs DC, compare gte) and percentage / existence checks (1d100 vs %, compare lte). Each invocation takes one formula. For multiple independent rolls, issue parallel invocations in the same turn — never comma-join formulas into one call.',
                parameters: rollDiceSchema,
                action: async (args) => executeDiceToolAction(args, {
                    defaultFormula: isLegacy ? '1d6' : '1d20',
                    isLegacy,
                }),
                formatMessage: () => '',
            });
        }

        // Explicit global d100 Mode / dedicated d100 tool — kept for percentage-based rulesets.
        // Thin alias of the unified roller with forced 1d100 + lte semantics.
        if (settings.rngToolD100) {
            const baseFormula = '1d100';
            const formulaDescription = `A SINGLE dice formula to roll per invocation, e.g. "${baseFormula}", "2d6+3", "${baseFormula}+5". Supports one or more die groups joined by + or - (e.g. "${baseFormula}+1d4+2"), and keep/drop modifiers. Provide EXACTLY ONE formula string per call — do NOT comma-separate multiple formulas in one invocation. When several independent rolls are needed, issue multiple parallel RollTheDiceD100 invocations in the same turn.`;

            const rollDiceSchema = {
                type: 'object',
                properties: {
                    who: { type: 'string', description: 'The name of the persona rolling the dice' },
                    for: { type: 'string', description: 'What is being rolled for, 1-3 words' },
                    formula: { type: 'string', description: formulaDescription },
                    dc: { type: 'number', description: 'The success/trigger percentage chance for this roll (roll-under system). Set this to the actual % probability of success or occurrence (e.g. 83 for an 83% chance to hit/succeed, or 25 for a 25% hazard failure chance). A roll ≤ dc = HIT/SUCCESS/TRIGGER, a roll > dc = MISS/FAILURE/NO-TRIGGER. Do NOT invert the percentage — always pass the probability directly.' },
                },
                required: ['who', 'for', 'formula', 'dc'],
            };

            registerFunctionTool({
                name: 'RollTheDiceD100',
                displayName: 'Dice Roll d100 (with DC)',
                description: 'Rolls a d100 (1-100) using the provided formula and returns the numeric result. Use for percentage-based rulesets (global d100 Mode) and percentage probability checks. Each invocation takes one formula (e.g. "1d100"). For multiple independent rolls, issue parallel invocations in the same turn. The dc parameter is the direct success/trigger percentage (roll ≤ dc = success). In a normal d20 game, prefer RollTheDice with formula "1d100" and compare "lte" instead.',
                parameters: rollDiceSchema,
                action: async (args) => executeDiceToolAction(args, {
                    defaultFormula: '1d100',
                    forceLte: true,
                }),
                formatMessage: () => '',
            });
        }
    } catch (error) {
        console.error('[RPG Tracker] Error registering dice function tools', error);
    }
}

/**
 * Keeps function-tool visibility aligned with managed hybrid RNG context.
 * During combat the queue is the only mechanic, so remove the dice schemas;
 * outside combat restore the user's configured dice tools.
 */
export function syncDiceFunctionToolForRngContext(memo, manageHybrid = false) {
    if (!manageHybrid || !isCombatEngaged(memo)) {
        registerDiceFunctionTool();
        return;
    }

    try {
        const { unregisterFunctionTool } = SillyTavern.getContext();
        if (!unregisterFunctionTool) return;
        unregisterFunctionTool('RollTheDice');
        unregisterFunctionTool('RollTheDiceD100');
        unregisterFunctionTool('FatbodyRollTheDice');
        unregisterFunctionTool('MultihogRollTheDice');
    } catch (e) {
        console.warn('[RPG Tracker] Failed to unregister combat-disabled dice tools:', e);
    }
}

export function registerDiceSlashCommand() {
    const { SlashCommand, SlashCommandParser, ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } = SillyTavern.getContext();
    if (!SlashCommand || !SlashCommandParser) return;

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: getDiceCommandName(),
        aliases: getDiceCommandAliases(),
        callback: async (args, value) => {
            const quiet = String(args.quiet) === 'true';
            const s = getSettings();
            const defaultFormula = s.diceD100Mode ? '1d100' : (s.legacyDiceNaming ? '1d6' : '1d20');
            const result = await doDiceRoll(String(value || defaultFormula), quiet);
            return result.total;
        },
        helpString: 'Roll the dice.',
        returns: 'roll result',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: 'Do not display the result in chat',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'dice formula, e.g. 2d6',
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lorebookagent',
        aliases: ['lbagent', 'la', 'router'],
        callback: async (args, value) => {
            const settings = getSettings();
            const quiet = String(args.quiet) === 'true';
            const raw = String(value || '').trim();
            const lower = raw.toLowerCase();

            if (lower.startsWith('save')) {
                const hint = raw.slice(4).trim();
                await saveSceneToLorebook(hint);
                return 'Scene save requested.';
            }

            if (!isLorebookAgentRuntimeActive(settings)) {
                return 'Lorebook Agent is disabled.';
            }
            if (isRouterRunning()) {
                return 'Lorebook Agent is already running.';
            }

            /** @type {string|null} */
            let manualPrompt = null;
            /** @type {number|null} */
            let lookback = null;

            const lookbackRaw = args.lookback;
            if (lookbackRaw !== undefined && lookbackRaw !== null && String(lookbackRaw).trim() !== '') {
                const parsed = parseInt(String(lookbackRaw), 10);
                if (Number.isFinite(parsed) && parsed >= 1) lookback = parsed;
            }

            if (lower === '' || lower === 'run' || lower === 'research') {
                // null lookback → configured since-last-run / since-last-user / fixed lookback
                manualPrompt = null;
            } else {
                // Any other unnamed text is a Direct Command prompt
                manualPrompt = raw;
                if (lookback === null) lookback = settings.routerDirectLookback || 10;
            }

            const { chat } = SillyTavern.getContext();
            const combinedNarrative = getNarrativeBlocks(chat, -1, !!settings.routerIncludeHidden);
            if (!quiet && typeof toastr !== 'undefined') {
                toastr.info(
                    manualPrompt ? 'Running Lorebook Agent with specific command...' : 'Starting Lorebook Agent pass...',
                    'Lorebook Agent',
                );
            }
            await runRouterPass(combinedNarrative, manualPrompt, lookback, true);
            return manualPrompt ? 'Lorebook Agent command started.' : 'Lorebook Agent pass started.';
        },
        helpString: 'Run the Lorebook Agent (useful after /sendas, which does not auto-trigger it). '
            + 'Aliases: /la, /lbagent, /router. '
            + 'Usage: /lorebookagent | /lorebookagent run | /lorebookagent save [hint] | /lorebookagent &lt;direct command&gt;',
        returns: 'status message',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: 'Suppress the toast notification',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'lookback',
                description: 'Override lookback to N user turns (omit to use Lorebook Agent lookback settings)',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.NUMBER],
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'run | research | save [hint] | direct command text (omit to run a normal pass)',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'statetracker',
        aliases: ['st'],
        callback: async (args, value) => {
            const settings = getSettings();
            const quiet = String(args.quiet) === 'true';
            const raw = String(value || '').trim();
            const lower = raw.toLowerCase();

            if (!settings.enabled) {
                return 'State Tracker is disabled.';
            }
            if (typeof globalThis._rpgStateModelRunning === 'function' && globalThis._rpgStateModelRunning()) {
                return 'State Tracker is already running.';
            }
            if (typeof globalThis._rpgRunStateModelPass !== 'function') {
                return 'State Tracker is not ready yet.';
            }

            /** @type {boolean} */
            let isFullAudit = false;
            /** @type {number|null} */
            let customLookbackN = null;

            const lookbackRaw = args.lookback;
            if (lookbackRaw !== undefined && lookbackRaw !== null && String(lookbackRaw).trim() !== '') {
                const parsed = parseInt(String(lookbackRaw), 10);
                if (Number.isFinite(parsed) && parsed >= 1) customLookbackN = parsed;
            }

            if (lower === 'full' || lower === 'audit') {
                isFullAudit = true;
            } else if (lower === '' || lower === 'run' || lower === 'regular' || lower === 'update') {
                // regular: since last user message (customLookbackN stays null unless lookback= was set)
            } else if (/^\d+$/.test(lower)) {
                customLookbackN = parseInt(lower, 10);
            } else if (lower.startsWith('lookback')) {
                const n = parseInt(lower.replace(/^lookback\s*/i, ''), 10);
                if (!Number.isFinite(n) || n < 1) {
                    return 'Usage: /statetracker lookback=N  or  /statetracker lookback N';
                }
                customLookbackN = n;
            } else {
                return 'Usage: /statetracker | /statetracker run | /statetracker full | /statetracker lookback=N';
            }

            const { chat } = SillyTavern.getContext();
            let narrative = '';
            if (isFullAudit) {
                narrative = '';
            } else if (customLookbackN !== null) {
                narrative = getNarrativeBlocks(chat, customLookbackN);
            } else {
                narrative = getNarrativeBlocks(chat, -1);
            }

            if (!isFullAudit && !narrative) {
                return 'No assistant message to parse.';
            }

            if (!quiet && typeof toastr !== 'undefined') {
                toastr.info(
                    isFullAudit ? 'Triggering Full Context Audit...' : 'Triggering manual State Update...',
                    'RPG Tracker',
                );
            }
            await globalThis._rpgRunStateModelPass(narrative, isFullAudit, customLookbackN);
            return isFullAudit ? 'State Tracker full audit started.' : 'State Tracker update started.';
        },
        helpString: 'Run the State Tracker update (useful after /sendas, which does not auto-trigger it). '
            + 'Alias: /st. '
            + 'Usage: /statetracker | /statetracker run | /statetracker full | /statetracker lookback=N',
        returns: 'status message',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: 'Suppress the toast notification',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'lookback',
                description: 'Parse the last N assistant narrative blocks instead of since the last user message',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.NUMBER],
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'run | regular | full | audit | lookback N | N (omit for a regular update)',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'get-state-memo',
        callback: async (args, value) => {
            const settings = getSettings();
            const memo = String(settings.currentMemo || '').trim();
            const isNamed = args.block !== undefined && args.block !== null;
            const blockId = String(args.block ?? value ?? '').trim();
            if (!blockId) return memo;

            const tag = blockId.toUpperCase();
            const content = parseMemoBlocks(memo)[tag];
            if (content === undefined) return '';
            // Named argument: return just content; positional: wrap in block
            return isNamed ? content : `[${tag}]\n${content}\n[/${tag}]`;
        },
        helpString: 'Get the current State Tracker memo, or a single [BLOCK] from it. '
            + 'Usage: /get-state-memo | /get-state-memo block=&lt;BLOCK&gt;',
        returns: 'the memo text, or the requested block only',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'block',
                description: 'block id to return (e.g. CHARACTER, TIME) — omit to return the entire memo',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'block id to return (alternative to block=) — omit to return the entire memo',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'set-state-memo',
        callback: async (args, value) => {
            const settings = getSettings();
            const passChatId = getActiveChatId();
            const currentMemo = String(settings.currentMemo || '');
            const ownsMemo = createChatCommitGuard(passChatId, getActiveChatId);
            const historyIndexAtStart = settings.historyIndex;
            const blockId = String(args.block ?? '').trim();
            // Use unnamedArgumentList to preserve multiline and special chars like |
            const unnamedArgs = args.unnamedArgumentList ?? [];
            const content = unnamedArgs.length > 0 
                ? unnamedArgs.join(' ').trim()
                : String(value ?? '').trim();

            let updatedMemo;
            if (blockId) {
                // Block form: /set-state-memo block=<BLOCK> <content>
                if (!content) return 'Usage: /set-state-memo block=<BLOCK> <content>';
                const tag = blockId.toUpperCase();
                updatedMemo = mergeMemo(currentMemo, `[${tag}]\n${content}\n[/${tag}]`);
            } else {
                // Full memo form: /set-state-memo <full memo>
                if (!content) return 'Usage: /set-state-memo <full memo> | /set-state-memo block=<BLOCK> <content>';
                updatedMemo = content;
            }

            // Capture maps before mutating quests, history, or the live memo.
            // A chat switch or another editor may finish during this lorebook read.
            const mapSnapshot = await captureActiveDungeonMapHistory();
            if (!ownsMemo()) return 'State memo not updated: active chat changed.';
            if (String(settings.currentMemo || '') !== currentMemo || settings.historyIndex !== historyIndexAtStart) {
                return 'State memo not updated: memo or history changed while preparing the update.';
            }
            updatedMemo = applyQuestSyncAndStripMemo(updatedMemo);
            if (updatedMemo === currentMemo) return 'No changes were made.';

            // Linear Stone History: same versioning stones as a normal narrative/direct-prompt update.
            const delta = computeDelta(currentMemo, updatedMemo);
            settings.lastDelta = delta;
            if (settings.historyIndex !== undefined && settings.historyIndex !== -1) {
                sliceMemoAndMapHistory(settings, settings.historyIndex);
            }
            ensureDungeonMapHistory(settings);
            if (settings.memoHistory?.[0] !== currentMemo) {
                unshiftMemoAndMapHistory(settings, currentMemo, previousMapForHistoryArchive(settings, mapSnapshot));
            }
            unshiftMemoAndMapHistory(settings, updatedMemo, mapSnapshot);
            settings.historyIndex = 0;
            runtimeState.historyViewIndex = -1;
            runtimeState.dungeonMapHistoryOverlay = null;

            const deltaPanel = document.getElementById('rpg-tracker-delta-content');
            if (deltaPanel) deltaPanel.innerHTML = delta;

            settings.prevMemo2 = settings.prevMemo1;
            settings.prevMemo1 = currentMemo;
            settings.currentMemo = updatedMemo;
            saveSettings();
            if (settings.chatLinkEnabled) saveChatState(passChatId);
            if (typeof globalThis._rpgUpdateUIMemo === 'function') globalThis._rpgUpdateUIMemo(updatedMemo);

            return 'State memo updated.';
        },
        helpString: 'Set the entire State Tracker memo, or one [BLOCK] within it. Please escape pipe characters (|) in the content.'
            + 'Usage: /set-state-memo &lt;full memo text&gt; | /set-state-memo block=&lt;BLOCK&gt; &lt;content&gt;',
        returns: 'status message',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'block',
                description: 'block id (e.g. TIME) to set — omit to replace the entire memo with the unnamed argument',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'content to set for block= (or the full memo text when block= is omitted)',
                isRequired: true,
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'multihogresetui',
        aliases: ['rpgresetui', 'rtresetui'],
        callback: async (args) => {
            const quiet = String(args.quiet) === 'true';
            if (typeof globalThis._rpgResetTrackerUi !== 'function') {
                return 'UI reset is not ready yet.';
            }
            return globalThis._rpgResetTrackerUi({ quiet });
        },
        helpString: 'Emergency Multihog UI reset — rebuilds the State Tracker / Lorebook Agent panels and clears stuck layout (detached agent off-screen, missing tabs, hidden panel). Aliases: /rpgresetui, /rtresetui.',
        returns: 'status message',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: 'Suppress the toast notification',
                isRequired: false,
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
            }),
        ],
    }));
}

// ── stripMemoHtml (local copy — canonical version moves to renderer.js in Phase 6) ──
function stripMemoHtml(text) {
    if (!text) return text;
    let stripped = text.replace(/<br\s*\/?>/gi, '\n');
    stripped = stripped.replace(/<[^>]+>/g, '');
    return stripped;
}

// ── Chat interceptor (registered on globalThis for ST manifest hook) ───────────

/**
 * Extracts the text content from a chat message regardless of format.
 * Chat Completion messages may store content as a string or as an array of
 * content parts (e.g. [{type:'text', text:'...'}] for multimodal presets).
 * Text Completion (legacy) messages use `mes` instead of `content`.
 */
function extractTextContent(msg) {
    const raw = msg['content'] ?? msg.mes ?? '';
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw)) {
        return raw.filter(p => p && p.type === 'text').map(p => p.text || '').join('\n');
    }
    return String(raw);
}

/** Latest explicit player text from the outgoing prompt copy. */
function findLatestPlayerInputText(chat) {
    if (!Array.isArray(chat)) return '';
    for (let index = chat.length - 1; index >= 0; index--) {
        const message = chat[index];
        const role = String(message?.role || message?.Role || '').toLowerCase().trim();
        if (message?.is_user || role === 'user' || role === 'human' || role === 'player') {
            return extractTextContent(message);
        }
    }
    return '';
}

/**
 * Formats a lorebook entry block for injection into the GM/narrator prompt.
 * Automatically prepends any active NPC relationship status values if relationship bars are enabled.
 */
function buildInjectedEntryText(id, entry, settings) {
    let content = stripCoreMarkersForNarrator(substituteLoreMacros(entry.content || ''));
    const rel = settings.npcRelationshipValues?.[id];
    if (rel && settings.npcRelationshipBars) {
        const relMax = getNpcRelationshipMax(settings);
        const friendship = rel.friendship ?? 0;
        const affection = rel.affection ?? 0;
        content = substituteLoreMacros(`Relationship with {{user}}: Friendship: ${friendship}/${relMax}, Affection: ${affection}/${relMax}\n${content}`);
    }
const label = entry.key?.[0] || entry.comment || id.split('::')[1];
    return `### [${label}]\n${content}\n\n`;
}

/**
 * Builds the [NPC_RELATIONS] context block summarising current relationship standings
 * for all active NPC lorebook entries. Injected at the top of each turn's context so
 * the narrator knows where it stands with present characters before writing.
 *
 * Only includes NPCs whose lorebook book name ends with _npcs / _npc (case-insensitive).
 * Returns an empty string if no relevant active entries exist.
 *
 * @param {ReturnType<typeof import('./state-manager.js').getSettings>} settings
 * @returns {Promise<string>}
 */
async function buildNpcRelationsBlock(settings) {
    if (!settings.npcRelationshipBars) {
        return '';
    }

    const relVals = settings.npcRelationshipValues || {};
    const activeKeys = [...(settings.activeRouterKeys || []), ...(settings.activeWorldKeys || [])];
    
    // Always return the placeholder if no keys are active to ensure the AI knows the feature is ON.
    if (!activeKeys.length) {
        return `[NPC_RELATIONS]\nNo established relationships yet.\n[/NPC_RELATIONS]\n\n`;
    }

    const ctx = SillyTavern.getContext();
    const lines = [];
    const bookCache = {};

    for (const id of activeKeys) {
        const [bookName, uid] = id.split('::');
        if (!bookName || !uid) continue;

        if (!bookCache[bookName]) {
            try { bookCache[bookName] = await ctx.loadWorldInfo(bookName); } catch (_) { bookCache[bookName] = null; }
        }
        const entry = bookCache[bookName]?.entries?.[uid];
        if (!entry) continue;

        // Strip any bracketed prefixes from the comment to get a clean display name
        const rawComment = entry.comment || '';
        const displayName = rawComment.replace(/^\[.*?\]\s*/i, '').trim();
        if (!displayName) continue;

        // Only include if they have a relationship tracked (prevents flooding context with non-NPC entries)
        if (!relVals[id]) continue;

        const rel = relVals[id];
        const relMax = getNpcRelationshipMax(settings);
        const f = rel.friendship ?? 0;
        const a = rel.affection ?? 0;
        const fStr = `Friendship ${f >= 0 ? '+' : ''}${f}`;
        const aStr = `Affection ${a >= 0 ? '+' : ''}${a}`;
        const fTier = getFriendshipTier(f, relMax);
        const aTier = getAffectionTier(a, relMax);
        lines.push(`${displayName}: ${fStr}, ${aStr}\n  Friendship tier: ${fTier.label} — ${fTier.hint}\n  Affection tier: ${aTier.label} — ${aTier.hint}`);
    }

    if (!lines.length) {
        return `[NPC_RELATIONS]\nNo established relationships yet.\n[/NPC_RELATIONS]\n\n`;
    }
    
    const relMax = getNpcRelationshipMax(settings);
    const header = substituteLoreMacros(`Current relationship standings between the protagonist and present NPCs. Both axes range from -${relMax} to +${relMax}. Let the tier descriptions below each NPC guide how they behave toward {{user}} this turn.`);

    return `[NPC_RELATIONS]\n${header}\n\n${lines.join('\n\n')}\n[/NPC_RELATIONS]\n\n`;
}

export function installInterceptor() {
    // The former Prompt Manager injection path was removed. Clear any flag left
    // behind by a hot-reloaded older build so this interceptor remains the one
    // authoritative source of tracker and player-character prompt injection.
    delete globalThis._rpgPromptManagerInterceptorActive;
    globalThis.rpgTrackerInterceptor = async function (chat, contextSize, abort, type) {
        const ownsChat = createChatCommitGuard(getActiveChatId(), getActiveChatId);
        const settings = getSettings();
        const dungeonEnabled = isLocationMappingEnabled(settings);

        // The manifest interceptor is the sole injection path.
        const skipInjection = false;

        // ── Swipe rollback: memo, then relationships, then lorebook agent ─────────────
        const _rbCtx = SillyTavern.getContext();
        const _rbChat = _rbCtx?.chat;
        const dungeonChatId = getActiveChatId();
        const replacingLatestNarratorMessage = ['swipe', 'regenerate']
            .includes(String(type || '').toLowerCase());
        let dungeonState = null;
        let dungeonInjection = '';

        // A disabled component must also neutralize hidden map/delta blocks
        // already present in the current prompt copy. Do not mutate the
        // persisted SillyTavern chat; the sanitizer only touches `chat` below.
        if (!dungeonEnabled && Array.isArray(chat)) {
            stripDungeonRealityBlocksFromPrompt(chat);
        }

        // Master power off: strip any leftover CYOA / pacing from the prompt
        // copy so prior injections cannot keep firing while powered down.
        if (!settings.enabled && Array.isArray(chat)) {
            stripLeftoverCyoaAndPacingFromPrompt(chat);
        }

        if (dungeonEnabled && dungeonChatId && Array.isArray(_rbChat)) {
            // A swipe/regeneration rejects the latest selected narrator message,
            // so read existing attachments but do not persist a map from it.
            // Pin before lorebook awaits so a mid-flight chat switch cannot stamp
            // dungeonMapHistory / activeRouterKeys onto the arriving chat.
            const passChatId = dungeonChatId;
            const capture = chatCommitResult(ownsChat, await syncDungeonMapsToLocationLorebook(_rbChat, {
                capture: !replacingLatestNarratorMessage,
                chatId: passChatId,
            }));
            dungeonState = { version: 3, sites: capture.sites || {} };
            if (capture.changed) {
                console.info(`[RPG Tracker] Attached ${capture.capturedMaps} dungeon map(s) to root Location lorebook entries.`);
            }
            for (const error of capture.errors || []) {
                console.error(`[RPG Tracker] Dungeon Reality capture failed: ${error}. The map was left in chat context and was not discarded.`);
            }

            const currentLocation = findLatestDungeonLocation(_rbChat);
            const mappedSitesInjection = buildMappedSitesInjection(dungeonState.sites);
            const mentionedSites = resolveMentionedDungeonSites(dungeonState, findLatestPlayerInputText(chat));
            const ownsCaptureChat = capture.ownsChat !== false
                && canCommitPassForChat(passChatId, getActiveChatId());
            const activeSite = ownsCaptureChat
                ? syncDungeonLoreAgentActivation(settings, dungeonState, currentLocation, mentionedSites)
                : resolveActiveDungeonSite(dungeonState, currentLocation);
            const sitesToInject = [activeSite, ...mentionedSites]
                .filter((site, index, sites) => site && sites.findIndex(candidate =>
                    (candidate?.entryId || candidate?.siteRoot) === (site.entryId || site.siteRoot)) === index);
            if (sitesToInject.length) {
                dungeonInjection = sitesToInject.map(site => buildDungeonRealityInjection(site, currentLocation, {
                    activityText: formatNarratorSiteActivity(
                        settings.mapEvolutionThreadsBySite,
                        settings.mapEvolutionBacklogBySite,
                        site.siteRoot,
                        { maxTokens: settings.mapEvolutionNarratorCommitTokens },
                    ),
                    referencedByName: site !== activeSite,
                })).filter(Boolean).join('\n\n');
            }
            if (activeSite) {
                dungeonMissingMapWarnings.delete(`${dungeonChatId}::${getSiteRootFromLocation(currentLocation)}`);
            } else if (currentLocation && looksLikeDungeonSite(currentLocation)) {
                const warningKey = `${dungeonChatId}::${getSiteRootFromLocation(currentLocation)}`;
                if (!dungeonMissingMapWarnings.has(warningKey)) {
                    dungeonMissingMapWarnings.add(warningKey);
                    console.error(`[RPG Tracker] Dungeon Reality is enabled and the party appears to be inside "${currentLocation}", but no captured site map is available. Adjudication is missing its objective map until the GM emits a valid <div hidden> map with a footer location.`);
                }
            }
            dungeonInjection = dungeonInjection
                ? `${mappedSitesInjection}\n${dungeonInjection}`
                : mappedSitesInjection;
        }
        const narrationContinue = _mapArchitectNarrationContinue;
        if (_pendingMapArchitectResult) {
            dungeonInjection = dungeonInjection
                ? `${_pendingMapArchitectResult}\n\n${dungeonInjection}`
                : _pendingMapArchitectResult;
            _pendingMapArchitectResult = null;
        }
        if (narrationContinue) _mapArchitectNarrationContinue = false;
        const _rbLastAi = _rbChat ? [..._rbChat].reverse().find(m => !m.is_user && !m.is_system) : null;
        if (_rbLastAi) {
            const _memoRb = applyMemoSwipeRollback(_rbLastAi, settings);
            if (settings.classSystemEnabled === true && dungeonChatId) {
                try {
                    handleClassSystemSwipeRollback(_rbChat, settings, dungeonChatId, {
                        mode: 'pregen',
                        forceRollbackToBase: replacingLatestNarratorMessage,
                        clearTargetResult: String(type || '').toLowerCase() === 'regenerate',
                        markPending: replacingLatestNarratorMessage,
                        memoRestored: !!_memoRb?.anyChanged,
                    });
                } catch (csRbErr) {
                    console.warn('[RPG Tracker] Pre-generation Class System swipe rollback failed:', csRbErr);
                }
            }
            chatCommitResult(ownsChat, await handleHostScriptSwipeRollback(_rbLastAi, settings));
            if (settings.npcRelationshipBars) {
                const _relRb = applyRelationshipSwipeRollback(_rbLastAi, settings);
                if (_relRb.anyChanged) refreshRelationshipBarsDOM(settings);
            }
            chatCommitResult(ownsChat, await maybeRollbackAgentsForSwipe(_rbLastAi, { lorebook: !!settings.routerEnabled }));
        }

        if (settings.debugMode) {
            console.group("[RPG Tracker] Interceptor Triggered");
            console.log("Settings Enabled:", settings.enabled);
            console.log("RNG Enabled:", settings.rngEnabled);
            console.log("Payload Chat Type:", Array.isArray(chat) ? 'Array' : typeof chat);
            console.log("Chat Length:", Array.isArray(chat) ? chat.length : 'N/A');
        }

        const routerActive = isLorebookAgentRuntimeActive(settings);
        const cyoaActive = isCyoaEnabled(settings);
        const inCombatNow = isCombatEngaged(settings.currentMemo);
        const pacingInject = !!settings.enabled && hasInjectableNarrativePacing(settings.narrativePacing, { inCombat: inCombatNow });
        if (!settings.enabled && !routerActive && !cyoaActive && !pacingInject && !dungeonEnabled) {
            if (settings.debugMode) console.groupEnd();
            return;
        }

        if (!Array.isArray(chat)) {
            if (settings.debugMode) {
                console.log("Chat is not an array. Interceptor bailing out.");
                console.groupEnd();
            }
            return;
        }

        // Strip RT_CUSTOM_LIBRARY comment markers from all messages before sending to AI.
        // These markers exist in the textarea for idempotent re-injection management,
        // but should be invisible to the model to avoid skewing attention weights.
        const rtCommentRe = /^[ \t]*<!--\s*RT_CUSTOM_LIBRARY_(START|END)\s*-->[ \t]*\r?\n?/gm;
        for (const m of chat) {
            if (typeof m.content === 'string') {
                m.content = m.content.replace(rtCommentRe, '');
            } else if (Array.isArray(m.content)) {
                for (const part of m.content) {
                    if (part && typeof part.text === 'string') {
                        part.text = part.text.replace(rtCommentRe, '');
                    }
                }
            }
            if (typeof m.mes === 'string') {
                m.mes = m.mes.replace(rtCommentRe, '');
            }
        }

        // The durable store now owns captured hidden maps. Remove only those
        // exact blocks from the outgoing prompt so inactive sites cannot leak
        // into context and active sites have one deterministic source.
        if (dungeonEnabled && dungeonState) {
            stripCapturedDungeonMapsFromPrompt(chat, dungeonState);
        }

        let idx = -1;
        
        // 1. Check for explicit user roles (case insensitive) or ST internal flag
        for (let i = chat.length - 1; i >= 0; i--) {
            if (settings.debugMode) console.log(`Checking message ${i}: role=${chat[i]?.role}, is_user=${chat[i]?.is_user}`);
            const role = String(chat[i]?.role || chat[i]?.Role || '').toLowerCase().trim();
            if (chat[i]?.is_user || role === 'user' || role === 'human' || role === 'player') {
                idx = i;
                break;
            }
        }
        
        // 2. Fallback: Find the last message that isn't from the system or assistant
        if (idx === -1) {
            for (let i = chat.length - 1; i >= 0; i--) {
                const role = String(chat[i]?.role || chat[i]?.Role || '').toLowerCase().trim();
                if (role && role !== 'system' && role !== 'assistant' && role !== 'ai' && role !== 'model') {
                    idx = i;
                    break;
                }
            }
        }
        
        // 3. Absolute desperation fallback: grab the very last message in the array
        if (idx === -1 && chat.length > 0) {
            idx = chat.length - 1;
        }
        
        if (idx === -1) {
            if (settings.debugMode) {
                console.log("No user message found in chat array. Interceptor bailing out.");
                console.groupEnd();
            }
            return;
        }

        const msg = chat[idx];

        // Strip prior CYOA/pacing from older turns; unwrap current turn to raw typed text
        // so pacing + CYOA + RNG can be freshly injected every generation.
        if (!skipInjection) {
            prepareUserMessagesForContextInject(chat, idx);
        }

        let content = extractTextContent(msg);
        let injections = "";     // core: pacing + CYOA + RNG + State Memo + Quests → user msg
        let loreInjections = ""; // lore: keyword/agent entries (configurable depth)
        let wpInjections = "";   // world progression reports (configurable depth)
        let tacticalNarrationBlock = '';
        const dungeonInjections = dungeonInjection;
        
        if (settings.debugMode) {
            console.log(`Found user message at index ${idx}.`);
            console.log(`Extracted Text Content Length: ${content.length}`);
            console.log(`Content includes RNG tag? ${content.includes(RNG_QUEUE_TAG_D20) || content.includes(RNG_QUEUE_TAG_D100)}`);
            if (skipInjection) console.log("[RPG Tracker] Path 1 active: skipping user-message injection; keyword scan will still run.");
        }

        // Core user-message injection every turn: PC / relations / pacing / CYOA / RNG / memo / quests.
        // CYOA / pacing follow the State Tracker master toggle (same as Persistent Maps).
        const activeCombatChatId = getActiveChatId();
        const hasTacticalWork = isTacticalCombatMode(settings)
            || isTraditionalCombatMode(settings)
            || hasPendingNarration(settings, activeCombatChatId)
            || settings.tacticalCombatByChat?.[activeCombatChatId]?.status === 'active'
            || settings.traditionalCombatByChat?.[activeCombatChatId]?.status === 'active';
        const hasLewdWork = !!settings.lewdCombatEnabled
            && (settings.lewdCombatByChat?.[activeCombatChatId]?.status === 'active'
                || getPendingNarration(settings, activeCombatChatId)?.kind === 'lewd');
        if (!skipInjection && (settings.enabled || cyoaActive || pacingInject || hasTacticalWork || hasLewdWork)) {
            // Hard override: while a board fight is active, or while [COMBAT]
            // exists and no board is running, the narrator must not resolve the
            // fight itself.
            const tacticalOverride = buildTacticalCombatRuntimeOverride(settings);
            if (tacticalOverride) injections += tacticalOverride;
            const traditionalOverride = buildTraditionalCombatRuntimeOverride(settings);
            if (traditionalOverride) injections += traditionalOverride;
            const lewdOverride = buildLewdCombatRuntimeOverride(settings);
            if (lewdOverride) injections += lewdOverride;
            if (settings.enabled) {
                const defeatAftermathGuard = buildDefeatAftermathRuntimeGuard(settings);
                if (defeatAftermathGuard) injections += defeatAftermathGuard;
            }

            // [BOARD COMBAT RESULT] — authoritative aftermath from the board.
            // Injected as a dedicated system/narrator message below, not as part
            // of the player's own message. One-shot: onGenerationEnded clears it.
            const pendingKind = getPendingNarration(settings, getActiveChatId())?.kind;
            const tacticalBlock = buildNarrationBlock(settings, getActiveChatId());
            if (tacticalBlock) {
                tacticalNarrationBlock = tacticalBlock;
                injections += pendingKind === 'lewd'
                    ? LEWD_COMBAT_RESULT_NOTICE
                    : pendingKind === 'traditional'
                        ? `[TRADITIONAL_COMBAT_RESULT_NOTICE]\nA traditional turn-based encounter triggered by the previous player action has just resolved. Combat is OVER — even if enemies remain standing; this turn is the post-combat aftermath. The full authoritative result is attached as a system note after this message. It is not a new player action; continue from its aftermath. The State Tracker must close [COMBAT] with [COMBAT]END_COMBAT[/COMBAT] (or omit [COMBAT]), or at most record still-present surviving enemies as COMBAT STATE: DORMANT — never ACTIVE or HOSTILE — and must never re-open [COMBAT] for defeated, fled, surrendered, or withdrawn enemies mentioned in the prose.\n[/TRADITIONAL_COMBAT_RESULT_NOTICE]\n\n`
                        : `[TACTICAL_COMBAT_RESULT_NOTICE]\nA tactical combat triggered by the previous player action has just resolved. Combat is OVER — even if enemies remain standing; this turn is the post-combat aftermath. The full authoritative result is attached as a system note after this message. It is not a new player action; continue from its aftermath. The State Tracker must close [COMBAT] with [COMBAT]END_COMBAT[/COMBAT] (or omit [COMBAT]), or at most record still-present surviving enemies as COMBAT STATE: DORMANT — never ACTIVE or HOSTILE — and must never re-open [COMBAT] for defeated, fled, surrendered, or withdrawn enemies mentioned in the prose.\n[/TACTICAL_COMBAT_RESULT_NOTICE]\n\n`;
            }

            if (settings.enabled) {
                // [PLAYER_CHARACTER] — always injected at the top of the core block
                const curChatId = SillyTavern.getContext().chatId || globalThis._rpgCurrentChatId?.();
                if (curChatId && settings.chatStates?.[curChatId]?.playerCharacter) {
                    const pc = settings.chatStates[curChatId].playerCharacter;
                    injections += `[PLAYER_CHARACTER]\nName: ${pc.name}\n${pc.bio}\n[/PLAYER_CHARACTER]\n\n`;
                    if (settings.debugMode) console.log("Player Character injected.");
                }

                // [NPC_RELATIONS] — before pacing/CYOA/RNG.
                const relBlock = chatCommitResult(ownsChat, await buildNpcRelationsBlock(settings));
                if (relBlock) injections += relBlock;
            }

            // Every-turn bundle just above RNG: narrative length/pacing → CYOA → (RNG below).
            const bundleParts = [];
            const modeTags = buildNarrativeModeTags(settings.narrativePacing, { inCombat: inCombatNow });
            if (modeTags) bundleParts.push(modeTags);
            if (cyoaActive) {
                let cyoaBlock = buildCyoaModeBlock(settings.cyoaConfig || {});
                if (isLocationMappingEnabled(settings) && isMapArchitectTextOpener(settings) && !narrationContinue) {
                    cyoaBlock = applyMapArchitectTextOpenerCyoaCaveat(cyoaBlock);
                }
                bundleParts.push(cyoaBlock);
            }
            if (bundleParts.length) {
                injections += `${bundleParts.join('\n\n')}\n\n`;
                if (settings.debugMode) {
                    console.log('[RPG Tracker] CYOA/pacing bundle injected above RNG (every turn).');
                }
            }

            if (settings.enabled) {
                // Hybrid mode uses live tool calls outside combat and the queue only
                // while [COMBAT] is active. Queue-only mode continues to inject it for
                // every response, preserving its existing behavior.
                const injectRngQueue = settings.rngEnabled
                    && (!settings.diceFunctionTool || isCombatEngaged(settings.currentMemo));
                if (injectRngQueue) {
                    if (settings.rngQueueD20) {
                        const queue = makeRngQueue(RNG_QUEUE_LEN, false);
                        injections += buildRngBlock(queue, false);
                        if (settings.debugMode) console.log("RNG Queue (d20) generated for injection.");
                    }
                    if (settings.rngQueueD100) {
                        const queue = makeRngQueue(30, true);
                        injections += buildRngBlock(queue, true);
                        if (settings.debugMode) console.log("RNG Queue (d100) generated for injection.");
                    }
                }

                const scriptPreResult = chatCommitResult(ownsChat, await runHostScriptsBeforeGenerate({
                    chat,
                    lastUserMessage: content,
                    settings,
                    generationType: type,
                    userMessageIndex: idx,
                }));
                if (scriptPreResult?.stripCommand && typeof scriptPreResult.strippedMessage === 'string') {
                    content = scriptPreResult.strippedMessage;
                    setChatMessageText(msg, content);
                }
                if (scriptPreResult?.promptInjection) {
                    injections += `${scriptPreResult.promptInjection}\n\n`;
                }

                if (settings.currentMemo) {
                    const memoText = stripMemoHtml(memoForGmContext(settings.currentMemo)).trim();
                    injections += `${STATE_MEMO_INJECT_PREAMBLE}\n\n## TRACKER STATE 0 (Current)\n${memoText}\n\n`;
                }

                // Dynamic Class System (strictly opt-in via settings.classSystemEnabled).
                if (settings.classSystemEnabled === true) {
                    const csChatId = getActiveChatId();
                    const classState = ensureChatClassSystemState(settings, csChatId);
                    let lorebookHints = '';
                    if (settings.classSystemInjectLorebooks === true) {
                        try {
                            lorebookHints = chatCommitResult(ownsChat, await loadClassLorebookSummaryForGm(settings, { maxChars: 1500 }));
                        } catch (_) {
                            lorebookHints = '';
                        }
                    }
                    const presentNames = extractPresentNamesFromMemo(settings.currentMemo);
                    const recentNarrative = extractRecentAssistantNarrative(chat, 2, 2000);
                    const classSection = buildClassSystemGmSection(settings, classState, settings.skillRegistry, {
                        lorebookHints,
                        presentNames,
                        recentNarrative,
                    });
                    if (classSection) {
                        injections += `${classSection}\n\n`;
                    }
                    if (isClassesOocCommand(content)) {
                        injections += `[CLASS_SYSTEM_OOC_COMMAND]\nThe user invoked the OOC CLASSES command. Reply with a clear, concise user-visible OOC overview of their [CLASS_SYSTEM] state (Active Class, Mastery tier & score, Ambition progress & remaining checklist steps, Permanent Mastered Capstones, and Living Roster of Promotion Paths, Hybrids, and Discoverables). Do NOT treat CLASSES as in-world spoken dialogue or advance in-world time.\n[/CLASS_SYSTEM_OOC_COMMAND]\n\n`;
                    }
                }

                // Quest deadline check — fires before state model pass, deterministically
                if (settings.syspromptModules?.quests !== false) {
                    const memoQuests = parseQuestsFromMemo(settings.currentMemo);
                    if (memoQuests.length) {
                        const { checkQuestDeadlines, renderQuestsAsPlainText } = chatCommitResult(ownsChat, await import('./quests.js'));
                        checkQuestDeadlines();

                        // Inject active quests as plain text into narrative context
                        const timeMatch = (settings.currentMemo || '').match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i);
                        const currentTime = timeMatch ? extractCurrentTimeStr(timeMatch[1]) : '';
                        // Re-parse after checkQuestDeadlines may have mutated the memo
                        const freshQuests = parseQuestsFromMemo(settings.currentMemo);
                        const questText = renderQuestsAsPlainText(freshQuests, currentTime);
                        if (questText) injections += questText;
                    }
                }

                // Once per chat: reinforce the status footer on the first user turn only
                // (near the bottom of early context — system prompt alone is often ignored).
                // Honors Control Room: disabled <end_of_output_footer> → no reminder.
                if (shouldInjectEndOfOutputFooterReminder(chat, content)) {
                    const footerReminder = buildEndOfOutputFooterReminder(settings);
                    if (footerReminder) {
                        injections += footerReminder;
                        if (settings.debugMode) console.log('[RPG Tracker] End-of-output footer reminder injected (first user turn).');
                    } else if (settings.debugMode) {
                        console.log('[RPG Tracker] End-of-output footer reminder skipped (disabled or empty format).');
                    }
                }
            }
        }



        // Keyword scan is extension-managed only. Native Keyword Activation leaves
        // matching to SillyTavern. Agent-owned cards still inject below either way —
        // otherwise [NPC_RELATIONS] can list an NPC whose card never appears (ST
        // native WI only injects when the book is selected and keys match).
        let triggered = [];
        if (isLorebookAgentRuntimeActive(settings) && !settings.routerNativeKeywordActivation && content) {
            const t0 = performance.now().toFixed(1);
            console.group(`[RPG|INTERCEPT] rpgTrackerInterceptor keyword pre-scan @ ${t0}ms`);
            console.log('skipInjection (Path 1 active):', skipInjection);
            console.log('activeRouterKeys BEFORE scan:', JSON.stringify(settings.activeRouterKeys || []));
            triggered = chatCommitResult(ownsChat, await scanAssistantOutputForKeywords(content, { sweepEnabled: false }).catch(() => []));
            console.log('activeRouterKeys AFTER scan:', JSON.stringify(settings.activeRouterKeys || []));
            console.log('newly triggered this scan:', triggered);
            console.log(`scan finished @ ${performance.now().toFixed(1) }ms`);

            if (triggered.length > 0 && typeof globalThis._rpgRenderRouterUI === 'function') {
                globalThis._rpgRenderRouterUI();
            }
            console.groupEnd();
        }

        if (isLorebookAgentRuntimeActive(settings) && !skipInjection) {
            if (!settings.routerNativeKeywordActivation) {
                if (triggered.length > 0) {
                    try {
                        const ctx = SillyTavern.getContext();
                        let loreBlock = '';
                        const bookCache = {};
                        for (const id of triggered) {
                            const [bookName, uid] = id.split('::');
                            if (!bookCache[bookName]) bookCache[bookName] = chatCommitResult(ownsChat, await ctx.loadWorldInfo(bookName));
                            const entry = bookCache[bookName]?.entries?.[uid];
                            if (entry?.content) {
                                loreBlock += buildInjectedEntryText(id, entry, settings);
                            }
                        }
                        if (loreBlock) {
                            loreInjections += `\n<font color="#d4a028">## NEWLY ACTIVATED LORE (KEYWORD MATCH)</font>\n${loreBlock.trim()}\n`;
                            console.log(`[RPG|INTERCEPT] Same-turn lore injected for ${triggered.length} entries.`);
                        }
                    } catch (e) {
                        if (!ownsChat()) return;

                        console.warn('[RPG Tracker] Same-turn lore injection failed:', e);
                    }
                }

                const triggeredSet = new Set(triggered);
                const persistent = (settings.keywordActivatedKeys || []).filter(id => !triggeredSet.has(id));
                if (persistent.length > 0) {
                    try {
                        const ctx = SillyTavern.getContext();
                        let persistBlock = '';
                        const bookCache = {};
                        for (const id of persistent) {
                            const [bookName, uid] = id.split('::');
                            if (!bookCache[bookName]) bookCache[bookName] = chatCommitResult(ownsChat, await ctx.loadWorldInfo(bookName));
                            const entry = bookCache[bookName]?.entries?.[uid];
                            if (entry?.content) {
                                persistBlock += buildInjectedEntryText(id, entry, settings);
                            }
                        }
                        if (persistBlock) {
                            loreInjections += `\n<font color="#d4a028">## ACTIVE LORE (KEYWORD)</font>\n${persistBlock.trim()}\n`;
                        }
                    } catch (e) {
                        if (!ownsChat()) return;

                        console.warn('[RPG Tracker] Persistent keyword lore re-injection failed:', e);
                    }
                }
            }

            // Agent-owned entries (not keyword-triggered). Always inject when the
            // router is on — including native keyword mode and empty user messages.
            const alreadyInjected = settings.routerNativeKeywordActivation
                ? new Set()
                : new Set([...triggered, ...(settings.keywordActivatedKeys || [])]);
            const agentOwned = (settings.activeRouterKeys || [])
                .filter(id => !alreadyInjected.has(id))
                .filter(id => {
                    const [bookName] = id.split('::');
                    const isWorld = bookName.toLowerCase().endsWith('_world') || bookName.toLowerCase() === 'world';
                    return !isWorld;
                });
            if (agentOwned.length > 0) {
                try {
                    const ctx = SillyTavern.getContext();
                    let agentBlock = '';
                    const bookCache = {};
                    for (const id of agentOwned) {
                        const [bookName, uid] = id.split('::');
                        if (!bookCache[bookName]) bookCache[bookName] = chatCommitResult(ownsChat, await ctx.loadWorldInfo(bookName));
                        const entry = bookCache[bookName]?.entries?.[uid];
                        if (entry?.content) {
                            agentBlock += buildInjectedEntryText(id, entry, settings);
                        }
                    }
                    if (agentBlock) {
                        loreInjections += `\n## ACTIVE LORE (AGENT)\n${agentBlock.trim()}\n`;
                    }
                } catch (e) {
                    if (!ownsChat()) return;

                    console.warn('[RPG Tracker] Agent-owned lore injection failed:', e);
                }
            }

            if (settings.worldProgressionEnabled && (settings.activeWorldKeys || []).length > 0) {
                try {
                    const ctx = SillyTavern.getContext();
                    let worldBlock = '';
                    const bookCache = {};
                    const sortedKeys = [...settings.activeWorldKeys].sort((a, b) => {
                        const [, uidA] = a.split('::');
                        const [, uidB] = b.split('::');
                        return Number(uidA) - Number(uidB);
                    });
                    for (const id of sortedKeys) {
                        const [bookName, uid] = id.split('::');
                        if (!bookCache[bookName]) bookCache[bookName] = chatCommitResult(ownsChat, await ctx.loadWorldInfo(bookName));
                        const entry = bookCache[bookName]?.entries?.[uid];
                        if (entry?.content) {
                            worldBlock += `### [${entry.key?.[0] || entry.comment || 'World Report'}]\n${substituteLoreMacros(entry.content)}\n\n`;
                        }
                    }
                    if (worldBlock) {
                        wpInjections = `\n## WORLD PROGRESSION REPORTS\n${worldBlock.trim()}\n`;
                    }
                } catch (e) {
                    if (!ownsChat()) return;

                    console.warn('[RPG Tracker] World progression injection failed:', e);
                }
            }
        }

        if (settings.debugMode) console.groupEnd();

        if (skipInjection || (!injections && !loreInjections && !wpInjections && !dungeonInjections)) return;

        // ── Injection dispatch ───────────────────────────────────────────────────
        //
        // Two independent streams:
        //
        //  1. CORE (injections): RNG Queue + State Memo + Quests
        //     Always prepended directly into the last user message.
        //     These are turn-critical operative data the model must act on NOW.
        //     Maximum salience — the model's attention is highest on its most
        //     recent input tokens.
        //
        //  2. LORE (loreInjections): Keyword Lore + Agent Lore
        //     Depth-configurable via routerDefaultPosition / routerDefaultDepth.
        //     When position === 4 ("at Depth"): spliced as a dedicated system
        //     message at the configured depth before the user message.
        //     Otherwise: folded into the user message with the core block
        //     (original legacy behaviour, equivalent salience).
        //
        // Cache note: both streams land in the dynamic tail of the context
        // (message[N-1] or adjacent). The prefix cache break point is identical
        // regardless of which stream carries which content.

        const useDepthInjection = settings.loreInjectionPosition === 4;
        const useWpDepthInjection = settings.worldProgressionInjectionPosition === 4;

        // When not using depth injection, fold lore/world progression into the core block so that
        // the user message receives one cohesive injection (original behaviour).
        let coreBlock = injections;
        if (!useDepthInjection && loreInjections) {
            coreBlock += loreInjections;
        }
        if (!useWpDepthInjection && wpInjections) {
            coreBlock += wpInjections;
        }

        // ── 1. Core injection → always into user message ─────────────────────────
        if (coreBlock) {
            const originalContent = extractTextContent(msg).trim();
            const displayContent = originalContent ? originalContent : "[Continue the narrative]";
            const userHeader = `\n### CURRENT USER INPUT\n${displayContent}\n`;

            if (typeof msg.content === 'string') {
                msg.content = coreBlock + userHeader;
                if (settings.debugMode) console.log("[Multihog Framework] Core injection prepended to string msg.content");
            } else if (Array.isArray(msg.content)) {
                const nonTextParts = msg.content.filter(p => p && p.type !== 'text');
                msg.content = [
                    { type: 'text', text: coreBlock + userHeader },
                    ...nonTextParts
                ];
                if (settings.debugMode) console.log("[Multihog Framework] Core injection prepended to array msg.content");
            } else if (typeof msg.mes === 'string') {
                msg.mes = coreBlock + userHeader;
                if (settings.debugMode) console.log("[Multihog Framework] Core injection prepended to msg.mes");
            } else {
                if (settings.debugMode) console.log("[Multihog Framework] Core injection failed — unknown msg structure:", Object.keys(msg));
            }

            if (settings.debugMode) {
                const label = (!useDepthInjection && loreInjections) ? 'Core+Lore (User Msg)' : 'Core (User Msg)';
                logTransaction(label, [{ role: 'user', content: coreBlock }]);
            }
        }

        // ── 2. Lore injection → configurable depth ───────────────────────────────
        // The `chat` array here is SillyTavern's internal format (.mes / .is_user /
        // .name / .extra). Setting extra.type = 'narrator' maps to role:'system'
        // when setOpenAIMessages() converts it to API format.
        if (dungeonInjections) {
            const dungeonDepth = settings.loreInjectionDepth ?? 4;
            const insertIdx = Math.max(0, chat.length - dungeonDepth);
            chat.splice(insertIdx, 0, {
                name: 'Dungeon Reality',
                mes: dungeonInjections,
                is_user: false,
                extra: { type: 'narrator' },
            });
            if (settings.debugMode) {
                console.log(`[Multihog Framework] Dungeon Reality depth injection: spliced at index ${insertIdx} (depth ${dungeonDepth}).`);
                logTransaction('Dungeon Reality (Depth Splice)', [{ role: 'system', content: dungeonInjections }]);
            }
        }

        if (useDepthInjection && loreInjections) {
            const depth = settings.loreInjectionDepth ?? 4;
            const insertIdx = Math.max(0, chat.length - depth);
            const roleVal = settings.loreInjectionRole ?? 0;
            const loreMessage = {
                name: 'RPG Framework',
                mes: loreInjections,
                is_user: roleVal === 1,
                extra: roleVal === 0 ? { type: 'narrator' } : {},
            };
            chat.splice(insertIdx, 0, loreMessage);
            if (settings.debugMode) {
                console.log(`[Multihog Framework] Lore depth injection: spliced at index ${insertIdx} (depth ${depth}), chat now ${chat.length} messages.`);
                const roleName = roleVal === 1 ? 'user' : roleVal === 2 ? 'assistant' : 'system';
                logTransaction('Lore (Depth Splice)', [{ role: roleName, content: loreInjections }]);
            }
        }

        // ── 3. World Progression injection → configurable depth ──────────────────
        if (useWpDepthInjection && wpInjections) {
            const wpDepth = settings.worldProgressionInjectionDepth ?? 4;
            const insertIdx = Math.max(0, chat.length - wpDepth);
            const wpRoleVal = settings.worldProgressionInjectionRole ?? 0;
            const wpMessage = {
                name: 'World Progression',
                mes: wpInjections,
                is_user: wpRoleVal === 1,
                extra: wpRoleVal === 0 ? { type: 'narrator' } : {},
            };
            chat.splice(insertIdx, 0, wpMessage);
            if (settings.debugMode) {
                console.log(`[Multihog Framework] World Progression depth injection: spliced at index ${insertIdx} (depth ${wpDepth}), chat now ${chat.length} messages.`);
                const roleName = wpRoleVal === 1 ? 'user' : wpRoleVal === 2 ? 'assistant' : 'system';
                logTransaction('World Progression (Depth Splice)', [{ role: roleName, content: wpInjections }]);
            }
        }

        // ── 4. Board-combat result → dedicated system/narrator message ───────
        // The result is never part of the player's message. It is appended at the
        // end of the prompt so the narrator sees the aftermath as authoritative
        // context immediately before generating.
        if (tacticalNarrationBlock) {
            const pending = getPendingNarration(settings, getActiveChatId());
            if (pending) {
                const resultId = String(pending.stateId || '');
                const resultKind = pending.kind;
                const alreadyInjected = chat.some(message => message?.extra?.tcResultId
                    && String(message.extra.tcResultId) === resultId);
                markNarrationInjected(settings, getActiveChatId());
                if (resultKind === 'lewd') {
                    markLewdResolutionDelivered(settings, getActiveChatId(), resultId);
                }
                if (!alreadyInjected) {
                    chat.push({
                        name: resultKind === 'lewd' ? 'Lewd Combat' : resultKind === 'traditional' ? 'Traditional Combat' : 'Tactical Combat',
                        mes: tacticalNarrationBlock,
                        is_user: false,
                        extra: { type: 'narrator', tcResultId: resultId, tcResultAt: Date.now() },
                    });
                    if (settings.debugMode) {
                        console.log(`[Multihog Framework] ${resultKind === 'lewd' ? 'Lewd' : resultKind === 'traditional' ? 'Traditional' : 'Tactical'} Combat result injected as a narrator message.`);
                    }
                }
            }
        }
    };
}

/**
 * Fuzzy-resolves an NPC name from narrative text to a Book::UID.
 * Handles partial matches (e.g. "Holdyn" matches "Ser Holdyn"),
 * bracket-prefix stripping (e.g. "[Active] Elena" → "Elena"),
 * and picks the shortest label that contains the query for precision.
 * @param {string} name - The NPC name from the narrative annotation.
 * @returns {Promise<string|null>} The resolved Book::UID or null.
 */
async function fuzzyResolveNpcName(name) {
    const query = name.toLowerCase().trim();
    if (!query) return null;

    const settings = getSettings();
    const manifest = await getLorebookManifest(true); // skipUpdate=true to prevent massive hard drive scan
    if (!manifest || !manifest.length) return null;

    // Only consider NPC entries (books ending in _npcs or _npc)
    const npcEntries = manifest.filter(e => {
        const bookName = (e.id || '').split('::')[0] || '';
        return /_npcs?$/i.test(bookName);
    });

    let bestMatch = null;
    let bestDiff = Infinity;

    for (const entry of npcEntries) {
        // Strip bracketed prefixes like [Active], [NPC], etc.
        const rawLabel = (entry.comment || entry.label || '').replace(/^\[.*?\]\s*/i, '').trim();
        const labelLower = rawLabel.toLowerCase();

        if (!labelLower) continue;

        // Exact match — return immediately
        if (labelLower === query) return entry.id;

        // Fuzzy: check if query is a substring of the label or vice-versa
        // e.g. "Holdyn" matches "Ser Holdyn", "Elena" matches "Elena Brightforge"
        // Must be at least 3 characters to prevent single-letter or empty strings matching everything
        if (labelLower.length >= 3 && (labelLower.includes(query) || query.includes(labelLower))) {
            // Prefer the match with the smallest length difference to the query
            const diff = Math.abs(labelLower.length - query.length);
            if (diff < bestDiff) {
                bestDiff = diff;
                bestMatch = entry.id;
            }
        }

        // Also check keywords for fuzzy match
        const keys = entry.keys || entry.key || [];
        for (const k of (Array.isArray(keys) ? keys : [keys])) {
            const kLower = String(k).toLowerCase().trim();
            if (!kLower) continue;
            
            if (kLower === query) {
                bestMatch = entry.id;
                break;
            }
            if (kLower.length >= 3 && (kLower.includes(query) || query.includes(kLower))) {
                const diff = Math.abs(kLower.length - query.length);
                if (diff < bestDiff) {
                    bestDiff = diff;
                    bestMatch = entry.id;
                }
                break;
            }
        }
    }

    return bestMatch;
}

/**
 * Restore the State Tracker memo when the user swipes to a different generation on the
 * last AI message. Uses rpgMemoActiveSwipe (not rpgActiveSwipe) so memo rollback stays
 * independent of the relationship swipe tracker.
 * @returns {{ anyChanged: boolean }}
 */
function applyMemoSwipeRollback(lastAiMsg, settings) {
    let anyChanged = false;
    if (settings.stateTrackerSwipeRollback === false || !lastAiMsg) {
        return { anyChanged };
    }

    lastAiMsg.extra = lastAiMsg.extra || {};
    const swipeId = lastAiMsg.swipe_id ?? 0;
    const prevSwipeId = lastAiMsg.extra.rpgMemoActiveSwipe ?? lastAiMsg.extra.rpgActiveSwipe;

    if (prevSwipeId !== undefined && prevSwipeId !== swipeId) {
        let targetMemo = lastAiMsg.extra.rpgMemoResult?.[swipeId];
        if (typeof targetMemo !== 'string') {
            targetMemo = lastAiMsg.extra.rpgMemoRollback?.[prevSwipeId] || lastAiMsg.extra.rpgMemoRollback?.[swipeId];
        }

        if (typeof targetMemo === 'string') {
            console.log(`[RPG Tracker] State swipe detected (${prevSwipeId}→${swipeId}): restoring memo snapshot.`);
            recordSchedulerEvent('memo_swipe_rollback', { prevSwipeId, swipeId, targetMemoLen: targetMemo.length });
            settings.currentMemo = targetMemo;

            if (Array.isArray(settings.memoHistory)) {
                const baseMemo = lastAiMsg.extra.rpgMemoRollback?.[prevSwipeId] || lastAiMsg.extra.rpgMemoRollback?.[swipeId];
                syncLiveMemoHistoryAfterSwipe(settings, targetMemo, baseMemo);
            }

            if (lastAiMsg.extra.rpgMemoRollback) delete lastAiMsg.extra.rpgMemoRollback[swipeId];

            if (typeof globalThis._rpgUpdateUIMemo === 'function') {
                globalThis._rpgUpdateUIMemo(targetMemo);
            }
            anyChanged = true;
        }
    }

    lastAiMsg.extra.rpgMemoActiveSwipe = swipeId;
    return { anyChanged };
}

/**
 * Undo/re-apply friendship/affection deltas when the user swipes between generations
 * on the last AI message. Shared by MESSAGE_SWIPED and the pre-generation interceptor.
 * @returns {{ anyChanged: boolean, bailEarly: boolean }}
 */
function applyRelationshipSwipeRollback(lastAiMsg, settings) {
    let anyChanged = false;
    if (!settings.npcRelationshipBars || !lastAiMsg) return { anyChanged, bailEarly: false };

    lastAiMsg.extra = lastAiMsg.extra || {};
    const swipeId = lastAiMsg.swipe_id ?? 0;
    const relMax = getNpcRelationshipMax(settings);

    if (Array.isArray(lastAiMsg.extra.rpgProcessedTags)) {
        lastAiMsg.extra.rpgProcessedTags = { [swipeId]: lastAiMsg.extra.rpgProcessedTags };
    } else if (!lastAiMsg.extra.rpgProcessedTags) {
        lastAiMsg.extra.rpgProcessedTags = {};
    }
    lastAiMsg.extra.rpgRollbackData = lastAiMsg.extra.rpgRollbackData || {};

    const alreadyScanned = lastAiMsg.extra.rpgProcessedTags[swipeId] !== undefined;

    if (lastAiMsg.extra.rpgActiveSwipe !== undefined && lastAiMsg.extra.rpgActiveSwipe !== swipeId) {
        const prevSwipeId = lastAiMsg.extra.rpgActiveSwipe;
        console.log(`[RPG Tracker] Relationship swipe change: prev=${prevSwipeId}, current=${swipeId}`);
        recordSchedulerEvent('relationship_swipe_change', { prevSwipeId, swipeId });

        if (lastAiMsg.extra.rpgRollbackData[prevSwipeId]) {
            console.log(`[RPG Tracker] Rolling back previous swipe ${prevSwipeId} relationship allocations.`);
            for (const rb of lastAiMsg.extra.rpgRollbackData[prevSwipeId]) {
                if (settings.npcRelationshipValues && settings.npcRelationshipValues[rb.npcId]) {
                    const current = settings.npcRelationshipValues[rb.npcId][rb.field] ?? 0;
                    if (rb.expectedValue !== undefined && current !== rb.expectedValue) {
                        console.log(`[RPG Tracker] Aborting rollback for ${rb.npcId}: User manually edited slider.`);
                        continue;
                    }
                    settings.npcRelationshipValues[rb.npcId][rb.field] = clampRelationshipValue(current - rb.actualAppliedDelta, relMax);
                }
                if (settings.npcRelationshipLog && Array.isArray(settings.npcRelationshipLog[rb.npcId])) {
                    settings.npcRelationshipLog[rb.npcId] = settings.npcRelationshipLog[rb.npcId].filter(l => l.timestamp !== rb.logTimestamp);
                }
            }
            anyChanged = true;
        }

        if (alreadyScanned) {
            if (lastAiMsg.extra.rpgRollbackData[swipeId]?.length > 0) {
                console.log(`[RPG Tracker] Re-applying saved allocations for swipe ${swipeId}`);
                for (const rb of lastAiMsg.extra.rpgRollbackData[swipeId]) {
                    if (settings.npcRelationshipValues && settings.npcRelationshipValues[rb.npcId]) {
                        const current = settings.npcRelationshipValues[rb.npcId][rb.field] ?? 0;
                        const newValue = clampRelationshipValue(current + rb.actualAppliedDelta, relMax);
                        settings.npcRelationshipValues[rb.npcId][rb.field] = newValue;
                        rb.expectedValue = newValue;
                        rb.newValue = newValue;
                    }
                    if (settings.npcRelationshipLog) {
                        settings.npcRelationshipLog[rb.npcId] = settings.npcRelationshipLog[rb.npcId] || [];
                        const hasLog = settings.npcRelationshipLog[rb.npcId].some(l => l.timestamp === rb.logTimestamp);
                        if (!hasLog) {
                            settings.npcRelationshipLog[rb.npcId].push({
                                timestamp: rb.logTimestamp,
                                field: rb.field,
                                delta: rb.delta,
                                newValue: settings.npcRelationshipValues[rb.npcId][rb.field],
                                source: 'Swipe restore'
                            });
                            if (settings.npcRelationshipLog[rb.npcId].length > HISTORY_ENTRY_LIMIT) {
                                settings.npcRelationshipLog[rb.npcId].shift();
                            }
                        }
                    }
                }
                anyChanged = true;
            }
            lastAiMsg.extra.rpgActiveSwipe = swipeId;
            return { anyChanged, bailEarly: true };
        }

        lastAiMsg.extra.rpgProcessedTags[swipeId] = [];
        lastAiMsg.extra.rpgRollbackData[swipeId] = [];
    }

    lastAiMsg.extra.rpgActiveSwipe = swipeId;
    lastAiMsg.extra.rpgProcessedTags[swipeId] = lastAiMsg.extra.rpgProcessedTags[swipeId] || [];
    lastAiMsg.extra.rpgRollbackData[swipeId] = lastAiMsg.extra.rpgRollbackData[swipeId] || [];

    return { anyChanged, bailEarly: false };
}

/**
 * If the Lorebook Agent's most recent pass ran while `msg` was showing a swipe that is
 * no longer active (i.e. the user swiped away from it), undo that pass and prime the
 * run-every throttle so the agent fires again on the very next generation. This keeps
 * "Run every N msgs" swipe-safe: without it, a discarded swipe's content would still
 * count toward (and advance past) the "since last run" watermark, permanently skipping
 * that segment of the conversation from the agent's view.
 * @param {any} msg - The last AI message, as resolved by the caller.
 */
async function maybeRollbackRouterPassForSwipe(msg) {
    const ownsOperation = createChatCommitGuard(getActiveChatId(), getActiveChatId);
    try {
    const passChatId = runtimeState.currentChatId;
    if (!msg?.extra || msg.extra.rpgRouterRanForSwipe === undefined) return;

    const currentSwipeId = msg.swipe_id ?? 0;
    if (msg.extra.rpgRouterRanForSwipe === currentSwipeId) return;

    if (isRouterRunning()) return;

    const settings = getSettings();
    if (settings.routerSwipeRollback === false) {
        recordSchedulerEvent('la_swipe_rollback_skipped', {
            reason: 'setting_disabled',
            fromSwipe: msg.extra.rpgRouterRanForSwipe,
            toSwipe: currentSwipeId,
        });
        clearRouterSwipeMarkers(msg);
        return;
    }

    const runId = msg.extra.rpgRouterRunId;
    const postWm = msg.extra.rpgRouterPostPassWatermark;
    const latest = settings.routerHistory?.[0];

    // Only auto-rollback if this pass is still the most recent one in history.
    let historyIndex = -1;
    if (runId && latest?.runId === runId) {
        historyIndex = 0;
    } else if (!runId && postWm !== undefined && settings.routerLastRunChatLength === postWm) {
        historyIndex = 0; // legacy passes stamped before runId existed
    }

    if (historyIndex < 0) {
        console.log('[RPG Tracker] Lorebook Agent swipe rollback skipped: pass superseded or no matching history entry.');
        recordSchedulerEvent('la_swipe_rollback_skipped', { reason: 'no_history_match', runId, postWm, currentSwipeId });
        clearRouterSwipeMarkers(msg);
        return;
    }

    console.log(`[RPG Tracker] Lorebook Agent pass was based on abandoned swipe ${msg.extra.rpgRouterRanForSwipe}→${currentSwipeId}; rolling back and re-priming run-every.`);
    recordSchedulerEvent('la_swipe_rollback_attempt', { historyIndex, runId, fromSwipe: msg.extra.rpgRouterRanForSwipe, toSwipe: currentSwipeId });
    const ok = chatCommitResult(ownsOperation, await rollbackRouterPass(historyIndex));
    if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) return;
    if (ok) {
        clearRouterSwipeMarkers(msg);
        const primeTo = Math.max(0, (settings.routerRunEvery || 1) - 1);
        setRouterAutoTick(primeTo, 'swipe_la_rollback_prime', { runEvery: settings.routerRunEvery || 1 });
        recordSchedulerEvent('la_swipe_rollback_ok', { primedTick: primeTo });
    } else {
        console.warn('[RPG Tracker] Auto-rollback of Lorebook Agent pass failed; markers kept for retry.');
        recordSchedulerEvent('la_swipe_rollback_failed', { historyIndex, runId });
    }

    } catch (error) {
        if (!ownsOperation()) return;
        throw error;
    }
}

async function maybeRollbackAgentsForSwipe(msg, { lorebook = true } = {}) {
    const ownsOperation = createChatCommitGuard(getActiveChatId(), getActiveChatId);
    try {
    const passChatId = runtimeState.currentChatId;
    if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) return;
    const mapRolled = chatCommitResult(ownsOperation, await maybeRollbackMapUpdaterForSwipe(msg));
    if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) return;
    if (mapRolled) {
        const primeTo = Math.max(0, (getSettings().mapUpdaterRunEvery || 1) - 1);
        setMapUpdaterAutoTick(primeTo, 'swipe_map_updater_rollback_prime');
    } else {
        // Occupancy snapshots earlier in the same turn; restoring evolution after
        // occupancy rollback would undo that occupancy restore.
        chatCommitResult(ownsOperation, await maybeRollbackMapEvolutionForSwipe(msg));
        if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) return;
    }
    if (lorebook) chatCommitResult(ownsOperation, await maybeRollbackRouterPassForSwipe(msg));

    } catch (error) {
        if (!ownsOperation()) return;
        throw error;
    }
}

function clearRouterSwipeMarkers(msg) {
    if (!msg?.extra) return;
    delete msg.extra.rpgRouterRanForSwipe;
    delete msg.extra.rpgRouterRunId;
    delete msg.extra.rpgRouterPrePassWatermark;
    delete msg.extra.rpgRouterPostPassWatermark;
}

/**
 * Detect explicit OOC `CLASSES` / `/classes` invocation from user input.
 * @param {string} text
 * @returns {boolean}
 */
export function isClassesOocCommand(text) {
    return /^\s*(?:\/?classes)\b/i.test(String(text || ''));
}

/**
 * Extract the PC's Class name and Level from the `[CHARACTER]` block of a memo.
 * @param {string} memo
 * @returns {{ className: string, level: number, pcName: string }}
 */
export function extractPcClassAndLevelFromMemo(memo) {
    return extractPcIdentityFromMemo(memo);
}

function extractPresentNamesFromMemo(memo) {
    const src = String(memo || '');
    if (!src) return [];
    const names = [];
    const seen = new Set();
    const skipHeaderRx = /^(?:combat\s+state|enemies|non-party\s+allies|allies|round|turn|hp|ac|status|attack|attacks|damage|spells|cantrips|level\s+\d+|saves|skills|weapons|abilities|traits|notes|willpower|location|gear|armor|items|effects|conditions|speed|initiative|role|tier|class|hd|bab|apr|attr|attributes|description|disposition|relationship|intent|end_combat|none)$/i;
    const blockRx = /\[(NPCS|COMBAT|PARTY)\]([\s\S]*?)\[\/\1\]/gi;
    let blockMatch;
    while ((blockMatch = blockRx.exec(src)) !== null) {
        const body = String(blockMatch[2] || '')
            .replace(/<[^>]+>/g, '')
            .replace(/\(\([^)]*\)\)/g, '');
        for (const rawLine of body.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) continue;
            const m = line.match(/^(?:[-*+•]\s*)?([^(\n:[\]]{1,60}?)\s*(?:\(|:)/);
            if (!m) continue;
            const candidate = m[1].replace(/\s+/g, ' ').trim();
            if (!candidate || candidate.length < 2 || skipHeaderRx.test(candidate)) continue;
            const key = candidate.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            names.push(candidate);
        }
    }
    return names;
}

function extractRecentAssistantNarrative(chat, maxMessages = 2, maxChars = 2000) {
    if (!Array.isArray(chat) || !chat.length) return '';
    const snippets = [];
    for (let i = chat.length - 1; i >= 0 && snippets.length < maxMessages; i -= 1) {
        const m = chat[i];
        if (!m) continue;
        const role = String(m.role || m.Role || '').toLowerCase().trim();
        if (m.is_user || m.is_system || role === 'user' || role === 'human' || role === 'player' || role === 'system') {
            continue;
        }
        const text = extractTextContent(m).trim();
        if (text) snippets.unshift(text);
    }
    const joined = snippets.join('\n\n').trim();
    return joined.length > maxChars ? joined.slice(-maxChars) : joined;
}

function getCompanionList(state) {
    const raw = state?.companions;
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === 'object') return Object.values(raw);
    return [];
}

const COMPANION_CLASS_MUTATION_TYPES = new Set(['class_change', 'forced_class_change', 'hybrid_formed']);
const SPECIES_MUTATION_TYPES = new Set(['race_evolution', 'forced_race_change', 'race_reclaimed', 'race_set']);

function collectUpdatedCompanionsFromResult(result) {
    const entries = Array.isArray(result?.applied) ? result.applied : [];
    const updated = [];
    for (const entry of entries) {
        const ann = entry?.annotation;
        const targetCharacter = String(entry?.targetCharacter || '').trim();
        if (!targetCharacter || !ann || !COMPANION_CLASS_MUTATION_TYPES.has(ann.type)) continue;
        if (entry?.result?.ok === false) continue;
        const className = String(entry?.result?.newClassName || ann.newClass || ann.className || '').trim();
        if (className) {
            updated.push({ name: targetCharacter, className });
        }
    }
    return updated;
}

function collectUpdatedSpeciesFromResult(result, pcName = '') {
    const entries = Array.isArray(result?.applied) ? result.applied : [];
    const updated = [];
    for (const entry of entries) {
        const ann = entry?.annotation;
        if (!ann || !SPECIES_MUTATION_TYPES.has(ann.type)) continue;
        if (entry?.result?.ok === false) continue;
        const targetCharacter = String(entry?.targetCharacter || '').trim();
        const isPc = !targetCharacter;
        const name = targetCharacter || String(pcName || '').trim();
        const raceName = String(
            entry?.result?.newRaceName
            || entry?.result?.raceName
            || (ann.type === 'race_reclaimed' && entry?.result?.unlocked === true
                ? entry?.result?.subject?.raceName
                : '')
            || ann.newRace
            || ann.raceName
            || '',
        ).trim();
        if (raceName) {
            updated.push({ name, raceName, isPc });
        }
    }
    return updated;
}

function mergePartySpeciesIntoCompanions(partyCompanions = [], partySpecies = []) {
    const merged = [];
    const byNameKey = new Map();
    for (const unit of (Array.isArray(partyCompanions) ? partyCompanions : [])) {
        if (!unit?.name) continue;
        const copy = { ...unit };
        const key = copy.name.trim().toLowerCase();
        if (!byNameKey.has(key)) {
            byNameKey.set(key, copy);
            merged.push(copy);
        }
    }
    for (const sp of (Array.isArray(partySpecies) ? partySpecies : [])) {
        if (!sp?.name || !sp?.raceName) continue;
        const key = sp.name.trim().toLowerCase();
        const existing = byNameKey.get(key);
        if (existing) {
            if (!existing.raceName) existing.raceName = sp.raceName;
        } else {
            const entry = { name: sp.name, raceName: sp.raceName };
            byNameKey.set(key, entry);
            merged.push(entry);
        }
    }
    return merged;
}

function buildPartyUnitsForSync(memo, racesEnabled = false) {
    const partyCompanions = extractPartyCompanionsFromMemo(memo);
    if (!racesEnabled) return partyCompanions;
    return mergePartySpeciesIntoCompanions(partyCompanions, extractPartySpeciesFromMemo(memo));
}

function seedCompiledRaceEvolutionsOnSubject(subject, raceCard) {
    if (!subject || !raceCard || !Array.isArray(raceCard.evolutionSeeds) || !raceCard.evolutionSeeds.length) {
        return false;
    }
    const matchesRace = (raceCard.id && subject.raceId === raceCard.id)
        || (subject.raceName && raceCard.name && subject.raceName.trim().toLowerCase() === raceCard.name.trim().toLowerCase());
    if (!matchesRace) return false;
    if (!subject.raceRoster || typeof subject.raceRoster !== 'object' || Array.isArray(subject.raceRoster)) {
        subject.raceRoster = { evolutions: [], transformations: [] };
    }
    if (!Array.isArray(subject.raceRoster.evolutions)) subject.raceRoster.evolutions = [];
    let seeded = false;
    for (const seed of raceCard.evolutionSeeds) {
        if (!seed?.name) continue;
        if (subject.raceName && seed.name.trim().toLowerCase() === subject.raceName.trim().toLowerCase()) continue;
        const exists = subject.raceRoster.evolutions.some(
            ev => ev?.name && ev.name.trim().toLowerCase() === seed.name.trim().toLowerCase(),
        );
        if (exists) continue;
        const seedId = seed.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'race';
        subject.raceRoster.evolutions.push({
            id: seedId,
            raceId: seedId,
            name: seed.name,
            condition: seed.condition || `Awaken your ${raceCard.name} heritage and complete an evolutionary trial.`,
            parents: [raceCard.name],
            status: 'available',
            fromRaceId: subject.raceId || raceCard.id,
            addedAt: Date.now(),
        });
        seeded = true;
    }
    return seeded;
}

function isNoOpClassAnnotationEntry(entry) {
    const res = entry?.result;
    if (!res || typeof res !== 'object') return false;
    return Boolean(
        res.alreadyDone
        || res.unmatched
        || res.skippedCompanion
        || res.mismatchedClass
        || res.mechanicalStep
        || res.paused,
    );
}

/**
 * Retrieve the active chat's Dynamic Class System state, lazily seeding from
 * `[CHARACTER]`'s Class line if no state exists yet.
 * @param {object} settings
 * @param {string} chatId
 * @returns {object|null}
 */
export function ensureChatClassSystemState(settings, chatId) {
    if (!settings || settings.classSystemEnabled !== true || !chatId) return null;
    const { className, pcName } = extractPcClassAndLevelFromMemo(settings.currentMemo);
    const racesEnabled = settings.classSystemRacesEnabled === true;
    const pcSpecies = racesEnabled
        ? extractPcSpeciesFromContext(settings.currentMemo, settings, chatId)
        : '';

    let state = getClassSystemState(settings, chatId);
    let created = false;
    if (!state) {
        if (!className && !pcSpecies) return null;
        state = createEmptyClassSystemState(chatId, className, pcSpecies);
        created = true;
    }
    let mutated = created;
    const registry = ensureSkillRegistry(settings);
    if (state && racesEnabled && !state.raceId && pcSpecies) {
        const raceRes = setCharacterRace(state, pcSpecies, registry, {
            evolutionsEnabled: settings.classSystemRaceEvolutionsEnabled === true,
        });
        if (raceRes?.ok) mutated = true;
    } else if (created && racesEnabled && state?.raceId && settings.classSystemRaceEvolutionsEnabled === true) {
        const compiledCard = findSkillRace(registry, state.raceId);
        if (compiledCard?.compiled === true && seedCompiledRaceEvolutionsOnSubject(state, compiledCard)) {
            mutated = true;
        }
    }
    if (state && settings.classSystemTrackCompanions === true) {
        const partyCompanions = buildPartyUnitsForSync(settings.currentMemo, racesEnabled);
        const syncRes = syncPartyCompanionsIntoState(state, partyCompanions);
        if (syncRes?.enrolled || syncRes?.updated || syncRes?.benched) mutated = true;
    }
    if (state && racesEnabled) {
        if (state.raceName) {
            registerRaceDraftInRegistry(settings, state.raceId, state.raceName, {
                ownerName: pcName || 'Player',
                kind: state.raceHistory?.[state.raceId]?.kind || 'base',
                source: 'memo',
            });
        }
        if (settings.classSystemTrackCompanions === true) {
            for (const comp of getCompanionList(state)) {
                if (!comp || typeof comp !== 'object' || !comp.name || !comp.raceName) continue;
                registerRaceDraftInRegistry(settings, comp.raceId, comp.raceName, {
                    ownerName: comp.name,
                    kind: comp.raceHistory?.[comp.raceId]?.kind || 'base',
                    source: 'memo',
                });
            }
        }
    }
    if (mutated && state) {
        setClassSystemState(settings, chatId, state);
    }
    return state;
}

/**
 * Immediately seed `[CLASS_SYSTEM]` for the active chat from `[CHARACTER]`
 * (if not yet present), display it on the State Tracker, and trigger
 * non-blocking Class Card / Ambition / Companion compilation.
 *
 * @param {object} settings
 * @param {string} chatId
 * @param {{ save?: boolean, updateUi?: boolean, recentNarrative?: string, forceSync?: boolean }} [options]
 * @returns {{ ok: boolean, state: object|null }}
 */
export function bootstrapClassSystemForActiveChat(settings, chatId, options = {}) {
    if (!settings || settings.classSystemEnabled !== true || !chatId) {
        return { ok: false, state: null };
    }
    const state = ensureChatClassSystemState(settings, chatId);
    if (!state) return { ok: false, state: null };
    const memo = String(settings.currentMemo || '');
    const needsRaceLineSync = settings.classSystemRacesEnabled === true
        && Boolean(state.raceName)
        && !/\[CLASS_SYSTEM\][\s\S]*?(?:^|\n)\s*Race\s*:/i.test(memo);
    const needsMemoSync = !/\[CLASS_SYSTEM\]/i.test(memo) || needsRaceLineSync || options.forceSync === true;
    if (needsMemoSync) {
        syncClassSystemIntoMemoAndPersist(settings, chatId, state, {
            save: options.save !== false,
            updateUi: options.updateUi !== false,
        });
    }
    scheduleMissingClassCompilations(settings, chatId, state, options.recentNarrative || memo);
    return { ok: true, state };
}

/**
 * Synchronize the Dynamic Class System state into `[CLASS_SYSTEM]` and
 * `[ABILITIES]` of `settings.currentMemo`, update `skillRegistry`, and persist.
 * @param {object} settings
 * @param {string} chatId
 * @param {object} state
 * @param {{ save?: boolean, updateUi?: boolean, updatedCompanions?: Array<{ name: string, className: string }>, updatedSpecies?: Array<{ name: string, raceName: string, isPc?: boolean }> }} [options]
 */
export function syncClassSystemIntoMemoAndPersist(settings, chatId, state, options = {}) {
    if (!settings || !chatId || !state) return;
    const registry = ensureSkillRegistry(settings);
    const { pcName, level } = extractPcClassAndLevelFromMemo(settings.currentMemo);
    const trackCompanions = settings.classSystemTrackCompanions === true;
    const racesEnabled = settings.classSystemRacesEnabled === true;
    const evolutionsEnabled = settings.classSystemRaceEvolutionsEnabled === true;
    const transformationsEnabled = settings.classSystemTransformationsEnabled === true;

    if (Array.isArray(options.updatedCompanions) && options.updatedCompanions.length && settings.currentMemo) {
        let updatedMemo = String(settings.currentMemo || '');
        for (const upd of options.updatedCompanions) {
            if (upd?.name && upd?.className) {
                updatedMemo = syncCompanionClassHeaderInPartyMemo(updatedMemo, upd.name, upd.className);
            }
        }
        settings.currentMemo = updatedMemo;
    }

    if (Array.isArray(options.updatedSpecies) && options.updatedSpecies.length && settings.currentMemo) {
        let updatedMemo = String(settings.currentMemo || '');
        for (const upd of options.updatedSpecies) {
            if (upd?.raceName) {
                updatedMemo = syncSpeciesInMemo(updatedMemo, upd.name || '', upd.raceName, { isPc: upd.isPc === true });
            }
        }
        settings.currentMemo = updatedMemo;
    }

    if (trackCompanions && state.companions) {
        syncPartyCompanionsIntoState(state, buildPartyUnitsForSync(settings.currentMemo, racesEnabled));
    }

    setClassSystemState(settings, chatId, state);
    syncClassLoadoutToRegistry(settings, state, pcName || 'Player', { level, racesEnabled });

    if (trackCompanions && state.companions) {
        for (const comp of getCompanionList(state)) {
            if (comp && typeof comp === 'object' && comp.paused !== true && comp.role === 'party' && comp.name
                && (comp.activeClassName || (racesEnabled && (comp.raceName || comp.raceId)))) {
                syncClassLoadoutToRegistry(settings, comp, comp.name, { level, racesEnabled });
            }
        }
    }

    const loadout = computeActiveClassLoadout(state, registry, { level, racesEnabled });
    const block = buildClassSystemMemoBlock(state, registry, {
        includeCompanions: trackCompanions,
        includeRaces: racesEnabled,
        includeEvolutions: evolutionsEnabled,
        includeTransformations: transformationsEnabled,
    });
    if (block) {
        let nextMemo = replaceClassSystemBlock(settings.currentMemo || '', block);
        nextMemo = syncClassSkillsIntoMemo(nextMemo, loadout);
        settings.currentMemo = nextMemo;
    }
    if (options.updateUi !== false) {
        globalThis._rpgUpdateUIMemo?.(settings.currentMemo);
    }
    if (options.save !== false) {
        void saveSettings();
        if (settings.chatLinkEnabled) saveChatState(chatId);
    }
}

function extractPartyCompanionsFromMemo(memo) {
    const src = String(memo || '');
    const partyMatch = src.match(/\[PARTY\]([\s\S]*?)\[\/PARTY\]/i);
    if (!partyMatch) return [];
    const companions = [];
    const seen = new Set();
    for (const rawLine of String(partyMatch[1] || '').split(/\r?\n/)) {
        const line = rawLine.replace(/<[^>]+>/g, '').replace(/\(\([^)]*\)\)/g, '').trim();
        if (!line) continue;
        // Match lines like "Lyra (Cleric, Lv 3): 24/24 HP" or "- Lyra (High Elf, Battle Cleric): ..."
        const m = line.match(/^(?:[-*+•]\s*)?([A-Za-z][^(\n:]{1,50}?)\s*\(\s*([^)\n]{2,80}?)\s*\)\s*:/);
        if (!m) continue;
        const name = m[1].trim();
        let cleanedClass = m[2]
            .replace(/^(?:level|lvl|lv\.?)\s*[:.]?\s*\d+\s*[-:,·/]?\s*/i, '')
            .replace(/\s*\((?:level|lvl|lv\.?)\s*[:.]?\s*\d+[^)]*\)\s*$/i, '')
            .replace(/\s*(?:,|·|-|\/)?\s*(?:level|lvl|lv\.?)\s*[:.]?\s*\d+\s*$/i, '')
            .trim();
        if (cleanedClass.includes(',')) {
            const parts = cleanedClass.split(',').map(p => p.trim()).filter(p => p && !/^(?:level|lvl|lv\.?)\s*[:.]?\s*\d+$/i.test(p));
            if (parts.length) cleanedClass = parts[parts.length - 1];
        }
        if (/\s*\/\s*/.test(cleanedClass)) {
            const parts = cleanedClass.split(/\s*\/\s*/).map(p => p.trim()).filter(Boolean);
            if (parts.length >= 2) cleanedClass = parts[parts.length - 1];
        }
        const rawClass = cleanedClass.trim();
        if (!name || !rawClass || /^(unknown|none|n\/a|hp|ac)$/i.test(rawClass)) continue;
        const key = `${name.toLowerCase()}:${rawClass.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        companions.push({ name, classLabel: rawClass });
    }
    return companions;
}

/**
 * Trigger non-blocking compile-once Class Card, Race Card, Transformation Form,
 * & Ambition Checklist synthesis whenever an active class, race, unlocked form,
 * pinned ambition, or `[PARTY]` / tracked companion entry lacks compiled data.
 * @param {object} settings
 * @param {string} chatId
 * @param {object} state
 * @param {string} recentNarrative
 */
export function scheduleMissingClassCompilations(settings, chatId, state, recentNarrative = '') {
    if (!settings || settings.classSystemEnabled !== true || !chatId || !state) return;
    const registry = ensureSkillRegistry(settings);
    const { pcName: memoPcName } = extractPcClassAndLevelFromMemo(settings.currentMemo);
    const activeExisting = state.activeClassName
        ? findSkillClass(registry, state.activeClassId || state.activeClassName)
        : null;
    const needsClassCard = !!state.activeClassName && activeExisting?.compiled !== true;
    const needsAmbitionSteps = state.ambition?.targetName
        && (!Array.isArray(state.ambition.steps) || state.ambition.steps.length === 0);

    const trackCompanions = settings.classSystemTrackCompanions === true;
    const racesEnabled = settings.classSystemRacesEnabled === true;
    const transformationsEnabled = settings.classSystemTransformationsEnabled === true;
    const partyCompanions = extractPartyCompanionsFromMemo(settings.currentMemo);
    const uncompiledCompanions = [];
    const seenCompUnit = new Set();
    const pushUncompiledUnit = (name, classLabel) => {
        if (!classLabel) return;
        if (findSkillClass(registry, classLabel)?.compiled === true) return;
        const key = `${String(name || '').toLowerCase()}:${String(classLabel).toLowerCase()}`;
        if (seenCompUnit.has(key)) return;
        seenCompUnit.add(key);
        uncompiledCompanions.push({ name: name || '', classLabel });
    };

    for (const unit of partyCompanions) {
        pushUncompiledUnit(unit.name, unit.classLabel);
    }
    let needsCompanionAmbitions = false;
    if (trackCompanions) {
        for (const comp of getCompanionList(state)) {
            if (!comp || typeof comp !== 'object' || comp.paused === true || !comp.name) continue;
            if (comp.activeClassName && findSkillClass(registry, comp.activeClassId || comp.activeClassName)?.compiled !== true) {
                pushUncompiledUnit(comp.name, comp.activeClassName);
            }
            if (comp.ambition?.targetName && (!Array.isArray(comp.ambition.steps) || comp.ambition.steps.length === 0)) {
                needsCompanionAmbitions = true;
            }
        }
    }

    const uncompiledRaces = [];
    const raceEntryByKey = new Map();
    const pushUncompiledRace = (raceName, kind = 'base', ownerName = '') => {
        const cleanRace = String(raceName || '').trim();
        if (!cleanRace) return;
        if (findSkillRace(registry, cleanRace)?.compiled === true) return;
        const key = cleanRace.toLowerCase();
        let item = raceEntryByKey.get(key);
        if (!item) {
            item = { name: cleanRace, kind: kind || 'base', owners: [] };
            raceEntryByKey.set(key, item);
            uncompiledRaces.push(item);
        }
        if (ownerName && !item.owners.some(o => o.name === ownerName)) {
            item.owners.push({ type: 'character', name: ownerName });
        }
    };

    const uncompiledForms = [];
    const formEntryByKey = new Map();
    const pushUncompiledForm = (formName, ownerName = '') => {
        const cleanForm = String(formName || '').trim();
        if (!cleanForm) return;
        if (findSkillForm(registry, cleanForm)?.compiled === true) return;
        const key = cleanForm.toLowerCase();
        let item = formEntryByKey.get(key);
        if (!item) {
            item = { name: cleanForm, owners: [] };
            formEntryByKey.set(key, item);
            uncompiledForms.push(item);
        }
        if (ownerName && !item.owners.some(o => o.name === ownerName)) {
            item.owners.push({ type: 'character', name: ownerName });
        }
    };

    if (racesEnabled) {
        if (state.raceName) {
            const pcRaceKind = state.raceHistory?.[state.raceId]?.kind || 'base';
            pushUncompiledRace(state.raceName, pcRaceKind, memoPcName || '');
        }
        if (trackCompanions) {
            for (const comp of getCompanionList(state)) {
                if (!comp || typeof comp !== 'object' || comp.paused === true || !comp.name) continue;
                if (comp.raceName) {
                    const compRaceKind = comp.raceHistory?.[comp.raceId]?.kind || 'base';
                    pushUncompiledRace(comp.raceName, compRaceKind, comp.name);
                }
            }
        }
        if (transformationsEnabled) {
            if (state.activeFormName) {
                pushUncompiledForm(state.activeFormName, memoPcName || '');
            }
            for (const formItem of (Array.isArray(state.raceRoster?.transformations) ? state.raceRoster.transformations : [])) {
                if (!formItem?.name) continue;
                if (formItem.status === 'unlocked' || formItem.status === 'ready' || formItem.gmReady === true) {
                    pushUncompiledForm(formItem.name, memoPcName || '');
                }
            }
            if (trackCompanions) {
                for (const comp of getCompanionList(state)) {
                    if (!comp || typeof comp !== 'object' || comp.paused === true || !comp.name) continue;
                    if (comp.activeFormName) {
                        pushUncompiledForm(comp.activeFormName, comp.name);
                    }
                    for (const formItem of (Array.isArray(comp.raceRoster?.transformations) ? comp.raceRoster.transformations : [])) {
                        if (!formItem?.name) continue;
                        if (formItem.status === 'unlocked' || formItem.status === 'ready' || formItem.gmReady === true) {
                            pushUncompiledForm(formItem.name, comp.name);
                        }
                    }
                }
            }
        }
    }

    if (
        !needsClassCard
        && !needsAmbitionSteps
        && !uncompiledCompanions.length
        && !needsCompanionAmbitions
        && !uncompiledRaces.length
        && !uncompiledForms.length
    ) {
        return;
    }

    void (async () => {
        try {
            const liveSettings = getSettings();
            if (liveSettings.classSystemEnabled !== true) return;
            if (getActiveChatId() !== chatId) return;
            const liveState = getClassSystemState(liveSettings, chatId);
            if (!liveState) return;
            const liveRegistry = ensureSkillRegistry(liveSettings);
            const { level, pcName } = extractPcClassAndLevelFromMemo(liveSettings.currentMemo);
            let changed = false;
            let registryChanged = false;

            if (needsClassCard && liveState.activeClassName && findSkillClass(liveRegistry, liveState.activeClassId || liveState.activeClassName)?.compiled !== true) {
                const res = await compileClassCardWithAgent(
                    liveState.activeClassName,
                    {
                        recentNarrative: String(recentNarrative || '').slice(-1500),
                        owners: pcName ? [{ type: 'character', name: pcName }] : [],
                    },
                    liveSettings,
                    { force: false },
                );
                const card = res?.ok ? res.classCard : null;
                if (card) {
                    upsertSkillClass(liveSettings, card, { force: false });
                    if (Array.isArray(card.promotionSeeds) && card.promotionSeeds.length) {
                        if (!liveState.roster) liveState.roster = { promotions: [], hybrids: [], discoverables: [] };
                        for (const seed of card.promotionSeeds) {
                            if (!seed?.name) continue;
                            const exists = liveState.roster.promotions.some(p => p.name.toLowerCase() === seed.name.toLowerCase());
                            if (!exists) {
                                liveState.roster.promotions.push({
                                    id: seed.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                                    classId: seed.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                                    name: seed.name,
                                    condition: seed.condition || `Master ${card.name}`,
                                    parents: [card.name],
                                    status: 'available',
                                    fromClassId: liveState.activeClassId,
                                    addedAt: Date.now(),
                                });
                            }
                        }
                    }
                    changed = true;
                    registryChanged = true;
                }
            }

            if (needsAmbitionSteps && liveState.ambition?.targetName && (!liveState.ambition.steps || !liveState.ambition.steps.length)) {
                const ambRes = await compileAmbitionChecklistWithAgent(
                    {
                        name: liveState.ambition.targetName,
                        kind: liveState.ambition.kind || 'promotion',
                    },
                    {
                        currentClass: liveState.activeClassName,
                        history: liveState.history,
                        level,
                        kind: liveState.ambition.kind || 'promotion',
                        recentNarrative: String(recentNarrative || '').slice(-1200),
                    },
                    liveSettings,
                );
                if (ambRes?.ok && Array.isArray(ambRes.steps) && ambRes.steps.length) {
                    liveState.ambition.steps = ambRes.steps;
                    evaluateAmbitionStatus(liveState, { level, registry: ensureSkillRegistry(liveSettings) });
                    changed = true;
                }
            }

            if (liveSettings.classSystemTrackCompanions === true) {
                for (const comp of getCompanionList(liveState)) {
                    if (getActiveChatId() !== chatId) break;
                    if (!comp || typeof comp !== 'object' || comp.paused === true || !comp.name) continue;
                    if (!comp.ambition?.targetName || (Array.isArray(comp.ambition.steps) && comp.ambition.steps.length > 0)) {
                        continue;
                    }
                    const compAmbRes = await compileAmbitionChecklistWithAgent(
                        {
                            name: comp.ambition.targetName,
                            kind: comp.ambition.kind || 'promotion',
                        },
                        {
                            currentClass: comp.activeClassName,
                            history: comp.history,
                            level,
                            kind: comp.ambition.kind || 'promotion',
                            recentNarrative: String(recentNarrative || '').slice(-1200),
                            characterName: comp.name,
                        },
                        liveSettings,
                    );
                    if (compAmbRes?.ok && Array.isArray(compAmbRes.steps) && compAmbRes.steps.length) {
                        comp.ambition.steps = compAmbRes.steps;
                        evaluateAmbitionStatus(comp, { level, registry: ensureSkillRegistry(liveSettings) });
                        changed = true;
                    }
                }
            }

            if (uncompiledCompanions.length && getActiveChatId() === chatId) {
                const compRes = await compilePartyCompanionClasses(
                    uncompiledCompanions,
                    { recentNarrative: String(recentNarrative || '').slice(-1200) },
                    liveSettings,
                );
                if (compRes?.compiled?.length) {
                    registryChanged = true;
                    if (liveSettings.classSystemTrackCompanions === true) {
                        changed = true;
                    }
                }
            }

            if (liveSettings.classSystemRacesEnabled === true && uncompiledRaces.length && getActiveChatId() === chatId) {
                for (const raceUnit of uncompiledRaces) {
                    if (getActiveChatId() !== chatId) break;
                    if (!raceUnit?.name || findSkillRace(liveRegistry, raceUnit.name)?.compiled === true) continue;
                    const isPcRace = Boolean(liveState?.raceName && areClassNamesEquivalent(liveState.raceName, raceUnit.name));
                    const raceRes = await compileRaceCardWithAgent(
                        raceUnit.name,
                        {
                            chatId,
                            kind: raceUnit.kind || 'base',
                            recentNarrative: String(recentNarrative || '').slice(-1500),
                            owners: Array.isArray(raceUnit.owners) ? raceUnit.owners : [],
                            includePlayerCard: isPcRace,
                        },
                        liveSettings,
                        { force: false, chatId, includePlayerCard: isPcRace },
                    );
                    const raceCard = raceRes?.ok ? raceRes.raceCard : null;
                    if (raceCard) {
                        upsertSkillRace(liveSettings, raceCard, { force: false });
                        if (liveSettings.classSystemRaceEvolutionsEnabled === true) {
                            seedCompiledRaceEvolutionsOnSubject(liveState, raceCard);
                            if (liveSettings.classSystemTrackCompanions === true) {
                                for (const comp of getCompanionList(liveState)) {
                                    if (comp && typeof comp === 'object' && comp.paused !== true) {
                                        seedCompiledRaceEvolutionsOnSubject(comp, raceCard);
                                    }
                                }
                            }
                        }
                        changed = true;
                        registryChanged = true;
                    }
                }
            }

            if (liveSettings.classSystemRacesEnabled === true
                && liveSettings.classSystemTransformationsEnabled === true
                && uncompiledForms.length
                && getActiveChatId() === chatId) {
                for (const formUnit of uncompiledForms) {
                    if (getActiveChatId() !== chatId) break;
                    if (!formUnit?.name || findSkillForm(liveRegistry, formUnit.name)?.compiled === true) continue;
                    const isPcForm = Boolean(liveState?.activeFormName && areClassNamesEquivalent(liveState.activeFormName, formUnit.name));
                    const formRes = await compileTransformationFormWithAgent(
                        formUnit.name,
                        {
                            chatId,
                            recentNarrative: String(recentNarrative || '').slice(-1500),
                            owners: Array.isArray(formUnit.owners) ? formUnit.owners : [],
                            includePlayerCard: isPcForm,
                        },
                        liveSettings,
                        { force: false, chatId, includePlayerCard: isPcForm },
                    );
                    const form = formRes?.ok ? formRes.form : null;
                    if (form) {
                        upsertSkillForm(liveSettings, form, { force: false });
                        changed = true;
                        registryChanged = true;
                    }
                }
            }

            if ((changed || registryChanged) && getActiveChatId() === chatId) {
                if (changed) {
                    syncClassSystemIntoMemoAndPersist(liveSettings, chatId, liveState);
                } else {
                    void saveSettings();
                }
                if (liveSettings.skillRegistryLorebookMirror) {
                    void mirrorSkillRegistryToLorebook(liveSettings, { chatId }).catch(() => {});
                }
            }
        } catch (err) {
            if (settings.debugMode) {
                console.warn('[RPG Tracker] Background class compilation skipped:', err);
            }
        }
    })();
}

/**
 * Emit concise, non-intrusive toast notifications for automatically applied
 * Class System annotations (capped at 3 toasts per assistant message).
 * @param {object} result
 * @param {object} state
 */
function notifyClassSystemAppliedEvents(result, state) {
    try {
        const toastr = globalThis.toastr;
        if (typeof toastr?.info !== 'function') return;
        const entries = Array.isArray(result?.applied) ? result.applied : [];
        if (!entries.length) return;

        const callToast = (level, msg) => {
            const fn = typeof toastr[level] === 'function' ? toastr[level] : toastr.info;
            fn.call(toastr, msg, 'Class System');
        };

        let sent = 0;
        for (const entry of entries) {
            if (sent >= 3) break;
            const ann = entry?.annotation;
            if (!ann) continue;
            // Hidden GM-only ambition & lineage hook tags must never fire user-facing toasts.
            if (
                ann.type === 'ambition_hook'
                || ann.type === 'ambition_hook_closed'
                || ann.type === 'lineage_hook'
                || ann.type === 'lineage_hook_closed'
            ) {
                continue;
            }
            if (isNoOpClassAnnotationEntry(entry)) continue;

            const targetChar = String(entry?.targetCharacter || '').trim();
            const charPrefix = targetChar ? `${targetChar} — ` : '';

            if (entry?.result?.ok === false) {
                if (ann.type === 'class_change' && entry.result?.blocked === true) {
                    callToast('warning', `${charPrefix}${entry.result.reason || `${ann.newClass} is sealed — reclaim it first.`}`);
                    sent += 1;
                } else if (ann.type === 'race_evolution' && entry.result?.blocked === true) {
                    callToast('warning', `${charPrefix}${entry.result.reason || `${ann.newRace || ann.raceName} is sealed — reclaim it first.`}`);
                    sent += 1;
                }
                continue;
            }

            switch (ann.type) {
                case 'forced_class_change':
                    callToast('warning', `${charPrefix}Forced Class Change: ${ann.oldClass} → ${ann.newClass}`);
                    sent += 1;
                    break;
                case 'class_reclaimed':
                    callToast('success', `${charPrefix}Class Reclaimed (Unlocked): ${ann.className}`);
                    sent += 1;
                    break;
                case 'hybrid_formed':
                    callToast('success', `${charPrefix}Hybrid Class Formed: ${ann.className}`);
                    sent += 1;
                    break;
                case 'class_change':
                    callToast('success', `${charPrefix}Class Changed: ${ann.oldClass} → ${ann.newClass}`);
                    sent += 1;
                    break;
                case 'mastery_achieved':
                    callToast('success', `${charPrefix}Class Mastered (100/100): ${ann.className}`);
                    sent += 1;
                    break;
                case 'mastery_progress': {
                    if (entry.result?.newlyMastered) {
                        callToast('success', `${charPrefix}Class Mastered (100/100): ${ann.className}`);
                    } else if (entry.result?.newlyUnlockedTiers?.length) {
                        callToast('success', `${charPrefix}${ann.className}: reached ${entry.result.tier} (${entry.result.mastery}/100)`);
                    } else {
                        const appliedDelta = (Number.isFinite(entry.result?.mastery) && Number.isFinite(entry.result?.previousMastery))
                            ? (entry.result.mastery - entry.result.previousMastery)
                            : (entry.result?.delta ?? ann.amount);
                        callToast('info', `${charPrefix}${ann.className} Mastery +${appliedDelta} (${entry.result?.mastery ?? state?.mastery ?? 0}/100)`);
                    }
                    sent += 1;
                    break;
                }
                case 'option_ready':
                    callToast('success', `${charPrefix}Class Option Ready: ${ann.className}`);
                    sent += 1;
                    break;
                case 'potential_hybrid':
                case 'option_revealed':
                    callToast('info', `${charPrefix}Class Option Discovered: ${ann.className}`);
                    sent += 1;
                    break;
                case 'ambition_progress': {
                    const targetLabel = ann.className || entry.result?.ambition?.targetName || 'Ambition';
                    if (entry.result?.status === 'ready') {
                        callToast('success', `${charPrefix}Ambition Ready: ${targetLabel}`);
                    } else {
                        callToast('info', `${charPrefix}Ambition Progress: ${targetLabel}`);
                    }
                    sent += 1;
                    break;
                }
                case 'bloodline_awakened':
                    callToast('success', `${charPrefix}Bloodline Awakened: ${ann.raceName}`);
                    sent += 1;
                    break;
                case 'race_evolution':
                    callToast('success', `${charPrefix}Race Evolved: ${ann.oldRace} → ${ann.newRace}`);
                    sent += 1;
                    break;
                case 'forced_race_change':
                    callToast('warning', `${charPrefix}Forced Race Change: ${ann.oldRace} → ${ann.newRace}`);
                    sent += 1;
                    break;
                case 'race_reclaimed':
                    callToast('success', `${charPrefix}Race Reclaimed: ${ann.raceName}`);
                    sent += 1;
                    break;
                case 'evolution_ready':
                    callToast('success', `${charPrefix}Evolution Ready: ${ann.raceName}`);
                    sent += 1;
                    break;
                case 'evolution_revealed':
                    callToast('info', `${charPrefix}Evolution Discovered: ${ann.raceName}`);
                    sent += 1;
                    break;
                case 'transformation_unlocked':
                    callToast('success', `${charPrefix}Transformation Unlocked: ${ann.formName}`);
                    sent += 1;
                    break;
                case 'transformation_discovered':
                    callToast('info', `${charPrefix}Transformation Discovered: ${ann.formName}`);
                    sent += 1;
                    break;
                case 'transformation_active':
                    callToast('success', `${charPrefix}Transformation Active: ${ann.formName || entry.result?.formName || ''}`);
                    sent += 1;
                    break;
                case 'transformation_ended': {
                    if (entry.result?.cleared === false) break;
                    callToast('info', `${charPrefix}Transformation Ended: ${ann.formName || entry.result?.previousFormName || ''}`);
                    sent += 1;
                    break;
                }
                case 'lineage_ambition_progress': {
                    const targetLabel = ann.targetName || entry.result?.ambition?.targetName || 'Lineage Ambition';
                    if (entry.result?.status === 'ready') {
                        callToast('success', `${charPrefix}Lineage Ambition Ready: ${targetLabel}`);
                    } else {
                        callToast('info', `${charPrefix}Lineage Ambition Progress: ${targetLabel}`);
                    }
                    sent += 1;
                    break;
                }
                default:
                    break;
            }
        }
    } catch (_) {
        // Non-fatal UI notification failure must never block narrative processing.
    }
}

let _inGenerationEndedHook = false;

function saveChatDebouncedSafe() {
    try {
        const ctx = typeof SillyTavern !== 'undefined' ? SillyTavern.getContext?.() : null;
        if (typeof ctx?.saveChatDebounced === 'function') {
            ctx.saveChatDebounced();
        }
    } catch (_) { /* non-fatal */ }
}

function dispatchClassSystemChangedSafe() {
    try {
        if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
            document.dispatchEvent(new CustomEvent('rt_class_system_changed'));
        }
    } catch (_) { /* non-fatal */ }
}

function findLastAssistantIndex(chat) {
    if (!Array.isArray(chat)) return -1;
    for (let i = chat.length - 1; i >= 0; i -= 1) {
        if (chat[i] && !chat[i].is_user && !chat[i].is_system) {
            return i;
        }
    }
    return -1;
}

/**
 * Update the active swipe's persisted Class System snapshot after a post-turn
 * mutation (such as narrated combat mastery or level-up mastery awarded during
 * the State Tracker pass), while preserving the immutable pre-turn baseline.
 *
 * @param {object[]} chat
 * @param {object} settings
 * @param {string} chatId
 * @param {object|null} beforeSnap
 * @param {object|null} afterState
 */
export function recordClassSystemSwipeMutation(chat, settings, chatId, beforeSnap, afterState) {
    if (!settings || settings.classSystemEnabled !== true || !chatId || !afterState || !Array.isArray(chat)) {
        return false;
    }
    const lastAiIdx = findLastAssistantIndex(chat);
    if (lastAiIdx < 0) return false;
    const msg = chat[lastAiIdx];
    const swipeId = msg.swipe_id ?? 0;
    const hasPreSnap = Array.isArray(afterState.snapshots)
        && afterState.snapshots.some(s => Number(s?.messageIndex) === lastAiIdx - 1);
    if (!hasPreSnap && beforeSnap) {
        const preClone = captureClassSystemSnapshot(beforeSnap);
        if (preClone) {
            afterState.snapshots = Array.isArray(afterState.snapshots) ? afterState.snapshots : [];
            afterState.snapshots.push({
                messageIndex: lastAiIdx - 1,
                savedAt: Date.now(),
                state: preClone,
            });
            afterState.snapshots.sort((a, b) => a.messageIndex - b.messageIndex);
        }
    }
    saveClassSystemSnapshot(afterState, lastAiIdx);
    stampClassSystemSwipeSnapshot(msg, swipeId, beforeSnap, afterState);
    setClassSystemState(settings, chatId, afterState);
    saveChatDebouncedSafe();
    return true;
}

/**
 * Scan the latest assistant message for Dynamic Class System inline annotations,
 * persist pre/post per-swipe snapshots for deterministic swipe/edit rollback,
 * apply transitions/ticks, and refresh `[CLASS_SYSTEM]` in the State Memo.
 * @param {object[]} chat
 * @param {object} settings
 * @param {string} chatId
 */
export function processClassSystemForAssistantMessage(chat, settings, chatId) {
    if (!settings || settings.classSystemEnabled !== true || !chatId || !Array.isArray(chat)) {
        return { applied: 0, changed: false };
    }
    const lastAiIdx = findLastAssistantIndex(chat);
    if (lastAiIdx < 0) return { applied: 0, changed: false };

    const msg = chat[lastAiIdx];
    const swipeId = msg.swipe_id ?? 0;
    const text = String(msg.mes || '');
    const messageKey = `${lastAiIdx}:${swipeId}`;
    let state = ensureChatClassSystemState(settings, chatId);
    if (!state) return { applied: 0, changed: false };

    const racesEnabled = settings.classSystemRacesEnabled === true;
    const evolutionsEnabled = settings.classSystemRaceEvolutionsEnabled === true;
    const transformationsEnabled = settings.classSystemTransformationsEnabled === true;

    // Defensive swipe guard: if this message was previously processed on a
    // different swipe and pre-generation rollback did not run (e.g. direct call
    // or skipped interceptor), roll back to the pre-message baseline first so
    // the new swipe never inherits or stacks onto the previous swipe's mastery.
    let rolledBackBeforeApply = false;
    const prevActiveSwipe = msg.extra?.rpgClassSystemActiveSwipe;
    if (prevActiveSwipe !== undefined && prevActiveSwipe !== null && String(prevActiveSwipe) !== String(swipeId)) {
        const rb = restoreClassSystemSwipeSnapshot(msg, settings, chatId, {
            forceRollbackToBase: true,
            messageIndex: lastAiIdx,
        });
        if (rb.anyChanged && rb.restored) {
            state = rb.restored;
            if (settings.classSystemTrackCompanions === true) {
                syncPartyCompanionsIntoState(state, buildPartyUnitsForSync(settings.currentMemo, racesEnabled));
            }
            rolledBackBeforeApply = true;
        }
    }

    const registry = ensureSkillRegistry(settings);
    const { level, pcName } = extractPcClassAndLevelFromMemo(settings.currentMemo);
    const trackCompanions = settings.classSystemTrackCompanions === true;

    // Capture immutable pre-turn baseline before applying this swipe's annotations.
    const beforeSnap = captureClassSystemSnapshot(state);

    // Save pre-message snapshot once at lastAiIdx - 1 as a legacy/fallback safety net.
    const hasPreSnap = Array.isArray(state.snapshots)
        && state.snapshots.some(s => Number(s?.messageIndex) === lastAiIdx - 1);
    if (!hasPreSnap) {
        saveClassSystemSnapshot(state, lastAiIdx - 1);
    }

    const result = applyClassSystemAnnotations(state, text, registry, {
        messageKey,
        requireCapstone: settings.classSystemRequireCapstone === true,
        level,
        trackCompanions,
        pcName,
        racesEnabled,
        evolutionsEnabled,
        transformationsEnabled,
    });

    const appliedEntries = Array.isArray(result?.applied) ? result.applied : [];
    const realEntries = appliedEntries.filter(entry => !isNoOpClassAnnotationEntry(entry));
    const hasHookOrRealChange = realEntries.length > 0;
    const hasToastableChange = realEntries.some(
        entry => entry?.annotation?.type !== 'ambition_hook'
            && entry?.annotation?.type !== 'ambition_hook_closed'
            && entry?.annotation?.type !== 'lineage_hook'
            && entry?.annotation?.type !== 'lineage_hook_closed',
    );
    const updatedCompanions = collectUpdatedCompanionsFromResult(result);
    const updatedSpecies = collectUpdatedSpeciesFromResult(result, pcName);

    // Always stamp per-swipe rollback/result snapshots on msg.extra (even when
    // no real changes occurred) so swiping between a 0-change swipe and a mastery-gain
    // swipe always restores the exact per-swipe state in both directions.
    saveClassSystemSnapshot(state, lastAiIdx);
    stampClassSystemSwipeSnapshot(msg, swipeId, beforeSnap, state);
    setClassSystemState(settings, chatId, state);
    saveChatDebouncedSafe();

    if (hasHookOrRealChange) {
        const syncOpts = {};
        if (updatedCompanions.length) syncOpts.updatedCompanions = updatedCompanions;
        if (updatedSpecies.length) syncOpts.updatedSpecies = updatedSpecies;
        syncClassSystemIntoMemoAndPersist(settings, chatId, state, syncOpts);
        scheduleMissingClassCompilations(settings, chatId, state, text);
        if (hasToastableChange) {
            notifyClassSystemAppliedEvents(result, state);
        }
        dispatchClassSystemChangedSafe();
        return { applied: realEntries.length, changed: true, result };
    }

    // If we rolled back from a previous swipe's changes, or if [CLASS_SYSTEM]
    // is missing from the memo, re-sync the authoritative state immediately.
    if (rolledBackBeforeApply || (state.activeClassName && !/\[CLASS_SYSTEM\]/i.test(String(settings.currentMemo || '')))) {
        syncClassSystemIntoMemoAndPersist(settings, chatId, state);
        dispatchClassSystemChangedSafe();
    }
    scheduleMissingClassCompilations(settings, chatId, state, text);
    return { applied: 0, changed: rolledBackBeforeApply, result };
}

/**
 * Roll back or switch Dynamic Class System state on assistant message swipe,
 * regeneration, or edit — restoring exact per-swipe snapshots (including
 * narrated combat & level-up ticks) and re-syncing `[CLASS_SYSTEM]` in the memo.
 *
 * @param {object[]} chat
 * @param {object} settings
 * @param {string} chatId
 * @param {{ mode?: 'swipe'|'edit'|'pregen', messageIndex?: number|null, forceRollbackToBase?: boolean, clearTargetResult?: boolean, markPending?: boolean, memoRestored?: boolean }} [options]
 * @returns {boolean}
 */
export function handleClassSystemSwipeRollback(chat, settings, chatId, options = {}) {
    if (!settings || settings.classSystemEnabled !== true || !chatId || !Array.isArray(chat)) return false;
    const lastAiIdx = findLastAssistantIndex(chat);
    if (lastAiIdx < 0) return false;

    const mode = String(options?.mode || 'swipe').toLowerCase();
    if (options?.messageIndex !== undefined && options?.messageIndex !== null) {
        const targetIdx = Number(options.messageIndex);
        if (Number.isFinite(targetIdx) && targetIdx !== lastAiIdx) {
            // Editing an older message in chat history must not clobber the latest turn's state.
            return false;
        }
    }

    const msg = chat[lastAiIdx];
    const swipeId = msg.swipe_id ?? 0;
    const existing = getClassSystemState(settings, chatId);
    if (!existing) return false;
    const trackCompanions = settings.classSystemTrackCompanions === true;
    const racesEnabled = settings.classSystemRacesEnabled === true;
    const evolutionsEnabled = settings.classSystemRaceEvolutionsEnabled === true;
    const transformationsEnabled = settings.classSystemTransformationsEnabled === true;

    if (mode === 'pregen') {
        const rb = restoreClassSystemSwipeSnapshot(msg, settings, chatId, {
            forceRollbackToBase: options.forceRollbackToBase === true,
            clearTargetResult: options.clearTargetResult === true,
            markPending: options.markPending === true,
            messageIndex: lastAiIdx,
        });
        const liveState = rb.restored || getClassSystemState(settings, chatId) || existing;
        // Re-sync [CLASS_SYSTEM] whenever state rolled back OR applyMemoSwipeRollback
        // restored a memo snapshot (which may carry an older swipe's [CLASS_SYSTEM]).
        if (rb.anyChanged || options.memoRestored === true) {
            syncClassSystemIntoMemoAndPersist(settings, chatId, liveState);
            dispatchClassSystemChangedSafe();
            return true;
        }
        return false;
    }

    if (mode === 'edit') {
        const rb = restoreClassSystemSwipeSnapshot(msg, settings, chatId, {
            forceRollbackToBase: true,
            clearTargetResult: true,
            messageIndex: lastAiIdx,
        });
        const state = rb.restored || getClassSystemState(settings, chatId) || existing;
        if (trackCompanions) {
            syncPartyCompanionsIntoState(state, buildPartyUnitsForSync(settings.currentMemo, racesEnabled));
        }
        const beforeSnap = captureClassSystemSnapshot(state);
        const registry = ensureSkillRegistry(settings);
        const { level, pcName } = extractPcClassAndLevelFromMemo(settings.currentMemo);
        const editResult = applyClassSystemAnnotations(state, String(msg.mes || ''), registry, {
            messageKey: `${lastAiIdx}:${swipeId}`,
            force: true,
            requireCapstone: settings.classSystemRequireCapstone === true,
            level,
            trackCompanions,
            pcName,
            racesEnabled,
            evolutionsEnabled,
            transformationsEnabled,
        });
        const updatedCompanions = collectUpdatedCompanionsFromResult(editResult);
        const updatedSpecies = collectUpdatedSpeciesFromResult(editResult, pcName);
        saveClassSystemSnapshot(state, lastAiIdx);
        stampClassSystemSwipeSnapshot(msg, swipeId, beforeSnap, state);
        const syncOpts = {};
        if (updatedCompanions.length) syncOpts.updatedCompanions = updatedCompanions;
        if (updatedSpecies.length) syncOpts.updatedSpecies = updatedSpecies;
        syncClassSystemIntoMemoAndPersist(settings, chatId, state, syncOpts);
        saveChatDebouncedSafe();
        dispatchClassSystemChangedSafe();
        return true;
    }

    // Default: 'swipe' between existing generations (e.g. MESSAGE_SWIPED).
    const rb = restoreClassSystemSwipeSnapshot(msg, settings, chatId, {
        messageIndex: lastAiIdx,
    });
    if (rb.anyChanged && rb.restored) {
        const state = rb.restored;
        let updatedCompanions = [];
        let updatedSpecies = [];
        if (rb.mode === 'base' || rb.mode === 'snapshot_fallback') {
            if (trackCompanions) {
                syncPartyCompanionsIntoState(state, buildPartyUnitsForSync(settings.currentMemo, racesEnabled));
            }
            // Target swipe has no saved result yet — evaluate its annotations from baseline.
            const beforeSnap = captureClassSystemSnapshot(state);
            const registry = ensureSkillRegistry(settings);
            const { level, pcName } = extractPcClassAndLevelFromMemo(settings.currentMemo);
            const swipeResult = applyClassSystemAnnotations(state, String(msg.mes || ''), registry, {
                messageKey: `${lastAiIdx}:${swipeId}`,
                requireCapstone: settings.classSystemRequireCapstone === true,
                level,
                trackCompanions,
                pcName,
                racesEnabled,
                evolutionsEnabled,
                transformationsEnabled,
            });
            updatedCompanions = collectUpdatedCompanionsFromResult(swipeResult);
            updatedSpecies = collectUpdatedSpeciesFromResult(swipeResult, pcName);
            saveClassSystemSnapshot(state, lastAiIdx);
            stampClassSystemSwipeSnapshot(msg, swipeId, beforeSnap, state);
            saveChatDebouncedSafe();
        }
        const syncOpts = {};
        if (updatedCompanions.length) syncOpts.updatedCompanions = updatedCompanions;
        if (updatedSpecies.length) syncOpts.updatedSpecies = updatedSpecies;
        syncClassSystemIntoMemoAndPersist(settings, chatId, state, syncOpts);
        dispatchClassSystemChangedSafe();
        return true;
    }

    // Legacy fallback: message was created before per-swipe extra snapshots existed.
    if (msg.extra?.rpgClassSystemActiveSwipe === undefined && Array.isArray(existing.snapshots) && existing.snapshots.length) {
        const rolled = rollbackClassSystemToMessage(existing, lastAiIdx - 1);
        if (rolled.ok) {
            if (trackCompanions) {
                syncPartyCompanionsIntoState(existing, buildPartyUnitsForSync(settings.currentMemo, racesEnabled));
            }
            const beforeSnap = captureClassSystemSnapshot(existing);
            const registry = ensureSkillRegistry(settings);
            const { level, pcName } = extractPcClassAndLevelFromMemo(settings.currentMemo);
            const legacyResult = applyClassSystemAnnotations(existing, String(msg.mes || ''), registry, {
                messageKey: `${lastAiIdx}:${swipeId}`,
                requireCapstone: settings.classSystemRequireCapstone === true,
                level,
                trackCompanions,
                pcName,
                racesEnabled,
                evolutionsEnabled,
                transformationsEnabled,
            });
            const updatedCompanions = collectUpdatedCompanionsFromResult(legacyResult);
            const updatedSpecies = collectUpdatedSpeciesFromResult(legacyResult, pcName);
            saveClassSystemSnapshot(existing, lastAiIdx);
            stampClassSystemSwipeSnapshot(msg, swipeId, beforeSnap, existing);
            const syncOpts = {};
            if (updatedCompanions.length) syncOpts.updatedCompanions = updatedCompanions;
            if (updatedSpecies.length) syncOpts.updatedSpecies = updatedSpecies;
            syncClassSystemIntoMemoAndPersist(settings, chatId, existing, syncOpts);
            saveChatDebouncedSafe();
            dispatchClassSystemChangedSafe();
            return true;
        }
    }

    return false;
}

function maybeRunClassSystemSwipeChange(chat, settings, passChatId, eventArg) {
    if (_inGenerationEndedHook || settings?.classSystemEnabled !== true) return;
    const classChatId = passChatId || getActiveChatId();
    if (!classChatId) return;
    const swipeSource = eventArg && typeof eventArg === 'object' ? String(eventArg.source || 'swipe') : 'swipe';
    const eventMessageIndex = eventArg && typeof eventArg === 'object'
        ? eventArg.messageIndex
        : (typeof eventArg === 'number' ? eventArg : undefined);
    try {
        handleClassSystemSwipeRollback(chat, settings, classChatId, {
            mode: swipeSource === 'edit' ? 'edit' : 'swipe',
            messageIndex: eventMessageIndex,
        });
    } catch (csErr) {
        console.warn('[RPG Tracker] Class System swipe rollback failed:', csErr);
    }
}

/**
 * Handles memo, relationship, and Lorebook Agent rollback when a message is edited or swiped.
 */
export async function handleRelationshipSwipeChange(eventArg = undefined) {
    const ownsOperation = createChatCommitGuard(getActiveChatId(), getActiveChatId);
    try {
    if (_rpgIsGenerating) {
        recordSchedulerEvent('rel_tags_skipped', { reason: 'is_generating' });
        return;
    }
    
    const settings = getSettings();
    const ctx = SillyTavern.getContext();
    const chat = ctx.chat;
    if (!chat || !chat.length) {
        console.log('[RPG Tracker] Relationship swipe handler: ABORT - No chat found.');
        return;
    }

    // Pin before any await — swipe agent rollback and regex NPC resolve can outlive a chat switch.
    const passChatId = runtimeState.currentChatId;
    if (settings.classSystemEnabled === true) maybeRunClassSystemSwipeChange(chat, settings, passChatId, eventArg);

    // Find the last AI message
    let lastAiMsg = null;
    for (let i = chat.length - 1; i >= 0; i--) {
        if (!chat[i].is_user && !chat[i].is_system) {
            lastAiMsg = chat[i];
            break;
        }
    }
    if (!lastAiMsg) {
        console.log('[RPG Tracker] Relationship swipe handler: ABORT - No last AI message found.');
        return;
    }

    if (getRelationshipUpdateMode(settings) === RELATIONSHIP_UPDATE_MODES.REGEX) {
        chatCommitResult(ownsOperation, await applyNarrativeRelationshipRegex(lastAiMsg, settings, ctx, { passChatId }));
        if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) return;
        chatCommitResult(ownsOperation, await maybeRollbackAgentsForSwipe(lastAiMsg));
        return;
    }
    
    // Relationship commands have their own swipe data.  Do not involve the
    // State Tracker memo rollback here.
    const relSwipeResult = settings.npcRelationshipBars
        ? applyRelationshipSwipeRollback(lastAiMsg, settings)
        : { anyChanged: false };
    chatCommitResult(ownsOperation, await maybeRollbackAgentsForSwipe(lastAiMsg));
    if (relSwipeResult.anyChanged
        && canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
        persistRelationshipCommandChanges(ctx, settings, passChatId);
    }
    return;

    /*

    const triggerUIUpdate = () => {
        if (typeof ctx.saveChatDebounced === 'function') ctx.saveChatDebounced();
        void saveSettings();
        refreshRelationshipBarsDOM(settings);
        // Force a synchronous chat-state snapshot so relationship deltas and memo
        // changes are not lost if the user closes the page before the debounce fires.
        // Use getActiveChatId() (which defers to _rpgCurrentChatId) — never ctx.chatId
        // directly, which can be stale during MESSAGE_SWIPED/EDITED events and would
        // snapshot the wrong chat's state (the original cross-chat leakage bug).
        if (settings.chatLinkEnabled) {
            const chatId = getActiveChatId();
            if (chatId) saveChatState(chatId);
        }
    };

    const triggerStateOnlyUIUpdate = () => {
        if (typeof ctx.saveChatDebounced === 'function') ctx.saveChatDebounced();
        void saveSettings();
        if (settings.chatLinkEnabled) {
            const chatId = getActiveChatId();
            if (chatId) saveChatState(chatId);
        }
    };

    // If Relationship Bars are disabled, we only handle State Tracker swipe updates
    console.log('[RPG Tracker] Relationship swipe handler: bars enabled:', !!settings.npcRelationshipBars);
    if (!settings.npcRelationshipBars) {
        await maybeRollbackAgentsForSwipe(lastAiMsg);
        if (anyStateChanged) {
            triggerStateOnlyUIUpdate();
        }
        // Save the active swipe marker (relationship uses rpgActiveSwipe; memo uses rpgMemoActiveSwipe)
        lastAiMsg.extra = lastAiMsg.extra || {};
        lastAiMsg.extra.rpgActiveSwipe = lastAiMsg.swipe_id ?? 0;
        lastAiMsg.extra.rpgMemoActiveSwipe = lastAiMsg.swipe_id ?? 0;
        return;
    }

    console.log('[RPG Tracker] parseAndApplyNarrativeRelTags: Found AI message (index ' + chat.indexOf(lastAiMsg) + ') with text length:', lastAiMsg.mes?.length);

    // --- 2. RELATIONSHIP SWIPE ROLLBACK & RESTORE ---
    const relSwipeResult = applyRelationshipSwipeRollback(lastAiMsg, settings);
    anyChanged = relSwipeResult.anyChanged;
    if (relSwipeResult.bailEarly) {
        await maybeRollbackAgentsForSwipe(lastAiMsg);
        if (anyChanged || anyStateChanged) triggerUIUpdate();
        return;
    }

    // --- 2b. LOREBOOK AGENT "RUN EVERY" SWIPE ROLLBACK ---
    await maybeRollbackAgentsForSwipe(lastAiMsg);

    // Relationship deltas are now received from the State Tracker as structured
    // commands. Never inspect narrator prose here.
    if (anyChanged || anyStateChanged) triggerUIUpdate();
    return;

    const swipeId = lastAiMsg.swipe_id ?? 0;
    const relMax = getNpcRelationshipMax(settings);
    const text = cleanMessageContent(lastAiMsg);
    console.log('[RPG Tracker] parseAndApplyNarrativeRelTags: Cleaned text length:', text?.length);
    if (!text) {
        if (anyChanged) triggerUIUpdate();
        return;
    }

    // The narrator regex parser was removed. The State Tracker now emits
    // [RELATIONS] lines, which are parsed by relationship-commands.js.
    let match;
    const matches = [];

    while (false) {
        const rawStr = match[0];
        const field = match[1].toLowerCase();
        const name = match[2].trim();
        const delta = parseInt(match[3], 10);
        console.log(`[RPG Tracker] parseAndApplyNarrativeRelTags: regex matched raw: "${rawStr}" -> field:${field}, name:"${name}", delta:${delta}`);
        if (name && !isNaN(delta) && delta !== 0) {
            matches.push({ rawStr, field, name, delta });
        }
    }

    if (!matches.length) {
        console.log('[RPG Tracker] parseAndApplyNarrativeRelTags: No valid relationship tags found in text.');
        if (anyChanged) triggerUIUpdate();
        return;
    }

    console.log(`[RPG Tracker] Scanning text for relationships... Found ${matches.length} valid matches in swipe ${swipeId}.`);

    // --- 3. DEDUPLICATION AND APPLICATION ---
    for (const m of matches) {
        if (lastAiMsg.extra.rpgProcessedTags[swipeId].includes(m.rawStr)) {
            console.log(`[RPG Tracker] Skipping already processed tag in this swipe: ${m.rawStr}`);
            continue;
        }

        const resolvedId = await fuzzyResolveNpcName(m.name);
        if (!resolvedId) {
            console.warn(`[RPG Tracker] Narrative rel: could not resolve NPC name "${m.name}"`);
            continue;
        }

        if (!settings.npcRelationshipValues) settings.npcRelationshipValues = {};
        if (!settings.npcRelationshipValues[resolvedId]) {
            settings.npcRelationshipValues[resolvedId] = { friendship: 0, affection: 0 };
        }

        const prev = settings.npcRelationshipValues[resolvedId][m.field] ?? 0;
        const newVal = clampRelationshipValue(prev + m.delta, relMax);
        const actualAppliedDelta = newVal - prev;
        settings.npcRelationshipValues[resolvedId][m.field] = newVal;

        if (!settings.npcRelationshipLog) settings.npcRelationshipLog = {};
        if (!Array.isArray(settings.npcRelationshipLog[resolvedId])) settings.npcRelationshipLog[resolvedId] = [];
        
        const logTimestamp = Date.now();
        settings.npcRelationshipLog[resolvedId].unshift({ 
            timestamp: logTimestamp, field: m.field, delta: m.delta, newValue: newVal, source: 'narrative' 
        });
        
        if (settings.npcRelationshipLog[resolvedId].length > HISTORY_ENTRY_LIMIT) {
            settings.npcRelationshipLog[resolvedId].length = HISTORY_ENTRY_LIMIT;
        }

        const sign = m.delta > 0 ? '+' : '';
        const icon = m.field === 'friendship' ? '🤝' : '💗';
        const label = m.field === 'friendship' ? 'Friendship' : 'Affection';
        // @ts-ignore
        if (typeof toastr !== 'undefined' && settings.npcRelationshipToast !== false) toastr.info(`${icon} ${m.name}: ${sign}${m.delta} ${label}`, 'Relationship', { timeOut: 3500, positionClass: 'toast-bottom-right' });
        
        console.log(`[RPG Tracker] Narrative rel applied: ${m.name} → ${resolvedId} | ${m.field} ${sign}${m.delta} → ${newVal} (Actual applied: ${actualAppliedDelta})`);

        // Save rollback data for future swipes
        lastAiMsg.extra.rpgRollbackData[swipeId].push({
            npcId: resolvedId,
            field: m.field,
            actualAppliedDelta: actualAppliedDelta,
            expectedValue: newVal,
            logTimestamp: logTimestamp
        });

        // Mark this specific tag string as processed in the message metadata for THIS swipe
        lastAiMsg.extra.rpgProcessedTags[swipeId].push(m.rawStr);
        anyChanged = true;
    }

    if (anyChanged) {
        triggerUIUpdate();
        void saveSettings();
    }
    */

    } catch (error) {
        if (!ownsOperation()) return;
        throw error;
    }
}

/**
 * Original narrator annotation path: parse relationship deltas directly from
 * the newest AI message and apply them to the code-owned NPC relationship data.
 * @param {object} [options]
 * @param {string|null} [options.passChatId] Chat id captured when the pass started.
 */
async function applyNarrativeRelationshipRegex(lastAiMsg, settings, ctx, options = {}) {
    const ownsOperation = createChatCommitGuard(getActiveChatId(), getActiveChatId);
    try {
    const passChatId = options.passChatId ?? runtimeState.currentChatId;
    if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
        return;
    }

    const swipeResult = applyRelationshipSwipeRollback(lastAiMsg, settings);
    if (swipeResult.bailEarly) {
        if (swipeResult.anyChanged
            && canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
            persistRelationshipCommandChanges(ctx, settings, passChatId);
        }
        return;
    }

    const text = cleanMessageContent(lastAiMsg);
    if (!text) return;

    const swipeId = lastAiMsg.swipe_id ?? 0;
    const relMax = getNpcRelationshipMax(settings);
    const relRegex = /\*?\(\s*(friendship|affection)\s*:\s*(.+?)\s+([+-]?\d+)[^)]*\)\*?/gi;
    let match;
    let anyChanged = swipeResult.anyChanged;

    while ((match = relRegex.exec(text)) !== null) {
        if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
            return;
        }
        const field = match[1].toLowerCase();
        const npc = match[2].trim();
        const delta = parseInt(match[3], 10);
        const rawTag = match[0];
        if (!npc || !Number.isFinite(delta) || delta === 0) continue;
        if (lastAiMsg.extra.rpgProcessedTags[swipeId].includes(rawTag)) continue;

        const resolvedId = chatCommitResult(ownsOperation, await fuzzyResolveNpcName(npc));
        // fuzzyResolve awaits the lorebook manifest — a chat switch can project
        // another partition into the shared settings object during that gap.
        if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
            return;
        }
        if (!resolvedId) continue;
        if (!settings.npcRelationshipValues) settings.npcRelationshipValues = {};
        if (!settings.npcRelationshipValues[resolvedId]) settings.npcRelationshipValues[resolvedId] = { friendship: 0, affection: 0 };

        const previousValue = settings.npcRelationshipValues[resolvedId][field] ?? 0;
        const newValue = clampRelationshipValue(previousValue + delta, relMax);
        const actualAppliedDelta = newValue - previousValue;
        settings.npcRelationshipValues[resolvedId][field] = newValue;

        if (!settings.npcRelationshipLog) settings.npcRelationshipLog = {};
        if (!Array.isArray(settings.npcRelationshipLog[resolvedId])) settings.npcRelationshipLog[resolvedId] = [];
        const logTimestamp = Date.now();
        settings.npcRelationshipLog[resolvedId].unshift({ timestamp: logTimestamp, field, delta, newValue, source: 'narrative' });
        if (settings.npcRelationshipLog[resolvedId].length > HISTORY_ENTRY_LIMIT) settings.npcRelationshipLog[resolvedId].length = HISTORY_ENTRY_LIMIT;

        lastAiMsg.extra.rpgRollbackData[swipeId].push({ npcId: resolvedId, field, actualAppliedDelta, expectedValue: newValue, logTimestamp });
        lastAiMsg.extra.rpgProcessedTags[swipeId].push(rawTag);

        if (settings.npcRelationshipToast !== false) {
            showRelationshipFloatFeedback({ npc, field, delta });
        }
        anyChanged = true;
    }

    if (anyChanged) {
        if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
            return;
        }
        persistRelationshipCommandChanges(ctx, settings, passChatId);
    }

    } catch (error) {
        if (!ownsOperation()) return { status: 'chat_changed' };
        throw error;
    }
}

/**
 * Applies the temporary relationship commands emitted by the State Tracker.
 * Commands are not stored; only the existing relationship value rollback record is.
 * @param {Array<{type: string, npc: string, field: 'friendship'|'affection', delta: number}>} commands
 */
export async function applyStateTrackerRelationshipCommands(commands, options = {}) {
    const ownsOperation = createChatCommitGuard(getActiveChatId(), getActiveChatId);
    try {
    if (!Array.isArray(commands) || !commands.length) return { applied: false, status: 'empty' };

    const passChatId = options.passChatId ?? runtimeState.currentChatId;
    if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
        return { applied: false, status: 'chat_changed' };
    }

    const settings = getSettings();
    if (!settings.npcRelationshipBars) return { applied: false, status: 'disabled' };
    const ctx = SillyTavern.getContext();
    const lastAiMsg = [...(ctx.chat || [])].reverse().find(message => !message.is_user && !message.is_system);
    if (!lastAiMsg) return { applied: false, status: 'no_message' };

    const swipeResult = applyRelationshipSwipeRollback(lastAiMsg, settings);
    if (swipeResult.bailEarly) {
        if (swipeResult.anyChanged) {
            if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
                return { applied: false, status: 'chat_changed' };
            }
            persistRelationshipCommandChanges(ctx, settings, passChatId);
        }
        return { applied: swipeResult.anyChanged, status: swipeResult.anyChanged ? 'ok' : 'bail' };
    }

    const swipeId = lastAiMsg.swipe_id ?? 0;
    const relMax = getNpcRelationshipMax(settings);
    let anyChanged = swipeResult.anyChanged;

    for (const command of commands) {
        if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
            return { applied: false, status: 'chat_changed' };
        }
        const resolvedId = command.npc.includes('::') ? command.npc : chatCommitResult(ownsOperation, await fuzzyResolveNpcName(command.npc));
        // fuzzyResolve awaits the lorebook manifest — a chat switch can project
        // another partition into the shared settings object during that gap.
        if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
            return { applied: false, status: 'chat_changed' };
        }
        if (!resolvedId) {
            console.warn(`[RPG Tracker] State Tracker relationship command could not resolve NPC "${command.npc}".`);
            continue;
        }

        if (!settings.npcRelationshipValues) settings.npcRelationshipValues = {};
        if (!settings.npcRelationshipValues[resolvedId]) settings.npcRelationshipValues[resolvedId] = { friendship: 0, affection: 0 };

        const previousValue = settings.npcRelationshipValues[resolvedId][command.field] ?? 0;
        const newValue = clampRelationshipValue(previousValue + command.delta, relMax);
        const actualAppliedDelta = newValue - previousValue;
        settings.npcRelationshipValues[resolvedId][command.field] = newValue;

        if (!settings.npcRelationshipLog) settings.npcRelationshipLog = {};
        if (!Array.isArray(settings.npcRelationshipLog[resolvedId])) settings.npcRelationshipLog[resolvedId] = [];
        const logTimestamp = Date.now();
        settings.npcRelationshipLog[resolvedId].unshift({
            timestamp: logTimestamp,
            field: command.field,
            delta: command.delta,
            newValue,
            source: 'state_tracker',
        });
        if (settings.npcRelationshipLog[resolvedId].length > HISTORY_ENTRY_LIMIT) settings.npcRelationshipLog[resolvedId].length = HISTORY_ENTRY_LIMIT;

        lastAiMsg.extra = lastAiMsg.extra || {};
        lastAiMsg.extra.rpgRollbackData = lastAiMsg.extra.rpgRollbackData || {};
        if (!Array.isArray(lastAiMsg.extra.rpgRollbackData[swipeId])) {
            lastAiMsg.extra.rpgRollbackData[swipeId] = [];
        }
        lastAiMsg.extra.rpgRollbackData[swipeId].push({
            npcId: resolvedId,
            field: command.field,
            actualAppliedDelta,
            expectedValue: newValue,
            logTimestamp,
        });
        if (settings.npcRelationshipToast !== false) {
            showRelationshipFloatFeedback({ npc: command.npc, field: command.field, delta: command.delta });
        }
        anyChanged = true;
    }

    if (anyChanged) {
        if (!canCommitPassForChat(passChatId, runtimeState.currentChatId)) {
            return { applied: false, status: 'chat_changed' };
        }
        persistRelationshipCommandChanges(ctx, settings, passChatId);
    }
    return { applied: anyChanged, status: anyChanged ? 'ok' : 'noop' };

    } catch (error) {
        if (!ownsOperation()) return { status: 'chat_changed' };
        throw error;
}
}

function persistRelationshipCommandChanges(ctx, settings, passChatId = null) {
    if (typeof ctx.saveChatDebounced === 'function') ctx.saveChatDebounced();
    void saveSettings();
    refreshRelationshipBarsDOM(settings);
    if (settings.chatLinkEnabled) {
        // Prefer the originating pass chat when provided — never the post-switch active id.
        const chatId = passChatId || getActiveChatId();
        if (chatId) saveChatState(chatId);
    }
}


/**
 * Lightweight bar-only DOM refresh. Finds every `.rt-npc-card[data-entry-id]` in the
 * Campaign Records panel and surgically re-renders its relationship bar widths and
 * value labels without triggering a full `getLorebookManifest()` reload.
 * Falls back to the heavy `_rpgRefreshAgentManifest` if no cards exist yet.
 */
function refreshRelationshipBarsDOM(settings) {
    if (!settings.npcRelationshipBars) return;

    const relMax = getNpcRelationshipMax(settings);
    const relVals = settings.npcRelationshipValues || {};
    const logData = settings.npcRelationshipLog || {};

    const updateCompactRelColor = (value, type) => {
        const clamped = clampRelationshipValue(value, relMax);
        if (type === 'friendship') {
            return clamped > 0 ? '#4ade80' : clamped < 0 ? '#ef4444' : 'rgba(255,255,255,0.45)';
        }
        return clamped > 0 ? '#f472b6' : clamped < 0 ? '#a855f7' : 'rgba(255,255,255,0.45)';
    };

    // Compact NPC list rows (portraits-off view)
    for (const container of document.querySelectorAll('.rt-agent-entry-rel-stats[data-entry-id]')) {
        const entryId = container.dataset.entryId;
        if (!entryId) continue;
        const rel = relVals[entryId] || { friendship: 0, affection: 0 };
        for (const type of ['friendship', 'affection']) {
            const span = container.querySelector(`.rt-agent-entry-rel-${type}`);
            if (!span) continue;
            const value = clampRelationshipValue(rel[type] ?? 0, relMax);
            span.style.color = updateCompactRelColor(value, type);
            span.textContent = `${type === 'friendship' ? '🤝' : '💗'}${value > 0 ? '+' : ''}${value}`;
        }
    }

    const cards = document.querySelectorAll('.rt-npc-card[data-entry-id]');
    if (!cards.length) {
        if (!document.querySelector('.rt-agent-entry-rel-stats[data-entry-id]') && typeof globalThis._rpgRefreshAgentManifest === 'function') {
            globalThis._rpgRefreshAgentManifest();
        }
        return;
    }

    for (const card of cards) {
        const entryId = card.dataset.entryId;
        if (!entryId) continue;
        
        const rel = relVals[entryId];
        if (!rel) continue;

        const barsContainer = card.querySelector('.rt-npc-bars');
        if (!barsContainer) continue;

        const barRows = barsContainer.querySelectorAll('.rt-npc-bar-row');
        const types = ['friendship', 'affection'];

        for (let i = 0; i < barRows.length && i < types.length; i++) {
            const type = types[i];
            const value = clampRelationshipValue(rel[type] ?? 0, relMax);
            const pct = relationshipBarPct(value, relMax);
            const isPositive = value >= 0;

            // Update fill bar width + classes + inline style overrides
            const fill = barRows[i].querySelector('.rt-npc-bar-fill');
            if (fill) {
                const bgBarColor = isPositive 
                    ? (type === 'friendship' ? '#4ade80' : '#f472b6')
                    : (type === 'friendship' ? '#ef4444' : '#a855f7');

                fill.style.width = `${pct}%`;
                fill.style.left = isPositive ? '50%' : 'auto';
                fill.style.right = isPositive ? 'auto' : '50%';
                fill.style.background = bgBarColor;
                fill.className = `rt-npc-bar-fill ${type}-${isPositive ? 'pos' : 'neg'} ${isPositive ? 'positive' : 'negative'}`;
            }

            // Update value label
            const valSpan = barRows[i].querySelector('.rt-npc-bar-value');
            if (valSpan) {
                const valClass = type === 'friendship'
                    ? (value > 0 ? 'val-positive' : value < 0 ? 'val-negative' : 'val-zero')
                    : (value > 0 ? 'val-affection-positive' : value < 0 ? 'val-affection-negative' : 'val-zero');
                
                // Rebuild badge from log
                const log = (logData[entryId] || []).find(e => e.field === type);
                // (User requested hiding the visual badge, so we comment this out while keeping log logic intact)
                let badgeHtml = ''; /*
                if (log) {
                    const badgeColor = log.source === 'manual' ? 'rgba(180,180,180,0.7)' : (log.delta > 0 ? '#4ade80' : '#ef4444');
                    const sign = log.delta > 0 ? '+' : '';
                    const label = log.source === 'manual' ? '✋' : '🤖';
                    badgeHtml = `<span style="font-size:9px;font-weight:bold;color:${badgeColor};margin-left:4px;opacity:0.85;" title="${label} last change: ${sign}${log.delta}">${sign}${log.delta}</span>`;
                } */

                valSpan.className = `rt-npc-bar-value ${valClass}`;
                valSpan.innerHTML = `${value > 0 ? '+' : ''}${value}${badgeHtml}`;
            }

            // Update tier badge (compact, intensity-scaled color) if present
            const tierBadge = card.querySelector(`.rt-npc-tier-badge.${type}`);
            if (tierBadge) applyRelTierBadgeElement(tierBadge, type, value, relMax);
        }
    }
}

// ── Narrative collector ────────────────────────────────────────────────────────

/**
 * Collects AI narrative blocks from the chat array.
 * @param {any[]} chat
 * @param {number} limit  -1 = all since last user message; N = collect N blocks
 */
export function getNarrativeBlocks(chat, limit = -1, includeHidden = false) {
    if (!chat || chat.length === 0) return "";
    let narrativeBlocks = [];
    let foundCount = 0;

    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        if (limit === -1 && msg.is_user) break;
        if (limit !== -1 && foundCount >= limit) break;
        if (msg.is_system) continue;
        if (!includeHidden && /** @type {any} */ (msg).is_hidden) continue;

        if (msg.extra?.['summary'] || msg.extra?.['is_summary'] || msg.extra?.['summary_data']) continue;

        const mes = cleanMessageContent(msg);
        if (!mes) continue;
        if (mes.startsWith('[Summary') || mes.startsWith('(Summary') || mes.includes('Summary of past events:')) continue;

        if (mes) { narrativeBlocks.unshift(mes); foundCount++; }
    }
    return narrativeBlocks.join('\n\n');
}

/** Remove the temporary one-shot combat-result narrator messages from the live chat array. */
function removeTacticalResultInjections(chat) {
    if (!Array.isArray(chat)) return;
    for (let index = chat.length - 1; index >= 0; index -= 1) {
        if (chat[index]?.extra?.tcResultId) chat.splice(index, 1);
    }
}

// ── Generation-ended handler ───────────────────────────────────────────────────

/** Tracks the type of the last started generation. */
let _lastGenerationType = null;

export let _rpgIsGenerating = false;

/**
 * Latest non-user chat message that could count as an assistant turn.
 * @param {any[]} chat
 * @returns {any|null}
 */
function applyAssistantMessageText(ctx, message, text) {
    message.mes = text;
    if (typeof message.content === 'string') message.content = text;
    if (Array.isArray(message.swipes) && message.swipes.length) {
        const idx = Math.max(0, Math.min(message.swipes.length - 1, Number(message.swipe_id) || 0));
        message.swipes[idx] = text;
    }
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const index = chat.indexOf(message);
    if (index >= 0 && typeof ctx.updateMessageBlock === 'function') {
        try { ctx.updateMessageBlock(index, message); } catch (_) { /* UI refresh is best effort */ }
    }
    if (typeof ctx.saveChat === 'function') {
        try { void ctx.saveChat(); } catch (_) { /* persistence is best effort */ }
    }
}

function logMapArchitectTextOpener(status, extra = {}) {
    recordSchedulerEvent(`map_architect_text_opener_${status}`, extra);
    console.log(`[RPG Tracker] Map Architect text opener: ${status}`, extra);
}

/**
 * Scan assistant messages after the latest user turn for a [CREATE_AREA_MAP] fence.
 * Tool-call system rows can sit after the stub, so "latest assistant" is not enough.
 */
function findCreateAreaMapCandidate(chat) {
    if (!Array.isArray(chat)) return null;
    let lastUser = -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i]?.is_user) {
            lastUser = i;
            break;
        }
    }
    for (let i = chat.length - 1; i > lastUser; i--) {
        const message = chat[i];
        if (!message || message.is_user || message.extra?.rpgMapArchitectTextOpenerRan) continue;
        const cleaned = cleanMessageContent(message);
        const raw = getDungeonMessageText(message);
        const strippedClean = stripCreateAreaMapCommand(cleaned);
        const strippedRaw = stripCreateAreaMapCommand(raw);
        const stripped = strippedClean.command ? strippedClean : strippedRaw;
        if (stripped.command) return { message, stripped, index: i };
    }
    return null;
}

/**
 * Text-command CreateAreaMap fallback: strip the fence, run Map Architect, continue the narrator.
 * Returns true when the normal ST/LA/updater cadence must be skipped for this generation.
 */
async function maybeRunMapArchitectTextOpener({ chat, settings, currentType, source = 'generation_ended' }) {
    const ownsChat = createChatCommitGuard(getActiveChatId(), getActiveChatId);
    const type = String(currentType || '').toLowerCase();
    const textMode = isMapArchitectTextOpener(settings);
    const mappingOn = isLocationMappingEnabled(settings);
    if (!mappingOn) {
        if (textMode) logMapArchitectTextOpener('skip', { reason: 'persistent_maps_off', source, generationType: type });
        return false;
    }
    if (_mapArchitectTextOpenerBusy) {
        logMapArchitectTextOpener('skip', { reason: 'busy', source, generationType: type });
        return true;
    }
    if (['impersonate', 'quiet'].includes(type)) {
        logMapArchitectTextOpener('skip', { reason: 'generation_type', source, generationType: type });
        return false;
    }

    const candidate = findCreateAreaMapCandidate(chat);
    if (!candidate) {
        const latest = getLatestAssistantCandidate(chat);
        const preview = String(latest?.mes || '').slice(0, 240);
        const fenceMentioned = /CREATE_AREA_MAP/i.test(preview);
        if (textMode || fenceMentioned) {
            logMapArchitectTextOpener('skip', {
                reason: 'no_fence',
                source,
                generationType: type,
                textMode,
                fenceMentioned,
                preview,
            });
        }
        return false;
    }

    const { message, stripped, index } = candidate;
    logMapArchitectTextOpener('fence_found', {
        source,
        generationType: type,
        index,
        site: stripped.command.args?.site || '',
        speaker: message.name || '',
        isSystem: !!message.is_system,
    });

    _mapArchitectTextOpenerBusy = true;
    try {
        message.extra = message.extra || {};
        message.extra.rpgMapArchitectTextOpenerRan = true;
        applyAssistantMessageText(SillyTavern.getContext(), message, stripped.text);

        const args = stripped.command.args;
        if (!createAreaMapCommandIsComplete(args)) {
            logMapArchitectTextOpener('skip', { reason: 'incomplete_command', source, generationType: type, args });
            globalThis.toastr?.error?.(
                'Map Architect text command is missing site, entrance, kind, prompt, or brief_description. Stay outside and try again next turn.',
                'Map Architect',
                { timeOut: 10000 },
            );
            return true;
        }

        const siteLabel = args.site;
        logMapArchitectTextOpener('running', { source, generationType: type, site: siteLabel });
        chatCommitResult(ownsChat, await runMapArchitect(args));
        clearAssistantReasoning(message);
        if (args.attachTo) {
            _pendingMapArchitectResult = null;
            _mapArchitectNarrationContinue = false;
            logMapArchitectTextOpener('completed_offsite_attachment', { source, generationType: type, site: siteLabel });
            return true;
        }
        applyAssistantMessageText(
            SillyTavern.getContext(),
            message,
            seedMapArchitectContinueText(stripped.text, args.entrance),
        );
        _pendingMapArchitectResult = buildMapArchitectContinueBrief(args);
        _mapArchitectNarrationContinue = true;
        const ctx = SillyTavern.getContext();
        if (typeof ctx.generate !== 'function') {
            console.error('[RPG Tracker] Cannot continue after Map Architect text opener: generate() is unavailable.');
            _pendingMapArchitectResult = null;
            _mapArchitectNarrationContinue = false;
            return true;
        }
        setTimeout(() => {
            if (!ownsChat()) return;
            void Promise.resolve(ctx.generate('continue')).catch(error => {
                if (!ownsChat()) return;
                console.error('[RPG Tracker] Continue after Map Architect text opener failed:', error);
                _pendingMapArchitectResult = null;
                _mapArchitectNarrationContinue = false;
            });
        }, 75);
        return true;
    } catch (error) {
        if (!ownsChat()) return true;

        _pendingMapArchitectResult = null;
        _mapArchitectNarrationContinue = false;
        console.error('[RPG Tracker] Map Architect text opener failed:', error);
        return true;
    } finally {
        _mapArchitectTextOpenerBusy = false;
    }
}

/**
 * Backup path when GENERATION_ENDED never emits (ST only emits it if #mes_stop was visible).
 * MESSAGE_RECEIVED still fires after the assistant message is saved.
 */
export async function onMapArchitectAssistantMessage(messageId, type) {
    const ctx = SillyTavern.getContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const message = Number.isInteger(messageId) ? chat[messageId] : null;
    if (message?.is_user) return false;
    return maybeRunMapArchitectTextOpener({
        chat,
        settings: getSettings(),
        currentType: type || _lastGenerationType,
        source: 'message_received',
    });
}

function getLatestAssistantCandidate(chat) {
    if (!Array.isArray(chat)) return null;
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_user) continue;
        if (!String(m.mes || '').trim()) continue;
        return m;
    }
    return null;
}

/**
 * Latest real narrator/character row, ignoring tool-call payloads, system rows,
 * and synthetic narrator notices. This keeps non-stealth function tools and
 * temporary context injections from making a valid generation look like it was
 * authored by someone else.
 * @param {any[]} chat
 * @returns {any|null}
 */
function getLatestNarrativeAssistantCandidate(chat) {
    if (!Array.isArray(chat)) return null;
    for (let i = chat.length - 1; i >= 0; i--) {
        const message = chat[i];
        if (!message) continue;
        if (message.is_user) break;
        if (message.is_system) continue;
        if (message.extra?.tcResultId) continue;
        const extraType = String(message.extra?.type || '').toLowerCase();
        if (extraType === 'narrator' || extraType === 'tool' || extraType === 'tool_call' || extraType === 'function') continue;
        if (message.extra?.tool_call || message.extra?.isTool) continue;
        if (String(message.name || '').trim().toLowerCase() === 'tactical combat') continue;
        const text = String(message.mes || message.content || '').trim();
        if (!text) continue;
        if (cleanToolCallMessage(text) === null) continue;
        return message;
    }
    return null;
}

/**
 * True when the latest assistant-side message is from the active {{char}}.
 * Used to skip auto State Tracker / Lorebook Agent runs for other speakers
 * (e.g. /sendas "System Notifications" announcements that somehow end a generation).
 * Manual /lorebookagent and /statetracker are unaffected.
 * @param {any[]} chat
 * @param {any} ctx SillyTavern.getContext()
 * @returns {boolean}
 */
export function isLatestAssistantFromActiveChar(chat, ctx) {
    const charId = ctx?.characterId ?? ctx?.this_chid;
    const charData = (charId != null && Array.isArray(ctx?.characters))
        ? ctx.characters[charId]
        : null;
    const activeName = String(ctx?.name2 || charData?.name || '').trim();
    const activeAvatar = charData?.avatar ? String(charData.avatar) : '';

    // No resolvable {{char}} — do not block (fail open).
    if (!activeName && !activeAvatar) return true;

    const msg = getLatestNarrativeAssistantCandidate(chat);
    if (!msg) return false;

    const msgName = String(msg.name || '').trim();
    if (activeName && msgName) {
        // Explicit speaker name wins: a renamed /sendas announcement must not
        // ride through just because it reused {{char}}'s avatar.
        return msgName.toLowerCase() === activeName.toLowerCase();
    }

    const msgAvatar = msg.original_avatar ? String(msg.original_avatar) : '';
    if (activeAvatar && msgAvatar && msgAvatar === activeAvatar) return true;

    return false;
}

/**
 * Fires on GENERATION_STARTED. Stores the type of generation.
 * ST also emits this for prompt-build dry runs — those must not look like a live turn.
 * @param {string} type
 * @param {object} [_options]
 * @param {boolean} [dryRun]
 */
export function onGenerationStarted(type, _options, dryRun) {
    syncTacticalCombatToolRegistration();
    syncLewdCombatToolRegistration();
    syncScriptToolRegistrations();
    if (dryRun === true) {
        recordSchedulerEvent('generation_started_dry_run', { generationType: type ?? null });
        return;
    }
    _lastGenerationType = type;
    _rpgIsGenerating = true;
    globalThis._rpgGenerationBusy = true;
    recordSchedulerEvent('generation_started', { generationType: type ?? null });
}

/** Last run-every tick decision (for scheduler debug snapshot). */
let _lastTickDecision = null;

/** In-memory counter: how many generations have fired since the agent last ran. Resets on chat change. */
let _routerAutoTick = 0;
/** Independent cadence counter for the Map Updater. */
let _mapUpdaterAutoTick = 0;

/** @returns {object} Live scheduler internals for debug snapshot. */
export function getRouterSchedulerInternals() {
    return {
        routerAutoTick: _routerAutoTick,
        mapUpdaterAutoTick: _mapUpdaterAutoTick,
        stateTrackerAutoTick: _stateTrackerAutoTick,
        lastGenerationType: _lastGenerationType,
        isGenerating: _rpgIsGenerating,
        pendingKeywordCount: _pendingKeywordTriggered.length,
        lastTickDecision: _lastTickDecision,
    };
}

function setRouterAutoTick(value, reason, meta = {}) {
    const tickBefore = _routerAutoTick;
    _routerAutoTick = value;
    recordSchedulerEvent('router_tick_set', { tickBefore, tickAfter: value, reason, ...meta });
}

function incrementRouterAutoTick(reason, meta = {}) {
    const tickBefore = _routerAutoTick;
    _routerAutoTick++;
    recordSchedulerEvent('router_tick_inc', { tickBefore, tickAfter: _routerAutoTick, reason, ...meta });
    document.dispatchEvent(new CustomEvent('rt_generation_tick'));
}

function setMapUpdaterAutoTick(value, reason, meta = {}) {
    const tickBefore = _mapUpdaterAutoTick;
    _mapUpdaterAutoTick = value;
    recordSchedulerEvent('map_updater_tick_set', { tickBefore, tickAfter: value, reason, ...meta });
}

/** In-memory counter: how many generations have fired since the state tracker last ran. */
let _stateTrackerAutoTick = 0;

/**
 * Accumulates keyword-triggered entry IDs across throttled generations so the
 * agent receives the full set (not just the current turn) when it finally fires.
 * Reset whenever the agent runs or the chat changes.
 */
let _pendingKeywordTriggered = [];

/** Call this whenever the active chat changes so the interval counter and accumulator restart.
 * @param {boolean} [clearKeywordPool] - Pass true only when actually switching to a different chat.
 */
export function resetRouterTick(clearKeywordPool = false) {
    const prevTick = _routerAutoTick;
    _routerAutoTick = 0;
    _mapUpdaterAutoTick = 0;
    _stateTrackerAutoTick = 0;
    _pendingKeywordTriggered = [];
    _lastTickDecision = null;
    recordSchedulerEvent('router_tick_reset', {
        tickBefore: prevTick,
        tickAfter: 0,
        reason: 'chat_change',
        clearKeywordPool,
    });
    // Keyword-activated entries are transient (they expire when the keyword leaves the scan window).
    // Only clear on a real chat change, not on same-chat reloads (swipe, regenerate).
    if (clearKeywordPool) {
        const s = getSettings();
        if (s.keywordActivatedKeys?.length) {
            s.keywordActivatedKeys = [];
        }
        // Reset the "since last run" watermark so the next auto-pass on the new chat
        // doesn't incorrectly skip content using the old chat's position.
        s.routerLastRunChatLength = 0;
        s.mapUpdaterLastRunChatLength = 0;
    }
}

/** Returns how many auto-generations have fired since the Lorebook Agent last ran. */
export function getRouterTick() { return _routerAutoTick; }

/** Returns how many auto-generations have fired since the Map Updater last ran. */
export function getMapUpdaterTick() { return _mapUpdaterAutoTick; }

/** Reset the auto-run throttle counter (e.g. after a manual agent pass). */
export function resetRouterAutoTick(reason = 'manual') {
    const prev = _routerAutoTick;
    _routerAutoTick = 0;
    recordSchedulerEvent('router_tick_reset', { tickBefore: prev, tickAfter: 0, reason });
}

/**
 * Fires on GENERATION_ENDED. Triggers the state model pass.
 * runStateModelPass is resolved via the module import below to avoid
 * a hard circular dep — it will be a direct import once memo-processor.js exists.
 */
function stripEndedCombatAftermath(settings) {
    if (!settings?.currentMemo) return false;
    const stripped = stripEndedCombatFromMemo(settings.currentMemo);
    if (stripped === settings.currentMemo) return false;
    settings.currentMemo = stripped;
    if (!/\[COMBAT\]/i.test(stripped)) settings.combatDefeatedUi = [];
    try { saveSettings(); } catch (_) { /* runtime bridge not ready */ }
    return true;
}

export async function onGenerationEnded() {
    syncTacticalCombatToolRegistration();
    syncLewdCombatToolRegistration();
    syncScriptToolRegistrations();
    const ownsChat = createChatCommitGuard(getActiveChatId(), getActiveChatId);
    try {
        _rpgIsGenerating = false;
        globalThis._rpgGenerationBusy = false;
        // CYOA decoration is independent of tracker state. Finalize it before this
        // handler awaits scanning or a State Tracker model pass.
        try {
            globalThis._rpgFinalizeCyoaNarratorRender?.();
        } catch (error) {

            console.warn('[RPG Tracker] CYOA render finalization failed:', error);
        }
        const settings = getSettings();
        const currentType = _lastGenerationType;
        const typeLower = String(currentType || '').toLowerCase();
        const ctx = SillyTavern.getContext();
        const { chat } = ctx;
        const generationDelivered = isLatestAssistantFromActiveChar(chat, ctx);

        // Tactical Combat outcome blocks are one-shot. Consume them only after a
        // real narrator message actually carried the result. Quiet/impersonate,
        // swipes/regenerates, and stopped generations keep the pending payload so
        // a transient failure cannot silently eat the fight's aftermath.
        const aftermathChatId = getActiveChatId();
        const pendingBeforeClear = getPendingNarration(settings, aftermathChatId || null);
        const deliveredBoardAftermath = (generationDelivered
            && !['quiet', 'impersonate'].includes(typeLower)
            && pendingBeforeClear
            && pendingBeforeClear.injectedAt
            && (!pendingBeforeClear.injectedFor || !aftermathChatId || String(pendingBeforeClear.injectedFor) === String(aftermathChatId))
            && (pendingBeforeClear.kind === 'tactical' || pendingBeforeClear.kind === 'traditional'))
            ? pendingBeforeClear
            : null;
        if (generationDelivered
            && !['quiet', 'impersonate', 'swipe', 'regenerate'].includes(typeLower)) {
            clearNarrationAfterGeneration(settings, aftermathChatId, { save: true });
        }
        removeTacticalResultInjections(chat);

        // Fence handshake beats ST/LA, including while a previous tracker pass is still running
        // and even when the latest row is a tool-call system message.
        if (chatCommitResult(ownsChat, await maybeRunMapArchitectTextOpener({ chat, settings, currentType, source: 'generation_ended' }))) {
            recordSchedulerEvent('generation_ended_aborted', {
                reason: 'map_architect_text_opener',
                generationType: currentType ?? null,
            });
            setTimeout(() => { _lastGenerationType = null; }, 0);
            return;
        }

        const isStateRunning = typeof globalThis._rpgStateModelRunning === 'function' && globalThis._rpgStateModelRunning();
        const routerActive = isLorebookAgentRuntimeActive(settings);
        if ((!settings.enabled && !routerActive) || isStateRunning) {
            recordSchedulerEvent('generation_ended_aborted', {
                reason: (!settings.enabled && !routerActive) ? 'disabled' : 'state_running',
                generationType: currentType ?? null,
            });
            return;
        }

        // Check if the generation was for Impersonation or Quiet tasks.
        // In these cases, the chat history did not actually change.
        recordSchedulerEvent('generation_ended_enter', {
            generationType: currentType ?? null,
            chatLength: SillyTavern.getContext()?.chat?.length ?? 0,
            tickBefore: _routerAutoTick,
        });
        // Reset the tracker after a timeout (next tick) to handle synchronous multi-event triggers (e.g. ENDED + STOPPED)
        setTimeout(() => {
            _lastGenerationType = null;
        }, 0);

        if (currentType === 'impersonate' || currentType === 'quiet') {
            if (settings.debugMode) {
                console.log(`[RPG Tracker] Skipping State Tracker and Researcher passes for generation type: ${currentType}`);
            }
            recordSchedulerEvent('generation_ended_aborted', { reason: 'generation_type', generationType: currentType });
            return;
        }

        // Only auto-run State Tracker / Lorebook Agent when the latest assistant speaker is {{char}}.
        // Fake announcement speakers (e.g. "System Notifications") must not tick run-every or fire passes.
        if (!isLatestAssistantFromActiveChar(chat, ctx)) {
            if (settings.debugMode) {
                const last = getLatestAssistantCandidate(chat);
                console.log('[RPG Tracker] Skipping auto ST/LA — latest speaker is not {{char}}:', last?.name || '(none)');
            }
            recordSchedulerEvent('generation_ended_aborted', {
                reason: 'non_char_speaker',
                generationType: currentType ?? null,
                speaker: getLatestAssistantCandidate(chat)?.name || null,
                activeChar: ctx?.name2 || null,
            });
            return;
        }

        // Persist a newly generated initial map immediately, before the Lorebook
        // Agent pass. Swipe/regenerate outputs are provisional and are captured
        // only after the replacement becomes the selected response.
        if (isLocationMappingEnabled(settings)
            && !['swipe', 'regenerate'].includes(String(currentType || '').toLowerCase())) {
            try {
                // Pin before lorebook awaits: live prefix / settings become the arriving chat after switch.
                const passChatId = getActiveChatId();
                const capture = chatCommitResult(ownsChat, await syncDungeonMapsToLocationLorebook(chat, {
                    capture: true,
                    chatId: passChatId,
                }));
                if (capture.changed) {
                    console.info(`[RPG Tracker] Attached ${capture.capturedMaps} dungeon map(s) to root Location lorebook entries.`);
                }
                for (const error of capture.errors || []) {
                    console.error(`[RPG Tracker] Dungeon Reality capture failed: ${error}.`);
                }
                if (!canCommitPassForChat(passChatId, getActiveChatId()) || capture.ownsChat === false) {
                    recordSchedulerEvent('generation_ended_aborted', {
                        reason: 'chat_changed',
                        generationType: currentType ?? null,
                        stage: 'dungeon_map_capture',
                    });
                    return;
                }
                const state = { version: 3, sites: capture.sites || {} };
                syncDungeonLoreAgentActivation(settings, state, findLatestDungeonLocation(chat));
            } catch (error) {
                if (!ownsChat()) return;

                console.error('[RPG Tracker] Could not persist the dungeon map to the Locations lorebook:', error);
            }
        }

        const combinedNarrative = getNarrativeBlocks(chat, -1, !!settings.routerIncludeHidden);
        if (!combinedNarrative) {
            recordSchedulerEvent('generation_ended_aborted', { reason: 'no_narrative', generationType: currentType ?? null });
            return;
        }

        // Narrator-regex relationship awards are read directly from chat and do not
        // require either agent to run. Apply them before the shared pause boundary.
        if (shouldProcessRegexRelationshipUpdates(settings)) {
            _inGenerationEndedHook = true;
            try {
                chatCommitResult(ownsChat, await handleRelationshipSwipeChange());
            } finally {
                _inGenerationEndedHook = false;
            }
        }

        // Pausing still suppresses State Tracker, Lorebook Agent, keyword scanning,
        // world progression, and their tracker-based relationship command path.
        if (settings.paused) {
            recordSchedulerEvent('generation_ended_aborted', {
                reason: 'paused',
                generationType: currentType ?? null,
            });
            return;
        }

        // Real-Time Visualization: scene art every-N / location-change (independent of router throttle).
        // Defer one tick so the new assistant message is in chat before we count outputs.
        setTimeout(() => {
            if (!ownsChat()) return;
            if (typeof globalThis._rpgCheckRealtimeSceneArt === 'function') {
                void globalThis._rpgCheckRealtimeSceneArt();
            }
        }, 0);

        if (settings.debugMode) console.log("[RPG Tracker] Assistant generation ended. Running keyword scanner...");

        // Step 1: Scan assistant output for entry keywords and activate matches immediately.
        // Must run before the state model pass and on EVERY generation, regardless of throttle,
        // so entries are never one turn behind the narrator even when the agent is skipped.
        // Skipped when routerNativeKeywordActivation is enabled (native ST system handles keywords).
        if (isLorebookAgentRuntimeActive(settings) && !settings.routerNativeKeywordActivation) {
            const thisGenTriggered = chatCommitResult(ownsChat, await scanAssistantOutputForKeywords(combinedNarrative));
            if (thisGenTriggered.length > 0) {
                // Accumulate across throttled turns — deduplicate so IDs are not repeated.
                const accumulated = new Set([..._pendingKeywordTriggered, ...thisGenTriggered]);
                _pendingKeywordTriggered = [...accumulated];
                if (settings.debugMode) {
                    console.log("[RPG Tracker] Keyword scanner activated entries:", thisGenTriggered, "| Pending total:", _pendingKeywordTriggered.length);
                }

                // Trigger UI refresh
                if (typeof globalThis._rpgRenderRouterUI === 'function') {
                    globalThis._rpgRenderRouterUI();
                }
            }
        }

        const scriptLastAiMsg = getLatestNarrativeAssistantCandidate(chat);
        if (ownsChat() && !['quiet', 'impersonate'].includes(typeLower) && scriptLastAiMsg) {
            try {
                chatCommitResult(ownsChat, await runHostScriptsAfterGenerate({
                    chat,
                    lastAiMsg: scriptLastAiMsg,
                    settings,
                }));
            } catch (scriptErr) {
                if (!ownsChat()) return;
                console.warn('[RPG Tracker] Game Scripts post-generate hook failed:', scriptErr);
            }
            if (settings.classSystemEnabled === true && ownsChat()) {
                try {
                    processClassSystemForAssistantMessage(chat, settings, getActiveChatId());
                } catch (csErr) {
                    console.warn('[RPG Tracker] Dynamic Class System post-generate hook failed:', csErr);
                }
            }
        }

        if (settings.enabled) {
            // State Tracker pass — throttled by stateTrackerRunEvery.
            const stateRunEvery = settings.stateTrackerRunEvery || 1;
            _stateTrackerAutoTick++;
            if (_stateTrackerAutoTick >= stateRunEvery) {
                _stateTrackerAutoTick = 0;
                if (settings.debugMode) console.log("[RPG Tracker] Triggering State Model pass...", combinedNarrative);
                if (typeof globalThis._rpgRunStateModelPass === 'function') {
                    const aftermathOptions = deliveredBoardAftermath
                        ? buildPostAftermathTrackerContext(deliveredBoardAftermath)
                        : null;
                    if (aftermathOptions) {
                        chatCommitResult(ownsChat, await globalThis._rpgRunStateModelPass(
                            combinedNarrative,
                            false,
                            null,
                            aftermathOptions,
                        ));
                    } else {
                        chatCommitResult(ownsChat, await globalThis._rpgRunStateModelPass(combinedNarrative));
                    }
                }
            } else {
                if (settings.debugMode) console.log(`[RPG Tracker] State Tracker skipped (tick ${_stateTrackerAutoTick}/${stateRunEvery}).`);
            }

            // Step 2b: Combat main-profile auto-switch — check raw memo after State Tracker (or on existing memo if throttled).
            try {
                chatCommitResult(ownsChat, await syncCombatProfile(getSettings().currentMemo, settings));
            } catch (e) {
                if (!ownsChat()) return;

                console.warn('[RPG Tracker] Combat profile sync failed:', e);
            }

            try {
                chatCommitResult(ownsChat, await globalThis._rpgSyncDynamicRngPrompt?.(getSettings().currentMemo, settings));
            } catch (e) {
                if (!ownsChat()) return;

                console.warn('[RPG Tracker] Dynamic RNG prompt sync failed:', e);
            }

            // Re-check scene art after State Tracker may have updated location in memo.
            if (typeof globalThis._rpgCheckRealtimeSceneArt === 'function') {
                void globalThis._rpgCheckRealtimeSceneArt();
            }
        }

        // The tracker pass (or the aftermath generation when the tracker is
        // throttled/off) has finished. Remove any closed [COMBAT] block so it
        // cannot become a ghost card or leak into the next scene's prompt.
        stripEndedCombatAftermath(settings);
        syncTacticalCombatToolRegistration();
        syncTraditionalCombatToolRegistration();

        // Map Updater cadence is independent of Lorebook Agent. It can run every turn
        // while LA stays on a slower record/relationship schedule. Occupancy runs before
        // World Progression / Map Evolution so Evolution cannot move something play just destroyed.
        const countsTowardRunEvery = currentType !== 'swipe' && currentType !== 'regenerate';
        const mapEvery = Math.max(1, Number(settings.mapUpdaterRunEvery) || 1);
        if (countsTowardRunEvery) {
            const mapTickBefore = _mapUpdaterAutoTick;
            _mapUpdaterAutoTick++;
            recordSchedulerEvent('map_updater_tick_inc', {
                tickBefore: mapTickBefore,
                tickAfter: _mapUpdaterAutoTick,
                generationType: currentType ?? null,
            });
            document.dispatchEvent(new CustomEvent('rt_generation_tick'));
        }
        const mapUpdaterAvailable = countsTowardRunEvery
            && settings.mapUpdaterEnabled !== false
            && isLocationMappingEnabled(settings);
        const forceBuildingPopulation = mapUpdaterAvailable && chatCommitResult(ownsChat, await shouldForceBuildingPopulationPass());
        const shouldTryMapUpdater = mapUpdaterAvailable
            && (_mapUpdaterAutoTick >= mapEvery || forceBuildingPopulation);

        let exitResult = null;
        let holdExitBookkeeping = false;
        let currentRoot = '';
        let exitDeferredWatermark = false;
        if (mapUpdaterAvailable) {
            currentRoot = chatCommitResult(ownsChat, await getActiveMapUpdaterSiteRoot());
            const previousRoot = String(settings.mapUpdaterLastSiteRoot || '').trim();
            let pendingExitRoot = String(settings.mapUpdaterPendingExitRoot || '').trim();
            const rootsDiffer = normalizeDungeonLabel(previousRoot) !== normalizeDungeonLabel(currentRoot);
            let bookkeepingChanged = false;

            if (!pendingExitRoot && previousRoot && rootsDiffer) {
                pendingExitRoot = previousRoot;
                settings.mapUpdaterPendingExitRoot = previousRoot;
                bookkeepingChanged = true;
            }

            if (pendingExitRoot) {
                exitDeferredWatermark = shouldTryMapUpdater;
                exitResult = chatCommitResult(ownsChat, await runMapUpdaterPass({
                    siteRoot: pendingExitRoot,
                    trigger: 'site_exit',
                    deferWatermark: exitDeferredWatermark,
                }));
                holdExitBookkeeping = exitResult?.skipped === 'busy' || exitResult?.skipped === 'stopped';
                if (!holdExitBookkeeping) {
                    settings.mapUpdaterPendingExitRoot = '';
                    settings.mapUpdaterLastSiteRoot = currentRoot;
                    bookkeepingChanged = true;
                }
                recordSchedulerEvent('map_updater_exit_pass', {
                    siteRoot: pendingExitRoot,
                    currentRoot: currentRoot || null,
                    skipped: exitResult?.skipped || null,
                    ok: exitResult?.ok === true,
                    noop: exitResult?.noop === true,
                    pending: holdExitBookkeeping,
                });
            } else if (normalizeDungeonLabel(previousRoot) !== normalizeDungeonLabel(currentRoot)) {
                settings.mapUpdaterLastSiteRoot = currentRoot;
                bookkeepingChanged = true;
            }

            if (bookkeepingChanged) persistMapUpdaterState();
        }

        let mapResult = null;
        if (shouldTryMapUpdater && !holdExitBookkeeping) {
            const exitStampedSwipe = exitResult?.ok === true && exitResult?.noop !== true;
            mapResult = chatCommitResult(ownsChat, await runMapUpdaterPass({ stampSwipe: !exitStampedSwipe }));
            const skipped = mapResult?.skipped;
            if (exitDeferredWatermark && skipped) {
                persistMapUpdaterLastRunWatermark(ctx.chat?.length || 0);
                persistMapUpdaterLastRunTimestamp();
            }
            if (!skipped || !['no_active_map', 'dungeon_reality_off', 'location_mapping_off', 'disabled', 'busy'].includes(skipped)) {
                setMapUpdaterAutoTick(0, 'map_updater_fire_threshold', { generationType: currentType ?? null, runEvery: mapEvery });
            }
            recordSchedulerEvent('map_updater_pass', {
                skipped: skipped || null,
                ok: mapResult?.ok === true,
                noop: mapResult?.noop === true,
                forcedBuildingPopulation: forceBuildingPopulation,
                afterExit: !!exitResult,
            });
        }

        // World Progression then Map Evolution — TIME is already on the memo; occupancy is current.
        chatCommitResult(ownsChat, await maybeRunWorldProgression());
        chatCommitResult(ownsChat, await maybeRunMapEvolution());

        // Step 4: Run-every throttle — only fire the Lorebook Agent every N new turns.
        // Swipe/regenerate generations reuse an existing message slot and must not advance the
        // counter (otherwise swiping through alternatives walks the cycle forward normally).
        // Use a denylist rather than an allowlist: a fresh send may report its type as 'normal',
        // '', or undefined depending on the entry path, but swipes/regens are always explicit.
        // (impersonate/quiet already returned earlier and never reach here.)
        const runEvery = settings.routerRunEvery || 1;
        const tickBefore = _routerAutoTick;

        _lastTickDecision = {
            at: Date.now(),
            generationType: currentType ?? null,
            countsTowardRunEvery,
            tickBefore,
            runEvery,
        };

        recordSchedulerEvent('run_every_eval', {
            generationType: currentType ?? null,
            countsTowardRunEvery,
            tickBefore,
            runEvery,
            nextInIfInc: countsTowardRunEvery ? Math.max(0, runEvery - (tickBefore + 1)) : Math.max(0, runEvery - tickBefore),
        });

        if (countsTowardRunEvery) {
            incrementRouterAutoTick('generation_ended', { generationType: currentType ?? null });
        } else {
            recordSchedulerEvent('router_tick_skipped', {
                generationType: currentType ?? null,
                reason: 'denylist_swipe_or_regenerate',
                tick: _routerAutoTick,
            });
        }

        if (!countsTowardRunEvery || _routerAutoTick < runEvery) {
            _lastTickDecision = { ..._lastTickDecision, action: 'hold', tickAfter: _routerAutoTick };
            recordSchedulerEvent('lore_agent_hold', {
                reason: !countsTowardRunEvery ? 'generation_type_excluded' : 'below_threshold',
                tick: _routerAutoTick,
                runEvery,
            });
            return;
        }

        setRouterAutoTick(0, 'lore_agent_fire_threshold', { generationType: currentType ?? null, runEvery });
        _lastTickDecision = { ..._lastTickDecision, action: 'fire', tickAfter: 0 };

        // Step 5: Lorebook Agent pass — passes the full accumulated set of keyword-triggered IDs
        // from all throttled turns since the last agent run (not just the current generation).
        if (settings.routerWatermarkBaselinePending) {
            settings.routerWatermarkBaselinePending = false;
            persistRouterLastRunWatermark(chat.length);
            recordSchedulerEvent('lore_agent_watermark_baseline', { chatLength: chat.length });
            if (settings.debugMode) {
                console.log('[RPG Tracker] Lorebook Agent watermark baselined at chat.length', chat.length);
            }
            return;
        }
        recordSchedulerEvent('lore_agent_fire', {
            generationType: currentType ?? null,
            chatLength: chat.length,
            pendingKeywords: _pendingKeywordTriggered.length,
        });
        const triggeredForAgent = [..._pendingKeywordTriggered];
        _pendingKeywordTriggered = []; // reset accumulator now that the agent is about to process them
        chatCommitResult(ownsChat, await runRouterPass(combinedNarrative, null, null, false, triggeredForAgent));

        // Step 6: Re-check World Progression after the Lorebook Agent — an overlapping agent
        // run from a prior generation may have blocked the pre-agent check.
        chatCommitResult(ownsChat, await maybeRunWorldProgression());

    } catch (error) {
        if (ownsChat()) throw error;
    }
}

// ── World Progression deterministic trigger ─────────────────────────────────────────

/**
 * Checks whether the World Progression system should fire based on the in-world clock
 * stored in settings.currentMemo. Fires at most once per interval, never twice for the
 * same period. Called after every State Tracker pass.
 */
async function maybeRunWorldProgression() {
    const settings = getSettings();
    if (!settings.worldProgressionEnabled || !isLorebookAgentRuntimeActive(settings)) return;
    if (!settings.currentMemo) return;

    // Extract time string from the [TIME] block
    const timeMatch = settings.currentMemo.match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i);
    const timeStr = timeMatch ? extractCurrentTimeStr(timeMatch[1]) : '';
    const currentMinutes = parseInWorldMinutes(timeStr);
    if (currentMinutes < 0) return; // can't parse time → skip

    hydrateWorldProgressionFromChatState();
    const lastFiredLabel = settings.worldProgressionLastFiredPeriodLabel || '';
    const lastFired = lastFiredLabel ? parseInWorldMinutes(lastFiredLabel) : null;
    const intervalMinutes = (settings.worldProgressionIntervalHours || 24) * 60;

    if (lastFired === null) {
        // Never fired — record current time as start of the first interval, don't fire yet.
        settings.worldProgressionLastFiredPeriodLabel = formatInWorldTime(currentMinutes);
        persistWorldProgressionTimer();
        if (typeof globalThis._rpgRenderRouterUI === 'function') globalThis._rpgRenderRouterUI();
        return;
    }

    const elapsed = currentMinutes - lastFired;
    if (elapsed < intervalMinutes) return;

    // Guard: don't start a World Progression pass while the Lorebook Agent is already running
    if (isRouterRunning()) return;

    await runWorldProgressionPass(timeStr, currentMinutes);
}
