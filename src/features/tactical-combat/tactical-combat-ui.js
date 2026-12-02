/**
 * tactical-combat-ui.js — DOM controller for the tactical board.
 *
 * The board is a single delegated overlay so re-rendering 400 cells does not
 * leak listeners. All game mutations go through the pure engine; this file owns
 * selection, targeting, async agent turns, persistence, and the narration handoff.
 */

import { getActiveChatId, getSettings } from '../../../state-manager.js';
import { isTacticalCombatMode } from '../combat/combat-mode.js';
import {
    addLog,
    applyAction,
    applyOpeningAction,
    applySpecialEffects,
    applySurprise,
    baseSlotUnitId,
    beginDeployment,
    buildOutcomeSummary,
    completeAgentTurn,
    computeReachableCells,
    createStateRng,
    deployUnit,
    describeUnitOptions,
    endTurn,
    finishDeployment,
    getAbilityRangeCells,
    getAreaTargets,
    getDeploymentCells,
    getPendingAgentUnitIds,
    getUnitMovementBudget,
    isUnitAiControlled,
    prepareSpecialAction,
    removeUnitDuringDeployment,
    restoreCombatScopedState,
    retreatEncounter,
    serializeAgentGameState,
    setObserverAutoControlAllies,
    setUnitObserving,
    surrenderEncounter,
    surrenderUnit,
    switchSidesEncounter,
    toggleUnitBossDuringDeployment,
} from './tactical-combat-engine.js';
import { describeArea, normalizeArea } from './tactical-combat-constants.js';
import { describeResource, hasUses } from './tactical-combat-resources.js';
import { getActionCatalog } from './tactical-combat-actions.js';
import { buildTacticalCombatMarkup } from './tactical-combat-markup.js';
import { buildActionPreview } from './combat-action-preview.js';
import {
    buildEncounterFromContext,
    collectEncounterContext,
    inferTerrainTheme,
    loadActiveNpcLorebookEntries,
    mergeAgentEncounterPassives,
} from './tactical-combat-context.js';
import {
    applyPassiveRecipesToState,
    generateEncounterWithAgent,
    hasPendingAgentPassives,
    hasPendingPassiveRecipes,
    hasPendingSkillIntents,
    resolveAgentEncounterPassives,
    resolvePassiveSkillWithAgent,
    resolvePendingPassives,
    resolvePendingSkillIntents,
    resolveSpecialSource,
    runAgentTurn,
} from './tactical-combat-agent.js';
import {
    clearPendingNarration,
    getEncounterForChat,
    hasPendingNarration,
    removeEncounterForChat,
    setEncounterForChat,
} from './tactical-combat-store.js';
import { flushSkillRegistry } from '../skill-registry/skill-registry-store.js';
import { backfillSkillRegistry } from '../skill-registry/skill-registry-discovery.js';
import {
    continueToNarration,
    queueCombatOutcome,
    requeueCombatOutcomeIfMissing,
} from './tactical-combat-outcome.js';
import {
    buildCombatTrackerReport,
    clearStaleCombatMemo,
    seedCombatMemo,
    syncCombatResultToMemo,
} from './tactical-combat-memo.js';

const OVERLAY_ID = 'rt-tactical-combat-overlay';
const HOST_ID = 'rt-tc-host';
const AUTO_NARRATE_DELAY_MS = 1100;

const ui = {
    installed: false,
    overlay: null,
    overlayOpen: false,
    view: {
        selectedUnitId: '',
        mode: 'move',
        selectedSkillId: '',
        selectedItemId: '',
        busy: false,
        busyLabel: '',
        abortable: false,
        error: '',
        dismissResult: false,
        surrenderPromptOpen: false,
    },
    abortController: null,
    passiveController: null,
    starting: false,
    centerNextRender: false,
    agentRunToken: 0,
    architectTimer: null,
    architectStateId: '',
    architectToken: 0,
    autoNarrateTimer: null,
    hoverKey: '',
    hoverFrame: null,
    pendingAnchor: null,
};

function toast(kind, message) {
    const fn = globalThis?.toastr?.[kind];
    if (typeof fn === 'function') {
        fn(String(message || ''), 'Tactical Combat');
        return;
    }
    const log = kind === 'error' ? console.warn : console.log;
    log('[RPG Tracker][Tactical Combat]', message);
}

function getState() {
    return getEncounterForChat(getActiveChatId(), getSettings());
}

function persist(state) {
    const chatId = getActiveChatId();
    if (!chatId || !state) return;
    flushSkillRegistry(getSettings(), chatId);
    setEncounterForChat(chatId, state, getSettings());
    notifySettings();
}

function notifySettings() {
    try { document.dispatchEvent(new CustomEvent('rt_tactical_combat_changed')); } catch (_) { /* no-op */ }
}

function activeUnitId(state) {
    if (!state || state.turnStyle !== 'initiative') return '';
    return baseSlotUnitId(state.initiativeOrder?.[state.turnIndex] || '');
}

function playerUnitById(state, unitId) {
    return state?.units?.find(unit => unit.id === unitId && unit.side === 'player' && !unit.defeated && !unit.fled) || null;
}

/**
 * Return the interactable unit on a cell. Defeated combatants are scenery and
 * must never capture clicks, block movement, or become attack targets.
 * @param {object} state
 * @param {number} x
 * @param {number} y
 * @returns {object|null}
 */
export function liveUnitAtCell(state, x, y) {
    return state?.units?.find(unit => unit.x === x && unit.y === y && !unit.defeated && !unit.fled) || null;
}

function pickSelectedUnit(state, preferredUnitId = ui.view.selectedUnitId) {
    const current = state.units.find(unit => unit.id === preferredUnitId);
    const initiativeActive = state.turnStyle === 'initiative' && state.phase === 'player'
        ? state.units.find(unit => unit.id === activeUnitId(state))
        : null;
    if (initiativeActive && initiativeActive.side === 'player' && !initiativeActive.observing && !initiativeActive.surrendered) return initiativeActive;
    if (current && !current.fled && !current.defeated) return current;
    return state.units.find(unit => unit.side === 'player' && !unit.defeated && !unit.fled && !unit.observing && !unit.surrendered)
        || state.units.find(unit => unit.side === 'player' && !unit.defeated && !unit.fled)
        || state.units.find(unit => !unit.defeated && !unit.fled)
        || null;
}

function skillResourceUsed(unit, skill) {
    return skill?.bonusAction ? !!unit?.bonusUsed : !!unit?.actionUsed;
}

function isSupportSource(source) {
    if (!source) return false;
    if (source.kind === 'heal' || source.kind === 'buff') return true;
    if (source.kind === 'special' && normalizeArea(source.area)) {
        const mode = String(source.target || '').toLowerCase();
        return mode === 'ally' || mode === 'self';
    }
    return false;
}

function itemTargetCells(state, unit, item) {
    const cells = new Set();
    if (!unit || !item) return cells;
    const special = item.kind === 'special';
    for (const target of state.units) {
        if (target.defeated || target.fled) continue;
        const targetRule = item.target || 'ally';
        const targetIsFriendly = ['player', 'ally'].includes(target.side) && ['player', 'ally'].includes(unit.side);
        const targetIsHostile = (unit.side === 'enemy' && ['player', 'ally'].includes(target.side))
            || (['player', 'ally'].includes(unit.side) && target.side === 'enemy');
        if (!special && targetRule === 'ally' && !targetIsFriendly) continue;
        if (!special && targetRule === 'enemy' && !targetIsHostile) continue;
        const distance = target.id === unit.id ? 0 : Math.max(Math.abs(target.x - unit.x), Math.abs(target.y - unit.y));
        if (distance <= (Number(item.range) || 0)) cells.add(`${target.x},${target.y}`);
    }
    return cells;
}

function actionPreviewMode(source) {
    return source?.amount != null && source?.heal == null && source?.damage == null ? 'item' : 'skill';
}

function areaPredictionFragment(state, caster, source, targets) {
    if (getSettings()?.combatShowActionPreviews === false) return '';
    const list = Array.isArray(targets) ? targets : [];
    if (!list.length) return '';
    if (source?.kind === 'special') return ' · resolved by the agent';
    const mode = actionPreviewMode(source);
    const previews = list
        .map(target => buildActionPreview(state, caster, source, { mode, target }))
        .filter(Boolean);
    if (!previews.length) return '';
    const numbers = values => values.filter(value => Number.isFinite(value));
    const hints = [];
    const damages = numbers(previews.map(preview => preview.prediction?.averageDamage));
    if (damages.length) {
        const avg = damages.reduce((sum, value) => sum + value, 0) / damages.length;
        hints.push(`~${Math.round(avg * 10) / 10} dmg/target`);
    }
    const heals = numbers(previews.map(preview => preview.prediction?.averageHeal));
    if (heals.length) {
        const avg = heals.reduce((sum, value) => sum + value, 0) / heals.length;
        hints.push(`~${Math.round(avg * 10) / 10} heal`);
    }
    const hits = numbers(previews.map(preview => preview.prediction?.hitChance));
    if (hits.length > 1 && Math.min(...hits) !== Math.max(...hits)) {
        hints.push(`${Math.min(...hits)}–${Math.max(...hits)}% hit`);
    }
    return hints.length ? ` · ${hints.join(' · ')}` : '';
}

function buildAreaPreviewView(state, caster, source, result) {
    if (!result || (!result.ok && !Array.isArray(result.cells))) return null;
    const targetMode = String(source?.target || '').toLowerCase();
    const support = source?.kind === 'heal'
        || source?.kind === 'buff'
        || (source?.kind === 'special' && (targetMode === 'ally' || targetMode === 'self'));
    const cells = new Set((result.cells || []).map(cell => `${cell.x},${cell.y}`));
    const targetCells = new Set((result.targets || []).map(unit => `${unit.x},${unit.y}`));
    const unitCell = id => {
        const unit = state.units.find(candidate => candidate.id === id);
        return unit ? `${unit.x},${unit.y}` : '';
    };
    const friendlySides = new Set(['player', 'ally']);
    const isFriendly = unit => unit && caster && (unit.side === caster.side
        || (friendlySides.has(unit.side) && friendlySides.has(caster.side)));
    const blockedCells = new Set((result.blocked || []).map(entry => unitCell(entry.id)).filter(Boolean));
    const warningCells = new Set(support
        ? []
        : (result.targets || []).filter(unit => isFriendly(unit)).map(unit => `${unit.x},${unit.y}`));
    const count = (result.targets || []).length;
    const label = describeArea(result.area);
    const countLabel = support
        ? (count ? `${count} all${count === 1 ? 'y' : 'ies'} in area` : 'no allies in area')
        : (count ? `${count} target${count === 1 ? '' : 's'}` : 'no legal targets');
    const warning = warningCells.size
        ? ` · ${warningCells.size} allied target${warningCells.size === 1 ? '' : 's'} hit`
        : '';
    const actionHint = count ? ' · click to cast' : '';
    return {
        kind: support ? 'support' : 'hostile',
        cells,
        targetCells,
        blockedCells,
        warningCells,
        anchor: result.anchor || null,
        hint: `${label} · ${countLabel}${warning}${areaPredictionFragment(state, caster, source, result.targets)}${actionHint}`,
    };
}

/**
 * Build the pure markup view for the current encounter.
 * @param {object} state
 * @param {object} [viewOverrides] Optional view fields (used by tests and previews).
 * @returns {object}
 */
export function buildTacticalView(state, viewOverrides = null) {
    const settings = getSettings();
    const view = {
        ...ui.view,
        ...(viewOverrides || {}),
        actionCatalog: state.actionCatalog || [],
        showCoords: !!settings.tacticalCombatShowCoordinates,
        compact: typeof window !== 'undefined' && window.innerWidth <= 640,
        activeUnitId: activeUnitId(state),
    };
    let selected = pickSelectedUnit(state, view.selectedUnitId);
    if (state.turnStyle === 'initiative' && state.phase === 'player') {
        const active = state.units.find(unit => unit.id === activeUnitId(state));
        if (active?.side === 'player') selected = active;
    }
    if (!selected) {
        view.selectedUnitId = '';
        view.reachableCells = new Set();
        view.targetCells = new Set();
        return view;
    }
    view.selectedUnitId = selected.id;
    view.mode = viewOverrides?.mode || ui.view.mode || 'move';
    view.deploymentActive = !!state.deployment?.active;

    if (view.deploymentActive) {
        view.mode = 'deploy';
        view.reachableCells = new Set(getDeploymentCells(state).map(cell => `${cell.x},${cell.y}`));
        view.targetCells = new Set();
        return view;
    }

    if (view.selectedSkillId && !(selected.skills || []).some(skill => skill.id === view.selectedSkillId)) {
        view.selectedSkillId = '';
    }
    if (view.selectedItemId && !(selected.items || []).some(item => item.id === view.selectedItemId)) {
        view.selectedItemId = '';
    }

    const canAct = state.status === 'active'
        && state.phase === 'player'
        && selected.side === 'player'
        && !selected.defeated
        && !selected.fled
        && !selected.observing
        && !selected.surrendered
        && !isUnitAiControlled(state, selected)
        && !selected.doneForRound
        && !ui.view.busy
        && (state.turnStyle !== 'initiative' || activeUnitId(state) === selected.id);

    const previewEnabled = settings.tacticalCombatShowTargetingPreviews !== false;
    const reachable = new Set();
    const targets = new Set();
    const range = new Set();
    const anchors = new Set();
    let area = null;
    let areaSource = null;
    if (canAct) {
        if (view.mode === 'move') {
            const budget = getUnitMovementBudget(selected) - (Number(selected.movementUsed) || 0);
            if (budget > 0) {
                for (const key of computeReachableCells(state, selected).keys()) reachable.add(key);
            }
        } else if (view.mode === 'stabilize') {
            if (!selected.actionUsed) {
                const options = describeUnitOptions(state, selected);
                for (const id of options.stabilizeTargets || []) {
                    const target = state.units.find(unit => unit.id === id);
                    if (target) targets.add(`${target.x},${target.y}`);
                }
            }
        } else if (view.mode === 'attack') {
            if (!selected.actionUsed) {
                const options = describeUnitOptions(state, selected);
                for (const id of options.attackTargets) {
                    const target = state.units.find(unit => unit.id === id);
                    if (target) targets.add(`${target.x},${target.y}`);
                }
                for (const cell of getAbilityRangeCells(state, selected, {
                    kind: 'attack',
                    name: 'Attack',
                    range: selected.attackRange,
                })) {
                    range.add(`${cell.x},${cell.y}`);
                }
            }
        } else if (view.mode === 'skill') {
            const skill = (selected.skills || []).find(entry => entry.id === view.selectedSkillId);
            if (skill && hasUses(skill, selected) && !skillResourceUsed(selected, skill)) {
                areaSource = skill;
                area = normalizeArea(skill.area);
                const options = describeUnitOptions(state, selected);
                let targetIds = [];
                if (area?.origin === 'self') {
                    targetIds = [];
                } else if (area) {
                    targetIds = options.skillTargets?.[skill.id] || [];
                } else if (skill.kind === 'special') {
                    targetIds = state.units
                        .filter(target => !target.defeated && !target.fled)
                        .filter(target => (target.id === selected.id ? 0 : Math.max(Math.abs(target.x - selected.x), Math.abs(target.y - selected.y))) <= (Number(skill.range) || 6))
                        .map(target => target.id);
                } else {
                    targetIds = options.skillTargets?.[skill.id] || [];
                }
                for (const id of targetIds) {
                    const target = state.units.find(unit => unit.id === id);
                    if (target) targets.add(`${target.x},${target.y}`);
                }
                for (const cell of getAbilityRangeCells(state, selected, skill)) {
                    range.add(`${cell.x},${cell.y}`);
                }
            }
        } else if (view.mode === 'item') {
            const item = (selected.items || []).find(entry => entry.id === view.selectedItemId);
            if (item && hasUses(item, selected) && !selected.actionUsed) {
                areaSource = item;
                area = normalizeArea(item.area);
                if (area?.origin !== 'self') {
                    for (const key of itemTargetCells(state, selected, item)) targets.add(key);
                }
                for (const cell of getAbilityRangeCells(state, selected, item)) {
                    range.add(`${cell.x},${cell.y}`);
                }
            }
        }
    }
    view.reachableCells = reachable;
    view.targetCells = targets;
    view.supportTargets = new Set(isSupportSource(areaSource) || view.mode === 'stabilize' ? targets : []);
    view.area = area;
    view.rangeCells = range;
    view.anchorCells = area ? new Set(range) : new Set(targets);
    view.aoePreview = null;
    if (previewEnabled && area && areaSource && area.origin === 'self') {
        const result = getAreaTargets(state, selected, areaSource, { x: selected.x, y: selected.y }, { allowEmpty: true });
        view.aoePreview = buildAreaPreviewView(state, selected, areaSource, result);
    }
    if (view.mode === 'attack') {
        view.targetHint = `Attack · range ${Number(selected.attackRange) || 1} · choose a target.`;
    } else if (view.mode === 'skill' && areaSource) {
        view.targetHint = area?.origin === 'self'
            ? `${describeArea(area)} · click any highlighted cell to confirm.`
            : area
                ? `${describeArea(area)} · choose a center cell in range.`
                : `Range ${Number(areaSource.range) || 0} · choose a target.`;
    } else if (view.mode === 'item' && areaSource) {
        view.targetHint = area?.origin === 'self'
            ? `${describeArea(area)} · click any highlighted cell to confirm.`
            : area
                ? `${describeArea(area)} · choose a center cell in range.`
                : 'Choose a target for the item.';
    } else {
        view.targetHint = '';
    }
    view.actionPreview = null;
    if (settings.combatShowActionPreviews !== false) {
        const previewSource = view.mode === 'skill'
            ? (selected.skills || []).find(skill => skill.id === view.selectedSkillId) || null
            : view.mode === 'item'
                ? (selected.items || []).find(item => item.id === view.selectedItemId) || null
                : null;
        if (view.mode === 'attack' || previewSource) {
            view.actionPreview = buildActionPreview(state, selected, previewSource, {
                mode: view.mode === 'attack' ? 'attack' : view.mode === 'item' ? 'item' : 'skill',
            });
        }
    }
    return view;
}

function clearAoePreview(hostArg = null) {
    const host = hostArg || ui.overlay?.querySelector?.(`#${HOST_ID}`);
    if (host) {
        host.querySelectorAll('.is-area-preview, .is-area-anchor, .is-area-hit, .is-area-heal, .is-area-warning, .is-area-blocked, .is-area-invalid')
            .forEach(node => node.classList.remove(
                'is-area-preview', 'is-area-anchor', 'is-area-hit', 'is-area-heal', 'is-area-warning', 'is-area-blocked', 'is-area-invalid',
            ));
        const hint = host.querySelector('#rt-tc-target-hint');
        if (hint) hint.textContent = hint.dataset.defaultHint || '';
    }
    ui.hoverKey = '';
}

function addAoePreviewClasses(host, preview, anchorKey) {
    if (!host || !preview) return;
    host.querySelectorAll('.is-area-preview, .is-area-anchor, .is-area-hit, .is-area-heal, .is-area-warning, .is-area-blocked, .is-area-invalid')
        .forEach(node => node.classList.remove(
            'is-area-preview', 'is-area-anchor', 'is-area-hit', 'is-area-heal', 'is-area-warning', 'is-area-blocked', 'is-area-invalid',
        ));
    const apply = (keys, className) => {
        for (const key of keys || []) {
            const cell = host.querySelector(`[data-tc-cell="${key}"]`);
            if (cell) cell.classList.add(className);
        }
    };
    apply(preview.cells, 'is-area-preview');
    apply(preview.targetCells, preview.kind === 'support' ? 'is-area-heal' : 'is-area-hit');
    apply(preview.blockedCells, 'is-area-blocked');
    apply(preview.warningCells, 'is-area-warning');
    if (anchorKey) {
        const anchor = host.querySelector(`[data-tc-cell="${anchorKey}"]`);
        if (anchor) anchor.classList.add('is-area-anchor');
    }
    const hint = host.querySelector('#rt-tc-target-hint');
    if (hint) hint.textContent = preview.hint || hint.dataset.defaultHint || '';
}

function previewTargetAtCell(host, state, view, selected, source, x, y) {
    if (getSettings()?.combatShowActionPreviews === false) return false;
    const key = `${x},${y}`;
    if (!view.targetCells?.has(key)) return false;
    const target = liveUnitAtCell(state, x, y);
    if (!target || target.id === selected.id) return false;
    const preview = buildActionPreview(state, selected, source, {
        mode: view.mode === 'attack' ? 'attack' : view.mode === 'item' ? 'item' : 'skill',
        target,
    });
    const hint = host.querySelector('#rt-tc-target-hint');
    if (hint) {
        const base = hint.dataset.defaultHint || '';
        hint.textContent = base ? `${base} · ${preview.summary}` : preview.summary;
    }
    ui.hoverKey = key;
    return true;
}

function previewAoeAtCell(x, y) {
    if (ui.view.mode !== 'skill' && ui.view.mode !== 'item' && ui.view.mode !== 'attack') return;
    const state = getState();
    const settings = getSettings();
    if (!state || state.status !== 'active' || ui.view.busy) return;
    const view = buildTacticalView(state);
    if (view.mode !== 'skill' && view.mode !== 'item' && view.mode !== 'attack') return;
    const selected = state.units.find(unit => unit.id === view.selectedUnitId);
    if (!selected) return;
    if (state.phase !== 'player' || selected.side !== 'player' || selected.doneForRound) return;
    if (state.turnStyle === 'initiative' && activeUnitId(state) !== selected.id) return;
    if (view.mode === 'attack' && selected.actionUsed) return;
    const source = view.mode === 'skill'
        ? (selected.skills || []).find(skill => skill.id === view.selectedSkillId)
        : view.mode === 'item'
            ? (selected.items || []).find(item => item.id === view.selectedItemId)
            : null;
    if (view.mode !== 'attack' && !source) return;
    if (view.mode !== 'attack' && !hasUses(source, selected)) return;
    const area = source ? normalizeArea(source.area) : null;
    if (area?.origin === 'self') return;

    const host = ui.overlay?.querySelector?.(`#${HOST_ID}`);
    const key = `${x},${y}`;
    if (!host) return;
    if (!area) {
        if (!previewTargetAtCell(host, state, view, selected, source, x, y)) {
            const hint = host.querySelector('#rt-tc-target-hint');
            if (hint) hint.textContent = hint.dataset.defaultHint || '';
            ui.hoverKey = '';
        }
        return;
    }
    if (settings.tacticalCombatShowTargetingPreviews === false) return;
    if (view.mode === 'skill' && skillResourceUsed(selected, source)) return;
    if (view.mode === 'item' && selected.actionUsed) return;

    const result = getAreaTargets(state, selected, source, { x, y }, { allowEmpty: true });
    if (!result.ok) {
        clearAoePreview(host);
        const cell = host.querySelector(`[data-tc-cell="${key}"]`);
        if (cell) cell.classList.add('is-area-invalid');
        const hint = host.querySelector('#rt-tc-target-hint');
        if (hint) hint.textContent = result.error || 'That area is not valid.';
        ui.hoverKey = key;
        return;
    }
    const preview = buildAreaPreviewView(state, selected, source, result);
    if (!preview) return;
    ui.hoverKey = key;
    addAoePreviewClasses(host, preview, key);
}

function scheduleAoePreview(x, y) {
    const key = `${x},${y}`;
    if (ui.hoverKey === key) return;
    ui.pendingAnchor = { x, y };
    if (ui.hoverFrame) return;
    ui.hoverFrame = requestAnimationFrame(() => {
        ui.hoverFrame = null;
        const anchor = ui.pendingAnchor;
        ui.pendingAnchor = null;
        if (!anchor) return;
        previewAoeAtCell(anchor.x, anchor.y);
    });
}

function ensureOverlay() {
    if (ui.overlay && document.body.contains(ui.overlay)) return ui.overlay;
    const overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.className = 'rt-tc-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Tactical Combat');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML = `<div class="rt-tc-host" id="${HOST_ID}"></div>`;
    overlay.addEventListener('click', onOverlayClick);
    overlay.addEventListener('pointermove', onOverlayPointerMove);
    overlay.addEventListener('pointerleave', onOverlayPointerLeave);
    overlay.addEventListener('focusin', onOverlayFocusIn);
    overlay.addEventListener('focusout', onOverlayFocusOut);
    document.body.appendChild(overlay);
    ui.overlay = overlay;
    return overlay;
}

function centerGridOnSelected(wrap, host) {
    if (!wrap || !host) return;
    const cell = host.querySelector('.rt-tc-cell.is-selected')
        || host.querySelector('.rt-tc-cell.is-active')
        || host.querySelector('.rt-tc-token[data-tc-select-unit]')?.closest?.('.rt-tc-cell');
    if (!cell) return;
    const wrapRect = wrap.getBoundingClientRect();
    const cellRect = cell.getBoundingClientRect();
    if (!wrapRect.width || !wrapRect.height) return;
    wrap.scrollLeft = Math.max(0, wrap.scrollLeft + cellRect.left - wrapRect.left - wrapRect.width / 2 + cellRect.width / 2);
    wrap.scrollTop = Math.max(0, wrap.scrollTop + cellRect.top - wrapRect.top - wrapRect.height / 2 + cellRect.height / 2);
}

function render() {
    if (!ui.overlay || !ui.overlayOpen) return;
    const host = ui.overlay.querySelector(`#${HOST_ID}`);
    if (!host) return;
    if (ui.hoverFrame) {
        cancelAnimationFrame(ui.hoverFrame);
        ui.hoverFrame = null;
        ui.pendingAnchor = null;
    }
    ui.hoverKey = '';
    const previousWrap = host.querySelector('.rt-tc-grid-wrap');
    const previousScroll = previousWrap
        ? { left: previousWrap.scrollLeft, top: previousWrap.scrollTop }
        : null;
    const state = getState();
    const view = state
        ? buildTacticalView(state)
        : {
            ...ui.view,
            selectedUnitId: '',
            mode: 'move',
            reachableCells: new Set(),
            targetCells: new Set(),
            showCoords: !!getSettings().tacticalCombatShowCoordinates,
            compact: typeof window !== 'undefined' && window.innerWidth <= 640,
        };
    host.innerHTML = buildTacticalCombatMarkup(state, view);
    const wrap = host.querySelector('.rt-tc-grid-wrap');
    if (wrap) {
        if (ui.centerNextRender || !previousScroll) {
            centerGridOnSelected(wrap, host);
            ui.centerNextRender = false;
        } else {
            wrap.scrollLeft = previousScroll.left;
            wrap.scrollTop = previousScroll.top;
        }
    }
    const log = host.querySelector('.rt-tc-log-list');
    if (log) log.scrollTop = log.scrollHeight;
}

function openBoard() {
    const overlay = ensureOverlay();
    ui.overlayOpen = true;
    ui.centerNextRender = true;
    ui.view.error = '';
    ui.view.dismissResult = false;
    ui.view.mode = 'move';
    ui.view.selectedSkillId = '';
    ui.view.selectedItemId = '';
    overlay.classList.add('is-open');
    overlay.setAttribute('aria-hidden', 'false');
    document.body.classList.add('rt-tc-modal-open');
    try {
        const settings = getSettings();
        const chatId = getActiveChatId();
        if (chatId) backfillSkillRegistry(settings, { chatId, ctx: SillyTavern.getContext() });
    } catch (error) {
        try {
            if (getSettings()?.debugMode) console.warn('[RPG Tracker] Tactical skill discovery failed:', error);
        } catch (_) { /* non-fatal */ }
    }
    try {
        document.dispatchEvent(new CustomEvent('rt_combat_board_opening', { detail: { board: 'tactical' } }));
    } catch (_) { /* no-op */ }
    render();
    setTimeout(() => overlay.querySelector('[data-tc-action="close"]')?.focus?.(), 40);
}

function closeBoard() {
    cancelAutoNarrate();
    if (ui.hoverFrame) {
        cancelAnimationFrame(ui.hoverFrame);
        ui.hoverFrame = null;
    }
    ui.hoverKey = '';
    ui.pendingAnchor = null;
    if (!ui.overlay) return;
    ui.overlayOpen = false;
    ui.overlay.classList.remove('is-open');
    ui.overlay.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('rt-tc-modal-open');
}

function openSettingsTab() {
    try {
        document.dispatchEvent(new CustomEvent('rt_open_settings_overlay', { detail: { tab: 'combat' } }));
    } catch (_) { /* no-op */ }
}

function cancelAutoNarrate() {
    if (ui.autoNarrateTimer) {
        clearTimeout(ui.autoNarrateTimer);
        ui.autoNarrateTimer = null;
    }
}

function cancelArchitectPreparation() {
    if (ui.architectTimer) {
        clearTimeout(ui.architectTimer);
        ui.architectTimer = null;
    }
    ui.architectStateId = '';
    ui.architectToken += 1;
}

function setBusy(busy, label = '', abortable = false) {
    ui.view.busy = !!busy;
    ui.view.busyLabel = label;
    ui.view.abortable = abortable;
    notifySettings();
}

function resetViewSelection() {
    ui.view.selectedUnitId = '';
    ui.view.mode = 'move';
    ui.view.selectedSkillId = '';
    ui.view.selectedItemId = '';
    ui.view.dismissResult = false;
    ui.view.surrenderPromptOpen = false;
    ui.view.error = '';
    ui.hoverKey = '';
    ui.pendingAnchor = null;
    if (ui.hoverFrame) {
        cancelAnimationFrame(ui.hoverFrame);
        ui.hoverFrame = null;
    }
}

function selectUnit(unitId) {
    const state = getState();
    if (!state || ui.view.busy) return;
    const unit = state.units.find(candidate => candidate.id === unitId);
    if (!unit || unit.fled || unit.defeated) return;
    const view = buildTacticalView(state);
    const key = `${unit.x},${unit.y}`;
    if ((view.anchorCells instanceof Set && view.anchorCells.has(key))
        || (view.targetCells instanceof Set && view.targetCells.has(key))) {
        handleCellClick(unit.x, unit.y);
        return;
    }
    if (state.turnStyle === 'initiative' && state.phase === 'player'
        && unit.side === 'player' && unit.id !== activeUnitId(state)) {
        const active = state.units.find(candidate => candidate.id === activeUnitId(state));
        toast('warning', active ? `It is ${active.name}'s turn.` : 'Another unit is acting.');
        return;
    }
    ui.view.selectedUnitId = unit.id;
    ui.view.mode = 'move';
    ui.view.selectedSkillId = '';
    ui.view.selectedItemId = '';
    render();
}

function applyPlayerAction(action, { autoEndUnit = false } = {}) {
    const state = getState();
    const settings = getSettings();
    if (!state || state.status !== 'active') return false;
    if (ui.view.busy) return false;
    const result = applyAction(state, action, {
        actorSide: 'player',
        source: 'player',
        rng: createStateRng(state),
    });
    if (!result.ok) {
        toast('error', result.error || 'That action is not legal.');
        render();
        return false;
    }
    if (action?.type === 'skill') {
        state.classSkillUses = (Number(state.classSkillUses) || 0) + 1;
    }
    persist(state);
    if (result.ended) {
        finalizeIfEnded(state, settings);
        render();
        return true;
    }
    if (autoEndUnit) {
        handleEndTurn();
        return true;
    }
    render();
    return true;
}

function handleMove(x, y) {
    const view = buildTacticalView(getState());
    if (!view.selectedUnitId) return;
    return applyPlayerAction({ type: 'move', unitId: view.selectedUnitId, to: { x, y } });
}

function handleDeploy(x, y) {
    const state = getState();
    if (!state?.deployment?.active || ui.view.busy) return false;
    const view = buildTacticalView(state);
    if (!view.selectedUnitId) return false;
    const result = deployUnit(state, view.selectedUnitId, x, y);
    if (!result.ok) {
        toast('warning', result.error || 'That deployment cell is unavailable.');
        return false;
    }
    persist(state);
    render();
    return true;
}

function handleStartBattle() {
    const state = getState();
    const settings = getSettings();
    if (!state?.deployment?.active || ui.view.busy) return;
    if (!finishDeployment(state)) return;
    ui.view.mode = 'move';
    persist(state);
    render();
    if (state.status !== 'active') {
        finishEncounter(state, settings);
        return;
    }
    if (state.phase === 'enemy' && getPendingAgentUnitIds(state).length) {
        if (state.observerAutoControlAllies) {
            void runEnemyTurnForState(state, settings);
        } else {
            toast('info', 'Deployment complete. The enemy acts first.');
        }
    }
}

function handleAttack(targetId) {
    const view = buildTacticalView(getState());
    if (!view.selectedUnitId) return;
    const ok = applyPlayerAction({ type: 'attack', unitId: view.selectedUnitId, targetId });
    if (ok && getState()?.status === 'active') {
        ui.view.mode = 'move';
        render();
    }
    return ok;
}

function handleStabilize(targetId) {
    const view = buildTacticalView(getState());
    if (!view.selectedUnitId || !targetId) return false;
    const ok = applyPlayerAction({ type: 'stabilize', unitId: view.selectedUnitId, targetId });
    if (ok && getState()?.status === 'active') {
        ui.view.mode = 'move';
        render();
    }
    return ok;
}

function handleSkill(targetId, targetCell = null) {
    const state = getState();
    const view = buildTacticalView(state);
    if (!view.selectedUnitId || !view.selectedSkillId) {
        toast('info', 'Choose a skill first.');
        return false;
    }
    const unit = playerUnitById(state, view.selectedUnitId);
    const skill = (unit?.skills || []).find(entry => entry.id === view.selectedSkillId);
    if (skill?.kind === 'special') {
        void resolveSpecialPlayerAction('skill', skill, targetId || view.selectedUnitId, targetCell);
        return true;
    }
    const ok = applyPlayerAction({
        type: 'skill',
        unitId: view.selectedUnitId,
        skillId: view.selectedSkillId,
        targetId: targetId || view.selectedUnitId,
        ...(targetCell ? { targetCell } : {}),
    });
    if (ok) {
        ui.view.selectedSkillId = '';
        ui.view.mode = 'move';
        render();
    }
    return ok;
}

function handleItem(targetId, targetCell = null) {
    const state = getState();
    const view = buildTacticalView(state);
    if (!view.selectedUnitId || !view.selectedItemId) {
        toast('info', 'Choose an item first.');
        return false;
    }
    const unit = playerUnitById(state, view.selectedUnitId);
    const item = (unit?.items || []).find(entry => entry.id === view.selectedItemId);
    if (item?.kind === 'special') {
        void resolveSpecialPlayerAction('item', item, targetId || view.selectedUnitId, targetCell);
        return true;
    }
    const ok = applyPlayerAction({
        type: 'item',
        unitId: view.selectedUnitId,
        itemId: view.selectedItemId,
        targetId: targetId || view.selectedUnitId,
        ...(targetCell ? { targetCell } : {}),
    });
    if (ok) {
        ui.view.selectedItemId = '';
        ui.view.mode = 'move';
        render();
    }
    return ok;
}

/**
 * Resolve a freeform ability/item through one compact agent call, then let the
 * pure engine apply the returned primitives. Ordinary abilities never take this
 * path, so token usage stays limited to genuinely unusual effects.
 */
async function resolveSpecialPlayerAction(sourceKind, source, targetId, targetCell = null) {
    if (ui.view.busy) return;
    const state = getState();
    const settings = getSettings();
    if (!state) return;
    const view = buildTacticalView(state);
    const caster = playerUnitById(state, view.selectedUnitId);
    if (!caster) return;
    if (sourceKind === 'skill' && skillResourceUsed(caster, source)) {
        toast('warning', source.bonusAction ? 'The bonus action is already spent.' : 'The action is already spent.');
        return;
    }
    if (sourceKind === 'item' && caster.actionUsed) {
        toast('warning', 'The main action is already spent.');
        return;
    }
    if (!hasUses(source, caster)) {
        toast('warning', `${source.name} has no uses left.`);
        return;
    }
    const area = normalizeArea(source.area);
    const target = state.units.find(unit => unit.id === targetId)
        || (area?.origin === 'self' ? caster : null)
        || (area ? null : caster);
    const prepared = prepareSpecialAction(state, {
        type: sourceKind,
        unitId: caster.id,
        ...(sourceKind === 'skill' ? { skillId: source.id } : { itemId: source.id }),
        ...(target ? { targetId: target.id } : { targetId: caster.id }),
        ...(targetCell ? { targetCell } : {}),
    }, { actorSide: 'player' });
    if (!prepared.ok) {
        toast('error', prepared.error || `${source.name} cannot be used that way.`);
        render();
        return;
    }
    const chatId = getActiveChatId();
    const controller = new AbortController();
    ui.abortController = controller;
    setBusy(true, `Resolving ${source.name}…`, true);
    render();
    try {
        const resolved = await resolveSpecialSource(state, prepared, {
            kind: sourceKind,
            name: source.name,
            description: source.description || source.amount || '',
            resource: source.resource,
            willpowerOutcome: source.willpowerOutcome,
            area: source.area,
            target: source.target,
            damage: source.damage,
            heal: source.heal,
            willpowerDamage: source.willpowerDamage,
            maxUses: source.maxUses,
            effectTemplate: source.effectTemplate,
            registryId: source.registryId,
            save: source.save,
            range: source.range,
        }, settings, {
            signal: controller.signal,
            mode: 'tactical',
        });
        if (controller.signal.aborted) return;
        if (getActiveChatId() !== chatId || getState() !== state) return;
        if (!resolved.ok) {
            toast('error', resolved.error || `Could not resolve ${source.name}.`);
            return;
        }
        const applied = applySpecialEffects(state, resolved.effects, {
            casterId: prepared.unit.id,
            skillId: sourceKind === 'skill' ? source.id : undefined,
            itemId: sourceKind === 'item' ? source.id : undefined,
            label: source.name,
            narrative: resolved.log || '',
            rng: createStateRng(state),
            maxEffects: Math.max(32, resolved.effects.length),
        });
        if (!applied.ok) {
            toast('error', applied.error || `${source.name} had no legal effect.`);
            return;
        }
        ui.view.selectedSkillId = '';
        ui.view.selectedItemId = '';
        ui.view.mode = 'move';
        persist(state);
        render();
        if (applied.ended) finalizeIfEnded(state, settings);
    } catch (error) {
        if (getActiveChatId() === chatId) {
            console.warn('[RPG Tracker] Special ability resolution failed:', error);
            toast('error', `Could not resolve ${source.name}: ${error?.message || error}`);
        }
    } finally {
        if (ui.abortController === controller) ui.abortController = null;
        setBusy(false);
        render();
    }
}

function handleCellClick(x, y) {
    const state = getState();
    if (!state || state.status !== 'active' || ui.view.busy) return;
    const key = `${x},${y}`;
    const unit = liveUnitAtCell(state, x, y);
    const view = buildTacticalView(state);

    if (state.deployment?.active) {
        if (unit) selectUnit(unit.id);
        else if (view.reachableCells.has(key)) handleDeploy(x, y);
        return;
    }

    if (view.mode === 'stabilize') {
        if (unit && view.targetCells.has(key)) {
            handleStabilize(unit.id);
            return;
        }
        toast('info', 'Select an adjacent downed ally to stabilize.');
        return;
    }
    if (view.mode === 'attack' && unit && view.targetCells.has(key)) {
        handleAttack(unit.id);
        return;
    }
    if (view.mode === 'skill') {
        if (view.anchorCells?.has(key)) {
            handleSkill(unit?.id || '', { x, y });
            return;
        }
        if (unit) {
            selectUnit(unit.id);
            return;
        }
        toast('info', view.rangeCells?.has(key) ? 'No legal target there.' : 'That cell is out of range.');
        return;
    }
    if (view.mode === 'item') {
        if (view.anchorCells?.has(key)) {
            handleItem(unit?.id || '', { x, y });
            return;
        }
        if (unit) {
            selectUnit(unit.id);
            return;
        }
        toast('info', view.rangeCells?.has(key) ? 'No legal target there.' : 'That cell is out of range.');
        return;
    }
    if (view.mode === 'attack' && unit) {
        selectUnit(unit.id);
        return;
    }
    if (view.mode === 'attack' && view.rangeCells?.has(key)) {
        toast('info', 'No target there.');
        return;
    }
    if (view.mode === 'move' && !unit && view.reachableCells.has(key)) {
        handleMove(x, y);
        return;
    }
    if (unit) {
        selectUnit(unit.id);
        return;
    }
    if (view.mode === 'move') toast('info', 'That cell is out of movement range.');
}

function handleMode(mode) {
    const state = getState();
    if (!state || state.status !== 'active' || ui.view.busy) return;
    ui.view.mode = mode;
    if (mode !== 'skill') ui.view.selectedSkillId = '';
    if (mode !== 'item') ui.view.selectedItemId = '';
    render();
}

function handleSelectSkill(skillId) {
    const state = getState();
    const view = buildTacticalView(state);
    const unit = playerUnitById(state, view.selectedUnitId);
    if (!unit) return;
    const skill = (unit.skills || []).find(entry => entry.id === skillId);
    if (!skill || !hasUses(skill, unit)) {
        toast('warning', 'That skill has no uses left.');
        return;
    }
    if (skillResourceUsed(unit, skill)) {
        toast('warning', skill.bonusAction ? 'The bonus action is already spent.' : 'The action is already spent.');
        return;
    }
    ui.view.selectedSkillId = skill.id;
    ui.view.selectedItemId = '';
    ui.view.mode = 'skill';
    render();
}

async function handleResolvePassive(element) {
    const unitId = element?.dataset?.tcUnitId || '';
    const skillId = element?.dataset?.tcSkillId || '';
    const state = getState();
    if (!state || state.status !== 'active' || !unitId || !skillId) return;
    if (!state.chatId || state.chatId !== getActiveChatId()) {
        toast('warning', 'That encounter belongs to a different chat.');
        return;
    }
    if (ui.view.busy || ui.starting) return;
    if (narratorPipelineBusy()) {
        toast('info', 'Wait for the narrator to finish before compiling a passive.');
        return;
    }
    const unit = state.units.find(candidate => candidate.id === unitId);
    const skill = (unit?.skills || []).find(candidate => candidate.id === skillId);
    if (!unit || !skill) return;
    const controller = new AbortController();
    ui.passiveController?.abort?.();
    ui.passiveController = controller;
    setBusy(true, 'Compiling passive ability…', true);
    render();
    try {
        const result = await resolvePassiveSkillWithAgent(state, unitId, skillId, getSettings(), {
            signal: controller.signal,
            mode: 'tactical',
            chatId: state.chatId,
        });
        if (controller.signal.aborted || getActiveChatId() !== state.chatId) return;
        const current = getState();
        if (!current || current.id !== state.id) return;
        if (!result.ok) {
            const message = `${skill.name} could not be compiled: ${result.error || 'unknown error'}`;
            console.warn('[RPG Tracker] Passive re-resolution failed:', message);
            addLog(current, 'passive', message, unit.id);
            persist(current);
            render();
            toast('error', message);
            return;
        }
        if (!result.changed) return;
        // The board may have been reloaded while the resolver was running. Copy
        // the recipe onto the live object instead of relying on the stale copy.
        const liveSkill = (current.units.find(candidate => candidate.id === unitId)?.skills || [])
            .find(candidate => candidate.id === skillId);
        if (liveSkill && liveSkill !== skill) {
            liveSkill.trigger = skill.trigger;
            liveSkill.effectTemplate = skill.effectTemplate;
            liveSkill.registryId = skill.registryId;
            liveSkill.registryStatus = 'resolved';
        }
        persist(current);
        render();
        toast('success', result.flavour
            ? `${skill.name} is a flavour passive with no mechanical effect.`
            : `${skill.name} passive recipe compiled.`);
    } catch (error) {
        console.warn('[RPG Tracker] Passive re-resolution crashed:', error);
        toast('error', `Passive compilation failed: ${error?.message || error}`);
    } finally {
        if (ui.passiveController === controller) {
            ui.passiveController = null;
            // Only clear the busy flag if another flow has not taken it over.
            if (ui.view.busyLabel === 'Compiling passive ability…') setBusy(false);
            render();
        }
    }
}

function handleSelectItem(itemId) {
    const state = getState();
    const view = buildTacticalView(state);
    const unit = playerUnitById(state, view.selectedUnitId);
    if (!unit) return;
    const item = (unit.items || []).find(entry => entry.id === itemId);
    if (!item || !hasUses(item, unit)) {
        toast('warning', 'That item has no uses left.');
        return;
    }
    if (unit.actionUsed) {
        toast('warning', 'The main action is already spent.');
        return;
    }
    ui.view.selectedItemId = item.id;
    ui.view.selectedSkillId = '';
    ui.view.mode = 'item';
    render();
}

function finishEncounter(state, settings, options = {}) {
    return finalizeIfEnded(state, settings, options);
}

function scheduleAutoNarration(state, settings, options = {}) {
    const chatId = getActiveChatId();
    if (!chatId || !state || state.finalization?.autoNarrateStarted) return;
    state.finalization.autoNarrateStarted = true;
    setEncounterForChat(chatId, state, settings);
    notifySettings();
    cancelAutoNarrate();
    const attempt = () => {
        ui.autoNarrateTimer = null;
        if (getActiveChatId() !== chatId) return;
        const latest = getEncounterForChat(chatId, getSettings());
        if (!latest || latest.id !== state.id || latest.finalization?.finalizing) return;
        if (narratorGenerationBusy()) {
            const attempts = Number(latest.finalization?.autoNarrateAttempts) || 0;
            if (attempts >= 20) return;
            latest.finalization = { ...(latest.finalization || {}), autoNarrateAttempts: attempts + 1 };
            setEncounterForChat(chatId, latest, getSettings());
            ui.autoNarrateTimer = setTimeout(attempt, AUTO_NARRATE_DELAY_MS);
            return;
        }
        closeBoard();
        void continueToNarration(getSettings()).then(ok => {
            if (!ok) toast('info', 'The result is queued. Send your next message to continue the story.');
        });
    };
    ui.autoNarrateTimer = setTimeout(attempt, AUTO_NARRATE_DELAY_MS);
}

function releaseInterruptedFinalization(chatId, stateId, settings = getSettings()) {
    if (!chatId || !stateId) return;
    const latest = getEncounterForChat(chatId, settings);
    if (!latest || latest.id !== stateId || latest.status === 'active') return;
    latest.finalization = {
        ...(latest.finalization || {}),
        finalizing: false,
        waitingForNarration: false,
        stage: 'interrupted',
    };
    setEncounterForChat(chatId, latest, settings);
}

async function runCombatFinalization(state, settings, options = {}) {
    const chatId = getActiveChatId();
    if (!chatId || !state || state.status === 'active') return true;
    if (state.finalization?.narrationQueued) {
        requeueCombatOutcomeIfMissing(state, settings);
        return true;
    }
    if (narratorGenerationBusy()) {
        if (!state.finalization?.waitingForNarration) {
            state.finalization = {
                ...(state.finalization || {}),
                finalizing: true,
                waitingForNarration: true,
                stage: 'waiting-for-narration',
                finalizingStartedAt: state.finalization?.finalizingStartedAt || Date.now(),
            };
            setEncounterForChat(chatId, state, settings);
            notifySettings();
            setTimeout(() => {
                if (getActiveChatId() !== chatId) {
                    releaseInterruptedFinalization(chatId, state.id);
                    return;
                }
                const latest = getEncounterForChat(chatId, getSettings());
                if (!latest || latest.id !== state.id) return;
                latest.finalization = { ...(latest.finalization || {}), finalizing: false, waitingForNarration: false };
                void runCombatFinalization(latest, getSettings(), options);
            }, 1200);
        }
        render();
        return true;
    }
    if (state.finalization?.finalizing) return true;

    state.finalization = {
        ...(state.finalization || {}),
        finalizing: true,
        stage: 'syncing',
        finalizingStartedAt: Date.now(),
    };
    if (!state.outcome) state.outcome = buildOutcomeSummary(state);
    restoreCombatScopedState(state);
    syncCombatResultToMemo(state, settings);
    setEncounterForChat(chatId, state, settings);
    notifySettings();
    render();

    try {
        const stateTrackerBusy = typeof globalThis._rpgStateModelRunning === 'function'
            && globalThis._rpgStateModelRunning();
        const canSync = settings.enabled
            && !stateTrackerBusy
            && settings.tacticalCombatSyncTrackerBeforeNarration !== false
            && typeof globalThis._rpgRunStateModelPass === 'function';
        if (canSync) {
            setBusy(true, 'Updating the State Tracker with the final combat state…');
            render();
            await globalThis._rpgRunStateModelPass('', false, null, {
                extraContext: buildCombatTrackerReport(state, {
                    recoverWillpower: settings.tacticalCombatWillpowerRecoverAfterCombat !== false,
                }),
                extraInstruction: 'The tactical board is authoritative. Apply this final state to the memo, close [COMBAT], and do not re-adjudicate the encounter.',
                timeoutMs: 30000,
            });
        }
    } catch (error) {
        console.warn('[RPG Tracker] Tactical Combat tracker finalization failed:', error);
    } finally {
        setBusy(false);
    }

    if (getActiveChatId() !== chatId) {
        releaseInterruptedFinalization(chatId, state.id);
        return true;
    }
    const latest = getEncounterForChat(chatId, getSettings());
    if (!latest || latest.id !== state.id) return true;

    // Re-apply the deterministic end state. A tracker pass may have emitted a
    // partial [COMBAT] block, but it must never leave dead enemies active.
    syncCombatResultToMemo(latest, settings);
    queueCombatOutcome(latest, settings, { persist: false, refresh: true });
    const shouldDispatchFinished = !latest.finalization?.classMasteryDispatched
        && latest.status !== 'active'
        && latest.status !== 'cancelled';
    latest.finalization = {
        ...(latest.finalization || {}),
        finalizing: false,
        stage: 'queued',
        finalizedAt: Date.now(),
        classMasteryDispatched: latest.finalization?.classMasteryDispatched || shouldDispatchFinished,
    };
    setEncounterForChat(chatId, latest, settings);
    if (shouldDispatchFinished && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        try {
            window.dispatchEvent(new CustomEvent('rt_combat_encounter_finished', {
                detail: {
                    mode: 'tactical',
                    chatId,
                    state: latest,
                    outcome: latest.status,
                    enemies: (latest.units || []).filter(u => u.side === 'enemy'),
                    classSkillUses: Number(latest.classSkillUses || 0),
                    title: latest.title || '',
                },
            }));
        } catch (_) { /* no-op */ }
    }
    notifySettings();
    render();

    if (settings.tacticalCombatAutoNarrate && options.autoNarrate !== false) {
        scheduleAutoNarration(latest, settings, options);
    }
    return true;
}

function finalizeIfEnded(state, settings = getSettings(), options = {}) {
    if (!state || state.status === 'active') return false;
    const chatId = getActiveChatId();
    if (!chatId) return true;
    const finalizingStartedAt = Number(state.finalization?.finalizingStartedAt) || 0;
    const staleFinalization = !!state.finalization?.finalizing
        && finalizingStartedAt > 0
        && Date.now() - finalizingStartedAt > 90000;
    if (staleFinalization) {
        state.finalization = { ...(state.finalization || {}), finalizing: false, waitingForNarration: false };
    }
    if (state.finalization?.narrationQueued) {
        requeueCombatOutcomeIfMissing(state, settings);
    } else if (!state.finalization?.finalizing || staleFinalization) {
        void runCombatFinalization(state, settings, options);
    }
    render();
    return true;
}

async function runEnemyTurnForState(state, settings = getSettings()) {
    if (!state || state.status !== 'active' || ui.view.busy) return;
    const chatId = getActiveChatId();
    if (!chatId) return;
    let pending = getPendingAgentUnitIds(state);
    if (!pending.length) {
        const completion = completeAgentTurn(state, createStateRng(state));
        persist(state);
        render();
        if (state.status !== 'active') finishEncounter(state, settings);
        else if (completion.agentUnitIds?.length) await runEnemyTurnForState(state, settings);
        return;
    }

    const controller = new AbortController();
    ui.abortController = controller;
    const token = ++ui.agentRunToken;
    setBusy(true, `Enemy phase — resolving ${pending.length} unit${pending.length === 1 ? '' : 's'}…`, true);
    render();
    const catalog = getActionCatalog(settings).catalog;

    try {
        for (let pass = 0; pass < 6 && state.status === 'active'; pass += 1) {
            const currentPending = getPendingAgentUnitIds(state);
            if (!currentPending.length) break;
            const result = await runAgentTurn(state, currentPending, settings, {
                signal: controller.signal,
                rng: createStateRng(state),
                catalog,
            });
            if (ui.abortController !== controller || ui.agentRunToken !== token) return;
            if (controller.signal.aborted) {
                setBusy(false);
                render();
                return;
            }
            if (getActiveChatId() !== chatId) return;
            persist(state);
            if (result.source === 'local' || result.source === 'mixed') {
                toast('warning', result.error || 'The combat agent was unavailable; local tactics took over.');
            }
            render();
            if (state.status !== 'active') {
                finishEncounter(state, settings);
                return;
            }
            const completion = completeAgentTurn(state, createStateRng(state));
            persist(state);
            render();
            if (state.status !== 'active') {
                finishEncounter(state, settings);
                return;
            }
            pending = completion.agentUnitIds || [];
            if (!pending.length) break;
        }
    } catch (error) {
        if (getActiveChatId() === chatId) {
            console.warn('[RPG Tracker] Tactical Combat agent turn failed:', error);
            toast('error', `Enemy turn failed: ${error?.message || error}`);
        }
    } finally {
        if (ui.abortController === controller) {
            ui.abortController = null;
            setBusy(false);
            render();
        }
    }
}

function handleEndTurn() {
    const state = getState();
    const settings = getSettings();
    if (!state || state.status !== 'active' || ui.view.busy) return;
    const pending = getPendingAgentUnitIds(state);
    if (state.phase === 'enemy') {
        if (pending.length) {
            void runEnemyTurnForState(state, settings);
            return;
        }
        completeAgentTurn(state, createStateRng(state));
        persist(state);
        if (state.status !== 'active') finishEncounter(state, settings);
        else render();
        return;
    }
    const result = endTurn(state, createStateRng(state));
    persist(state);
    render();
    if (state.status !== 'active') {
        finishEncounter(state, settings);
        return;
    }
    if (result.agentUnitIds?.length) {
        void runEnemyTurnForState(state, settings);
    }
}

function handleRetreat() {
    const state = getState();
    const settings = getSettings();
    if (!state || state.status !== 'active' || ui.view.busy) return;
    if (typeof globalThis.confirm === 'function'
        && !globalThis.confirm('Retreat from this encounter? Surviving player units withdraw.')) {
        return;
    }
    if (!retreatEncounter(state)) return;
    ui.view.surrenderPromptOpen = false;
    persist(state);
    finishEncounter(state, settings);
    render();
}

function findPcUnit(state) {
    if (!state || !Array.isArray(state.units)) return null;
    return state.units.find(unit => unit.isPlayerCharacter)
        || state.units.find(unit => unit.side === 'player')
        || null;
}

function handleToggleObserve() {
    const state = getState();
    const settings = getSettings();
    if (!state || state.status !== 'active' || ui.view.busy) return;
    const pc = findPcUnit(state);
    if (!pc) return;
    const res = setUnitObserving(state, pc.id, !pc.observing, createStateRng(state));
    if (!res.ok) {
        toast('warning', res.error || 'Could not toggle Observer Mode.');
        return;
    }
    ui.view.surrenderPromptOpen = false;
    ui.view.mode = 'move';
    ui.view.selectedSkillId = '';
    ui.view.selectedItemId = '';
    if (res.warning) toast('info', res.warning);
    persist(state);
    render();
    if (state.status !== 'active') {
        finishEncounter(state, settings);
        return;
    }
    if (!state.deployment?.active
        && (res.agentUnitIds?.length || (state.phase === 'enemy' && getPendingAgentUnitIds(state).length))) {
        void runEnemyTurnForState(state, settings);
    }
}

function handleToggleObserverAi() {
    const state = getState();
    const settings = getSettings();
    if (!state || state.status !== 'active' || ui.view.busy) return;
    const nextEnabled = !state.observerAutoControlAllies;
    const res = setObserverAutoControlAllies(state, nextEnabled, createStateRng(state));
    if (!res.ok) {
        toast('warning', res.error || 'Could not toggle AI auto-control for allies.');
        return;
    }
    persist(state);
    render();
    if (state.status !== 'active') {
        finishEncounter(state, settings);
        return;
    }
    if (nextEnabled && !state.deployment?.active
        && (res.agentUnitIds?.length || (state.phase === 'enemy' && getPendingAgentUnitIds(state).length))) {
        void runEnemyTurnForState(state, settings);
    }
}

function handleSurrender() {
    const state = getState();
    const settings = getSettings();
    if (!state || state.status !== 'active' || ui.view.busy) return;
    const pc = findPcUnit(state);
    const pcLiving = Boolean(pc && !pc.defeated && !pc.fled && !pc.downed && !pc.surrendered);
    const otherLivingParty = (state.units || []).filter(unit =>
        unit && unit.side === 'player' && unit.id !== pc?.id
        && !unit.defeated && !unit.fled && !unit.downed && !unit.surrendered && !unit.observing,
    );
    if (pcLiving && otherLivingParty.length > 0) {
        ui.view.surrenderPromptOpen = !ui.view.surrenderPromptOpen;
        render();
        return;
    }
    if (typeof globalThis.confirm === 'function'
        && !globalThis.confirm('Surrender and end this encounter? Your party lowers their weapons.')) {
        return;
    }
    if (!surrenderEncounter(state)) return;
    ui.view.surrenderPromptOpen = false;
    persist(state);
    finishEncounter(state, settings);
    render();
}

function handleSurrenderSelf() {
    const state = getState();
    const settings = getSettings();
    if (!state || state.status !== 'active' || ui.view.busy) return;
    const pc = findPcUnit(state);
    if (!pc) return;
    ui.view.surrenderPromptOpen = false;
    const res = surrenderUnit(state, pc.id);
    if (!res.ok) {
        toast('warning', res.error || 'Could not surrender.');
        render();
        return;
    }
    persist(state);
    render();
    if (res.ended || state.status !== 'active') {
        finishEncounter(state, settings);
        return;
    }
    if (!state.deployment?.active
        && (res.agentUnitIds?.length || (state.phase === 'enemy' && getPendingAgentUnitIds(state).length))) {
        void runEnemyTurnForState(state, settings);
    }
}

function handleSurrenderParty() {
    const state = getState();
    const settings = getSettings();
    if (!state || state.status !== 'active' || ui.view.busy) return;
    ui.view.surrenderPromptOpen = false;
    if (!surrenderEncounter(state)) return;
    persist(state);
    finishEncounter(state, settings);
    render();
}

function handleSurrenderCancel() {
    if (!ui.view.surrenderPromptOpen) return;
    ui.view.surrenderPromptOpen = false;
    render();
}

function handleSwitchSides() {
    const state = getState();
    const settings = getSettings();
    if (!state || state.status !== 'active' || ui.view.busy) return;
    if (typeof globalThis.confirm === 'function'
        && !globalThis.confirm('Switch sides and defect to the opposing faction? Combat will end so the betrayal resolves narratively.')) {
        return;
    }
    ui.view.surrenderPromptOpen = false;
    if (!switchSidesEncounter(state)) return;
    persist(state);
    finishEncounter(state, settings);
    render();
}

function abortAgent() {
    const state = getState();
    const preparing = !!state?.preparing?.active;
    if (ui.abortController) {
        ui.abortController.abort();
        ui.abortController = null;
    }
    ui.agentRunToken += 1;
    if (preparing) {
        cancelArchitectPreparation();
        void finalizePreparedEncounter(state, getSettings(), state.preparing.options || {}, {
            error: 'The encounter architect was stopped; the local roster was used.',
        });
        return;
    }
    setBusy(false);
    render();
    toast('info', 'Agent turn stopped. You can resolve the enemy turn again.');
}

function exportState() {
    const state = getState();
    if (!state) {
        toast('warning', 'There is no encounter to export.');
        return;
    }
    const unitIds = getPendingAgentUnitIds(state);
    const ids = unitIds.length ? unitIds : state.units.filter(unit => unit.side !== 'player' && !unit.defeated && !unit.fled).map(unit => unit.id);
    const json = serializeAgentGameState(state, ids);
    const name = `tactical-combat-${String(state.id || 'state').replace(/[^a-z0-9-]+/gi, '-')}.json`;
    try {
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        toast('success', 'Game state downloaded as JSON.');
    } catch (error) {
        void copyText(json).then(copied => {
            toast(copied ? 'success' : 'error', copied
                ? 'Download was blocked, so the JSON was copied to your clipboard.'
                : `Could not export the state: ${error?.message || error}`);
        });
    }
}

async function copyText(text) {
    try {
        if (navigator?.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch (_) { /* fall through */ }
    return false;
}

function narratorGenerationBusy() {
    if (globalThis._rpgGenerationBusy === true) return true;
    try {
        const ctx = SillyTavern.getContext();
        if (typeof ctx?.isGenerating === 'boolean') return ctx.isGenerating;
    } catch (_) { /* host not ready */ }
    return false;
}

function narratorPipelineBusy() {
    if (typeof globalThis._rpgStateModelRunning === 'function' && globalThis._rpgStateModelRunning()) return true;
    return narratorGenerationBusy();
}

/**
 * Remove a concluded board and any memo roster that provably belonged to it.
 * Active boards are never cleared; the tool should reopen those instead.
 */
function clearEndedEncounterForFreshStart(existing, settings) {
    if (!existing || existing.status === 'active') return false;
    const chatId = existing.chatId || getActiveChatId();
    if (chatId) removeEncounterForChat(chatId, settings, { persist: false });
    settings.combatDefeatedUi = [];
    clearStaleCombatMemo(existing, settings);
    cancelAutoNarrate();
    cancelArchitectPreparation();
    resetViewSelection();
    setBusy(false);
    return true;
}

function collectStartContext(settings, options = {}) {
    const context = collectEncounterContext(settings, (() => {
        try { return SillyTavern.getContext(); } catch (_) { return {}; }
    })(), {
        enemyNames: options.enemyNames,
        rosterLocked: options.rosterLocked,
        engagementRange: options.engagementRange,
        pacingPreset: options.pacingPreset || settings?.combatPacingPreset,
        dungeonReality: options.dungeonReality,
        lorebookEntries: options.lorebookEntries,
        playerDeclaration: options.playerDeclaration,
        freshStart: options.freshStart === true,
    });
    context.chatId = getActiveChatId() || context.chatId;
    if (options.location) {
        context.location = String(options.location).slice(0, 200);
        context.theme = inferTerrainTheme(context.location, context.sceneExcerpt);
    }
    if (options.reason) {
        const reason = String(options.reason).slice(0, 300);
        context.sceneExcerpt = `${context.sceneExcerpt || ''}\nNarrator trigger: ${reason}`.trim();
        if (reason && !String(context.playerDeclaration || '').includes(reason)) {
            context.playerDeclaration = `${context.playerDeclaration || ''}\n${reason}`.trim().slice(0, 1200);
        }
    }
    if (options.openingAction) {
        const declaration = String(options.openingAction).trim();
        if (declaration && !String(context.playerDeclaration || '').includes(declaration)) {
            context.playerDeclaration = `${declaration}\n${context.playerDeclaration || ''}`.trim().slice(0, 1200);
        }
    }
    return context;
}

function buildOpeningRequest(options = {}) {
    const raw = options.openingAction;
    const fromObject = raw && typeof raw === 'object' ? raw : null;
    const text = String(fromObject?.text || fromObject?.description || raw || '').trim();
    if (!text) return null;
    return {
        text: text.slice(0, 1200),
        actorName: String(fromObject?.actorName || options.openingActor || '').trim(),
        targetName: String(fromObject?.targetName || options.openingTarget || '').trim(),
        skillName: String(fromObject?.skillName || options.openingSkill || '').trim(),
        itemName: String(fromObject?.itemName || options.openingItem || options.openingSkill || '').trim(),
        surprise: fromObject?.surprise === true || options.surprise === true,
        sourceMessageId: options.sourceMessageId || '',
    };
}

function resetOpeningActorResources(state) {
    const actor = state?.units?.find(unit => unit.id === state.opening?.actorId);
    if (!actor) return;
    actor.actionUsed = false;
    actor.bonusUsed = false;
    actor.doneForRound = false;
    actor.movementUsed = 0;
}

async function resolveSpecialOpeningForState(state, settings, options = {}) {
    if (!state || state.status !== 'active' || !state.opening?.requiresAgent || state.opening?.resolving) return false;
    const actor = state.units.find(unit => unit.id === state.opening.actorId);
    const target = state.units.find(unit => unit.id === state.opening.targetId) || null;
    if (!actor) {
        state.opening.error = 'The opening actor is no longer on the board.';
        state.opening.requiresAgent = false;
        return false;
    }
    const skill = (actor.skills || []).find(entry => entry.id === state.opening.skillId) || null;
    const item = (actor.items || []).find(entry => entry.id === state.opening.itemId) || null;
    state.opening.resolving = true;
    const controller = new AbortController();
    ui.abortController = controller;
    setBusy(true, 'Resolving the opening action…', true);
    persist(state);
    render();
    try {
        const source = item
            ? { kind: 'item', name: item.name, description: item.description || state.opening.text, resource: item.resource, willpowerOutcome: item.willpowerOutcome, area: item.area, target: item.target, damage: item.damage, heal: item.heal, willpowerDamage: item.willpowerDamage, maxUses: item.maxUses }
            : { kind: 'skill', name: skill?.name || 'Opening action', description: skill?.description || state.opening.text, resource: skill?.resource, willpowerOutcome: skill?.willpowerOutcome, area: skill?.area, target: skill?.target, damage: skill?.damage, heal: skill?.heal, willpowerDamage: skill?.willpowerDamage, maxUses: skill?.maxUses };
        let prepared;
        if (skill || item) {
            prepared = prepareSpecialAction(state, {
                type: item ? 'item' : 'skill',
                unitId: actor.id,
                ...(item ? { itemId: item.id } : { skillId: skill.id }),
                targetId: target?.id || actor.id,
            }, {
                actorSide: 'player',
                ignoreTurn: true,
                ignoreRange: true,
                ignoreLineOfSight: true,
            });
            if (!prepared.ok) {
                state.opening.error = prepared.error || 'The opening action could not be prepared.';
                state.opening.requiresAgent = false;
                addLog(state, 'opening', `Opening action needs manual resolution: ${state.opening.error}`, actor.id);
                toast('warning', state.opening.error);
                return false;
            }
        } else {
            prepared = {
                ok: true,
                unit: actor,
                skill: null,
                item: null,
                target: target || null,
                targets: target ? [target] : [],
                area: null,
                anchor: null,
                areaCells: [],
            };
        }
        const resolved = await resolveSpecialSource(state, prepared, {
            ...source,
            effectTemplate: skill?.effectTemplate || item?.effectTemplate || source.effectTemplate,
            registryId: skill?.registryId || item?.registryId || '',
            save: skill?.save || item?.save || '',
            range: skill?.range ?? item?.range,
        }, settings, {
            signal: controller.signal,
            mode: 'tactical',
        });
        if (getActiveChatId() !== state.chatId) return false;
        if (!resolved.ok) {
            state.opening.error = resolved.error || 'The opening action could not be resolved.';
            state.opening.requiresAgent = false;
            addLog(state, 'opening', `Opening action needs manual resolution: ${state.opening.error}`, actor.id);
            toast('warning', state.opening.error);
            return false;
        }
        const applied = applySpecialEffects(state, resolved.effects || [], {
            casterId: actor.id,
            skillId: skill?.id || '',
            itemId: item?.id || '',
            log: resolved.log || state.opening.text,
            narrative: resolved.log || '',
            maxEffects: Math.max(32, (resolved.effects || []).length),
        });
        if (!applied.ok) {
            state.opening.error = applied.error || 'The opening action had no usable effects.';
            state.opening.requiresAgent = false;
            addLog(state, 'opening', `Opening action needs manual resolution: ${state.opening.error}`, actor.id);
            toast('warning', state.opening.error);
            return false;
        }
        resetOpeningActorResources(state);
        if (state.opening?.surprise && !state.opening?.surpriseApplied && state.status === 'active') {
            applySurprise(state, 'player');
            state.opening.surpriseApplied = true;
        }
        state.opening.requiresAgent = false;
        state.opening.resolved = true;
        state.opening.log = resolved.log || '';
        state.opening.resolvedAt = Date.now();
        addLog(state, 'opening', `${actor.name} opens the fight: ${state.opening.text}.`, actor.id);
        if (state.status !== 'active') state.outcome = buildOutcomeSummary(state);
        return true;
    } catch (error) {
        state.opening.error = String(error?.message || error);
        state.opening.requiresAgent = false;
        addLog(state, 'opening', `Opening action could not be resolved: ${state.opening.error}`, actor.id);
        return false;
    } finally {
        if (ui.abortController === controller) ui.abortController = null;
        state.opening.resolving = false;
        setBusy(false);
        render();
    }
}

function scheduleOpeningResolution(state, settings, options = {}) {
    if (!state?.opening?.requiresAgent) return;
    const chatId = state.chatId || getActiveChatId();
    const startedAt = Date.now();
    const attempt = () => {
        if (getActiveChatId() !== chatId) return;
        const latest = getEncounterForChat(chatId, getSettings());
        if (!latest || latest.id !== state.id || latest.status !== 'active') return;
        if (narratorPipelineBusy() && Date.now() - startedAt < 45000) {
            setTimeout(attempt, 600);
            return;
        }
        void resolveSpecialOpeningForState(latest, getSettings(), options).then(ok => {
            if (getActiveChatId() !== chatId) return;
            persist(latest);
            render();
            if (!ok) return;
            if (latest.status !== 'active') finishEncounter(latest, getSettings(), { autoNarrate: !options.fromNarrator });
        });
    };
    setTimeout(attempt, 800);
}

function applyEncounterOptionsToState(state, settings, options, context, warnings = [], behavior = {}) {
    if (options.title) state.title = String(options.title).slice(0, 140);
    if (options.location) state.location = String(options.location).slice(0, 200);
    if (options.description) state.description = String(options.description).slice(0, 4000);
    if (options.reason && !options.description) {
        state.description = `${state.description || ''}\n\nTrigger: ${String(options.reason).slice(0, 300)}`.trim();
    }

    const pcObserving = String(options.pcParticipation || '').toLowerCase() === 'observer'
        || (state.units || []).some(unit => unit.isPlayerCharacter && unit.observing);
    let openingNeedsAgent = false;
    if (settings.tacticalCombatOpeningActions !== false && !pcObserving) {
        const opening = buildOpeningRequest(options);
        if (opening) {
            const openingResult = applyOpeningAction(state, opening, { rng: createStateRng(state) });
            if (openingResult.requiresAgent) openingNeedsAgent = true;
            else if (!openingResult.ok && openingResult.error) {
                warnings.push(`Opening action was not resolved automatically: ${openingResult.error}`);
            }
        } else if (options.surprise === true) {
            applySurprise(state, 'player');
        }
    }

    if (behavior.seedMemo !== false) seedCombatMemo(state, settings);
    if (state.status === 'active'
        && settings.tacticalCombatDeploymentPhase !== false
        && !state.opening) {
        beginDeployment(state);
    }
    void context;
    return openingNeedsAgent;
}

/**
 * Deferred passive compile for boards that were built before the recipes were
 * available (narrator background path and agent-authored enemies that arrive
 * after the provisional board). Compiles the given context, copies the recipes
 * onto the live board, and surfaces failures with the same named toast used by
 * the click-to-retry flow.
 * @param {object} context compile set (enemies may be agent-authored)
 * @param {string} stateId
 * @param {string} chatId
 */
function scheduleBackgroundPassiveCompile(context, stateId, chatId) {
    setTimeout(() => {
        if (getActiveChatId() !== chatId) return;
        // A manual click-to-retry is already resolving this board's passives;
        // do not race it with a second provider call.
        if (ui.passiveController) return;
        // The narrator may have started generating again while this timer was
        // queued; re-defer instead of nesting a provider request.
        if (narratorPipelineBusy()) {
            scheduleIdlePassiveCompile(context, stateId, chatId);
            return;
        }
        // A hung provider request must not block the serial resolver forever;
        // abort after 90s so the failure is visible instead of silently
        // leaving the passive pending.
        const passiveController = new AbortController();
        const passiveTimeout = setTimeout(() => passiveController.abort(), 90000);
        void resolvePendingPassives(context, getSettings(), {
            signal: passiveController.signal,
            mode: 'tactical',
            chatId,
        }).then(result => {
            clearTimeout(passiveTimeout);
            if (getActiveChatId() !== chatId) return;
            const current = getState();
            const boardLive = current && current.id === stateId && current.status === 'active';
            if (Array.isArray(result.warnings) && result.warnings.length) {
                const message = result.warnings.join(' ');
                console.warn('[RPG Tracker] Deferred passive compilation warnings:', result.warnings);
                if (boardLive) {
                    addLog(current, 'passive', message);
                    persist(current);
                    render();
                }
                toast('warning', message);
            }
            if (!result.changed || !boardLive) return;
            if (!applyPassiveRecipesToState(context, current)) return;
            persist(current);
            render();
        }).catch(error => {
            clearTimeout(passiveTimeout);
            console.warn('[RPG Tracker] Deferred passive compilation failed:', error);
            toast('error', `Passive compilation failed: ${error?.message || error}. Click a pending passive to retry.`);
        });
    }, 1000);
}

function finalizePreparedEncounter(provisional, settings, options = {}, payload = {}) {
    if (!provisional || provisional.status !== 'active' || !provisional.preparing?.active) return false;
    const chatId = provisional.chatId || getActiveChatId();
    if (!chatId) return false;
    const warnings = [
        ...(Array.isArray(payload.warnings) ? payload.warnings : []),
        ...(payload.error ? [String(payload.error)] : []),
        ...(provisional.preparing.warnings || []),
    ];

    let next = provisional;
    if (payload.encounter?.enemies?.length) {
        try {
            const source = options.source || settings.tacticalCombatEncounterSource || 'auto';
            // Agent-authored enemies replace the context roster in the builder;
            // merge them into the compile set so recipes compiled by the
            // deferred architect (and any still pending) are visible here.
            const context = mergeAgentEncounterPassives(
                payload.context || collectStartContext(settings, options),
                payload.encounter,
                { source },
            );
            const catalog = getActionCatalog(settings).catalog;
            const built = buildEncounterFromContext(context, settings, {
                agentEncounter: payload.encounter,
                source,
                seed: Math.floor(Math.random() * 0x7fffffff),
                actionCatalog: catalog,
                pcParticipation: options.pcParticipation,
                observerAutoControlAllies: options.observerAutoControlAllies,
            });
            next = built.state;
            warnings.push(...(built.warnings || []));
            next.id = provisional.id;
            next.createdAt = provisional.createdAt;
            next.chatId = provisional.chatId;
            // Recipes compiled for the agent roster before this build share
            // their skill objects with the built units, but copying again is
            // cheap and covers any unit rebuilt from the context snapshot.
            applyPassiveRecipesToState(context, next);
        } catch (error) {
            warnings.push(`Encounter architect result could not be applied: ${error?.message || error}`);
        }
    }

    next.preparing = null;
    const openingNeedsAgent = applyEncounterOptionsToState(next, settings, options, payload.context, warnings);
    persist(next);
    ui.starting = false;
    setBusy(false);
    resetViewSelection();
    ui.centerNextRender = true;
    render();
    toast(warnings.length ? 'warning' : 'success', warnings.length ? warnings[0] : 'Encounter ready.');
    if (next.status !== 'active') {
        finishEncounter(next, settings, { autoNarrate: !options.fromNarrator });
    } else {
        if (openingNeedsAgent) scheduleOpeningResolution(next, settings, options);
        if (next.phase === 'enemy' && getPendingAgentUnitIds(next).length && !options.fromNarrator) {
            void runEnemyTurnForState(next, settings);
        }
    }
    return true;
}

async function runDeferredEncounterArchitect(provisional, settings, options = {}) {
    const chatId = provisional?.chatId || getActiveChatId();
    if (!provisional?.preparing?.active || !chatId) return false;
    if (narratorPipelineBusy()) {
        scheduleDeferredEncounterArchitect(provisional, settings, options);
        return false;
    }
    const controller = new AbortController();
    ui.abortController = controller;
    const token = ++ui.architectToken;
    setBusy(true, 'The encounter architect is designing the opposition…', true);
    persist(provisional);
    render();
    try {
        const lorebookEntries = Array.isArray(options.lorebookEntries)
            ? options.lorebookEntries
            : await loadActiveNpcLorebookEntries(settings, (() => {
                try { return SillyTavern.getContext(); } catch (_) { return null; }
            })(), { chatId });
        const context = collectStartContext(settings, { ...options, lorebookEntries });
        let passiveWarnings = [];
        if (hasPendingSkillIntents(context)) {
            setBusy(true, 'Classifying abilities…', true);
            render();
            const classified = await resolvePendingSkillIntents(context, getSettings(), {
                signal: controller.signal,
                mode: 'tactical',
                chatId,
            });
            passiveWarnings.push(...classified.warnings);
        }
        if (hasPendingPassiveRecipes(context)) {
            setBusy(true, 'Compiling passive abilities…', true);
            render();
            const compiled = await resolvePendingPassives(context, getSettings(), {
                signal: controller.signal,
                mode: 'tactical',
                chatId,
            });
            passiveWarnings.push(...compiled.warnings);
        }
        const generated = await generateEncounterWithAgent(context, settings, { signal: controller.signal });
        if (controller.signal.aborted || ui.architectToken !== token || getActiveChatId() !== chatId) return false;
        const latest = getEncounterForChat(chatId, getSettings());
        if (!latest || latest.id !== provisional.id || !latest.preparing?.active) return false;
        if (!generated.ok) {
            return finalizePreparedEncounter(latest, getSettings(), options, {
                context,
                warnings: passiveWarnings,
                error: generated.error || 'The encounter architect did not return a usable encounter.',
            });
        }
        // Agent-authored enemies replace the context roster in the builder, so
        // compile their passives now — before the board is built — instead of
        // leaving "recipe pending" on Round 1.
        const source = options.source || settings.tacticalCombatEncounterSource || 'auto';
        let compileContext = mergeAgentEncounterPassives(context, generated.encounter, { source });
        if (hasPendingAgentPassives(generated.encounter)) {
            setBusy(true, 'Compiling passive abilities…', true);
            render();
            const compiled = await resolveAgentEncounterPassives(context, generated.encounter, getSettings(), {
                signal: controller.signal,
                mode: 'tactical',
                source,
                chatId,
            });
            compileContext = compiled.context;
            // Keep named passive failures at the front so the finalize toast
            // always surfaces them, and surface them immediately as well.
            passiveWarnings.unshift(...compiled.warnings);
            if (compiled.warnings.length) {
                const message = compiled.warnings.join(' ');
                console.warn('[RPG Tracker] Agent passive compilation warnings:', compiled.warnings);
                toast('warning', message);
            }
        }
        if (controller.signal.aborted || getActiveChatId() !== chatId) return false;
        // The compile await may have overlapped a fallback action or a chat
        // switch; only finalize the encounter that is still preparing.
        const latestAfterCompile = getEncounterForChat(chatId, getSettings());
        if (!latestAfterCompile || latestAfterCompile.id !== provisional.id || !latestAfterCompile.preparing?.active) return false;
        return finalizePreparedEncounter(latestAfterCompile, getSettings(), options, {
            encounter: generated.encounter,
            context: compileContext,
            warnings: passiveWarnings,
            passivesAttempted: true,
        });
    } catch (error) {
        if (controller.signal.aborted) return false;
        if (getActiveChatId() !== chatId) return false;
        const latest = getEncounterForChat(chatId, getSettings());
        if (!latest || latest.id !== provisional.id) return false;
        return finalizePreparedEncounter(latest, getSettings(), options, {
            error: String(error?.message || error),
        });
    } finally {
        if (ui.abortController === controller) ui.abortController = null;
        setBusy(false);
        render();
    }
}

/**
 * Decide what an idle passive-compile poll should do next. Exported for tests:
 * the timer wiring itself stays in the UI controller.
 * @param {{ busy: boolean, attemptsLeft: number, activeChatId: string, expectedChatId: string, stateId: string, currentStateId: string, status: string }} input
 * @returns {'cancel'|'retry'|'warn'|'compile'}
 */
export function idlePassiveCompileAction(input = {}) {
    if (!input.expectedChatId || input.activeChatId !== input.expectedChatId) return 'cancel';
    if (!input.currentStateId || input.currentStateId !== input.stateId || input.status !== 'active') return 'cancel';
    if (input.busy) return Number(input.attemptsLeft) > 0 ? 'retry' : 'warn';
    return 'compile';
}

function scheduleIdlePassiveCompile(context, stateId, chatId, attemptsLeft = 300) {
    if (!chatId) return;
    setTimeout(() => {
        const current = getState();
        const action = idlePassiveCompileAction({
            busy: narratorPipelineBusy(),
            attemptsLeft,
            activeChatId: getActiveChatId(),
            expectedChatId: chatId,
            stateId,
            currentStateId: current?.id || '',
            status: current?.status || '',
        });
        if (action === 'cancel') return;
        if (action === 'retry') {
            scheduleIdlePassiveCompile(context, stateId, chatId, attemptsLeft - 1);
            return;
        }
        if (action === 'warn') {
            toast('warning', 'Passive abilities are still pending; click a pending passive to retry.');
            return;
        }
        scheduleBackgroundPassiveCompile(context, stateId, chatId);
    }, 1000);
}

function scheduleDeferredEncounterArchitect(provisional, settings, options = {}) {
    if (!provisional?.preparing?.active) return;
    const chatId = provisional.chatId || getActiveChatId();
    if (!chatId) return;
    if (ui.architectTimer && ui.architectStateId === provisional.id) return;
    cancelArchitectPreparation();
    ui.architectStateId = provisional.id;
    const startedAt = Date.now();
    const attempt = () => {
        ui.architectTimer = null;
        if (getActiveChatId() !== chatId) {
            ui.architectStateId = '';
            return;
        }
        const latest = getEncounterForChat(chatId, getSettings());
        if (!latest || latest.id !== provisional.id || !latest.preparing?.active) {
            ui.architectStateId = '';
            return;
        }
        if (narratorPipelineBusy() && Date.now() - startedAt < 90000) {
            ui.architectTimer = setTimeout(attempt, 700);
            return;
        }
        ui.architectStateId = '';
        if (narratorPipelineBusy()) {
            // The architect cannot call a provider while the narrator is still
            // generating. Finalize a local roster instead of leaving the board
            // stuck, but collect the scene now and compile its passives as soon
            // as narration ends, so nothing is silently skipped.
            const settings = getSettings();
            const fallbackWarnings = [];
            let context = null;
            try {
                context = collectStartContext(settings, options);
            } catch (error) {
                fallbackWarnings.push(`Could not read the current scene: ${error?.message || error}`);
            }
            if (context && hasPendingSkillIntents(context)) {
                fallbackWarnings.push('Some abilities are still being classified; they remain safe utility abilities until the next encounter.');
            }
            if (context && hasPendingPassiveRecipes(context)) {
                fallbackWarnings.push('Passive abilities could not be compiled while the narrator was generating; click a pending passive to retry.');
            }
            void finalizePreparedEncounter(latest, settings, options, {
                context,
                warnings: fallbackWarnings,
                error: 'The narrator was still generating, so a local roster was used.',
            });
            if (context) scheduleIdlePassiveCompile(context, latest.id, latest.chatId || chatId);
            return;
        }
        void runDeferredEncounterArchitect(latest, getSettings(), options);
    };
    ui.architectTimer = setTimeout(attempt, 850);
}

async function startEncounterFlow(options = {}) {
    const settings = getSettings();
    if (!isTacticalCombatMode(settings)) {
        toast('warning', 'Select Tactical Combat in Settings → Combat first.');
        openSettingsTab();
        return { ok: false, error: 'Tactical Combat is disabled.' };
    }
    const existing = getState();
    if (existing?.status === 'active') {
        openBoard();
        toast('info', 'That encounter is already in progress.');
        return { ok: true, alreadyActive: true, state: existing };
    }
    const activeChatId = getActiveChatId();
    if (hasPendingNarration(settings, activeChatId)) {
        toast('info', 'A combat result is still queued for the narrator. Let it resolve before starting another encounter.');
        return { ok: false, error: 'A combat result is still queued for this chat.' };
    }
    if (existing && existing.finalization?.finalizing) {
        toast('info', 'The previous encounter is still syncing its final state. Try again when it finishes.');
        return { ok: false, error: 'The previous encounter is still finalizing.' };
    }
    if (existing && !options.silentNew && typeof globalThis.confirm === 'function'
        && !globalThis.confirm('Start a new encounter? The previous result has already been queued for the narrator.')) {
        return { ok: false, cancelled: true };
    }
    if (ui.starting) return { ok: false, error: 'An encounter is already being prepared.' };
    ensureOverlay();
    openBoard();
    ui.starting = true;
    ui.view.error = '';
    ui.view.dismissResult = false;
    cancelAutoNarrate();
    cancelArchitectPreparation();
    const controller = new AbortController();
    ui.abortController = controller;

    const freshStart = clearEndedEncounterForFreshStart(existing, settings) || options.freshStart === true;
    const source = String(options.source || settings.tacticalCombatEncounterSource || 'auto');
    let context;
    try {
        const lorebookEntries = Array.isArray(options.lorebookEntries)
            ? options.lorebookEntries
            : await loadActiveNpcLorebookEntries(settings, (() => {
                try { return SillyTavern.getContext(); } catch (_) { return null; }
            })(), { chatId: activeChatId });
        context = collectStartContext(settings, { ...options, lorebookEntries, source, freshStart });
    } catch (error) {
        if (ui.abortController === controller) ui.abortController = null;
        ui.starting = false;
        setBusy(false);
        ui.view.error = `Could not read the current scene: ${error?.message || error}`;
        render();
        toast('error', ui.view.error);
        return { ok: false, error: ui.view.error };
    }
    if (!context.chatId) {
        if (ui.abortController === controller) ui.abortController = null;
        ui.starting = false;
        setBusy(false);
        ui.view.error = 'Open a chat before starting a tactical encounter.';
        render();
        return { ok: false, error: ui.view.error };
    }

    let agentEncounter = null;
    let warnings = [];
    const needsAgent = source === 'agent' || (source === 'auto' && !context.existingCombat);
    // Calling the encounter architect from inside the narrator's function-tool
    // action would create a nested provider request while the main generation is
    // still running. Defer that path until the generation ends. The provisional
    // board is hidden behind a preparing screen and is replaced by the architect.
    const deferArchitect = needsAgent && options.fromNarrator === true;
    const pendingIntentsBeforeBuild = hasPendingSkillIntents(context);
    if (!options.fromNarrator && pendingIntentsBeforeBuild) {
        setBusy(true, 'Classifying abilities…', true);
        render();
        const classified = await resolvePendingSkillIntents(context, settings, {
            signal: controller.signal,
            mode: 'tactical',
            chatId: context.chatId,
        });
        warnings.push(...classified.warnings);
        if (controller.signal.aborted) {
            if (ui.abortController === controller) ui.abortController = null;
            ui.starting = false;
            setBusy(false);
            render();
            return { ok: false, cancelled: true };
        }
    } else if (options.fromNarrator && pendingIntentsBeforeBuild) {
        warnings.push('Some abilities are still being classified; they remain safe utility abilities until the next encounter.');
    }
    const pendingPassivesBeforeBuild = hasPendingPassiveRecipes(context);
    if (!options.fromNarrator && pendingPassivesBeforeBuild) {
        setBusy(true, 'Compiling passive abilities…', true);
        render();
        const compiled = await resolvePendingPassives(context, settings, {
            signal: controller.signal,
            mode: 'tactical',
            chatId: context.chatId,
        });
        warnings.push(...compiled.warnings);
        if (controller.signal.aborted) {
            if (ui.abortController === controller) ui.abortController = null;
            ui.starting = false;
            setBusy(false);
            render();
            return { ok: false, cancelled: true };
        }
    } else if (options.fromNarrator && pendingPassivesBeforeBuild) {
        warnings.push('Passive abilities are still being compiled; they will activate after the narrator finishes.');
    }
    const canCallAgentNow = needsAgent && !deferArchitect;
    let compileContext = context;
    if (canCallAgentNow) {
        setBusy(true, 'The combat agent is designing the encounter…', true);
        render();
        const generated = await generateEncounterWithAgent(context, settings, { signal: controller.signal });
        if (controller.signal.aborted) {
            if (ui.abortController === controller) ui.abortController = null;
            ui.starting = false;
            setBusy(false);
            render();
            return { ok: false, cancelled: true };
        }
        if (generated.ok) {
            agentEncounter = generated.encounter;
            // Architect-authored enemies replace the context roster in the
            // builder, so their `passive: true` skills are invisible to the
            // compile pass above. Merge them into the compile set and resolve
            // before the board exists, so Round 1 never sees a pending recipe.
            if (!options.fromNarrator && hasPendingAgentPassives(agentEncounter)) {
                setBusy(true, 'Compiling passive abilities…', true);
                render();
                const compiled = await resolveAgentEncounterPassives(context, agentEncounter, settings, {
                    signal: controller.signal,
                    mode: 'tactical',
                    source,
                    chatId: context.chatId,
                });
                compileContext = compiled.context;
                // Named passive failures must be the first warning shown, and
                // a failure has to be visible before Round 1.
                warnings.unshift(...compiled.warnings);
                if (compiled.warnings.length) {
                    const message = compiled.warnings.join(' ');
                    console.warn('[RPG Tracker] Agent passive compilation warnings:', compiled.warnings);
                    toast('warning', message);
                }
                if (controller.signal.aborted) {
                    if (ui.abortController === controller) ui.abortController = null;
                    ui.starting = false;
                    setBusy(false);
                    render();
                    return { ok: false, cancelled: true };
                }
            } else {
                compileContext = mergeAgentEncounterPassives(context, agentEncounter, { source });
            }
        } else if (generated.error) {
            warnings.push(generated.error);
        }
    }
    if (ui.abortController === controller) ui.abortController = null;

    if (source === 'existing' && !context.existingCombat && !deferArchitect) {
        if (ui.abortController === controller) ui.abortController = null;
        ui.starting = false;
        setBusy(false);
        ui.view.error = 'No active [COMBAT] enemies were found. Switch Encounter source to Auto or Agent to generate opposition.';
        render();
        toast('error', ui.view.error);
        return { ok: false, error: ui.view.error };
    }

    const catalogResult = getActionCatalog(settings);
    if (catalogResult.error) {
        toast('warning', `Action catalogue error: ${catalogResult.error} Shipped actions were used.`);
    }

    const backgroundPassiveCompile = options.fromNarrator === true
        && !deferArchitect
        && hasPendingPassiveRecipes(compileContext);
    try {
        const built = buildEncounterFromContext(compileContext, settings, {
            agentEncounter,
            source,
            seed: Math.floor(Math.random() * 0x7fffffff),
            actionCatalog: catalogResult.catalog,
            pcParticipation: options.pcParticipation,
            observerAutoControlAllies: options.observerAutoControlAllies,
        });
        warnings = [...warnings, ...(built.warnings || [])];
        const state = built.state;
        // Context recipes (including the architect's enemies, merged above)
        // share their skill objects with the build, but a board reloaded or
        // rebuilt in between still gets the compiled recipes copied on.
        applyPassiveRecipesToState(compileContext, state);
        if (options.title) state.title = String(options.title).slice(0, 140);
        if (options.location) state.location = String(options.location).slice(0, 200);
        if (options.description) state.description = String(options.description).slice(0, 4000);
        if (options.reason && !options.description) {
            state.description = `${state.description || ''}\n\nTrigger: ${String(options.reason).slice(0, 300)}`.trim();
        }

        if (deferArchitect) {
            state.preparing = {
                active: true,
                startedAt: Date.now(),
                source,
                freshStart,
                options: { ...options, source, freshStart },
                warnings: [...warnings],
            };
            persist(state);
            ui.starting = false;
            setBusy(false);
            resetViewSelection();
            ui.centerNextRender = true;
            render();
            toast('info', 'The encounter architect is designing the opposition…');
            scheduleDeferredEncounterArchitect(state, settings, { ...options, source, freshStart });
            return { ok: true, state, warnings, preparing: true };
        }

        const openingNeedsAgent = applyEncounterOptionsToState(
            state,
            settings,
            options,
            context,
            warnings,
            { seedMemo: !context.existingCombat || source === 'agent' },
        );
        persist(state);
        if (backgroundPassiveCompile) {
            scheduleBackgroundPassiveCompile(compileContext, state.id, context.chatId);
        }
        ui.starting = false;
        setBusy(false);
        resetViewSelection();
        ui.centerNextRender = true;
        render();
        toast('success', warnings.length ? `Encounter ready. ${warnings[0]}` : 'Encounter ready.');
        if (state.status !== 'active') {
            finishEncounter(state, settings, { autoNarrate: !options.fromNarrator });
        } else {
            if (openingNeedsAgent) scheduleOpeningResolution(state, settings, options);
            if (state.phase === 'enemy' && getPendingAgentUnitIds(state).length) {
                // Never call the combat agent from inside the narrator's tool call:
                // it would make a nested provider request while the main generation is
                // still running (a common source of 503s). The board's "Resolve enemy
                // turn" button handles it once the narration finishes.
                if (!options.fromNarrator) void runEnemyTurnForState(state, settings);
            }
        }
        return { ok: true, state, warnings };
    } catch (error) {
        if (ui.abortController === controller) ui.abortController = null;
        ui.starting = false;
        setBusy(false);
        ui.view.error = String(error?.message || error);
        render();
        toast('error', ui.view.error);
        return { ok: false, error: ui.view.error };
    }
}

function handleOverlayAction(action, element) {
    switch (action) {
        case 'close':
            closeBoard();
            break;
        case 'settings':
            closeBoard();
            openSettingsTab();
            break;
        case 'export':
            exportState();
            break;
        case 'start':
            void startEncounterFlow();
            break;
        case 'start-battle':
            handleStartBattle();
            break;
        case 'deploy-remove': {
            const state = getState();
            const unitId = element?.dataset?.unitId || '';
            if (state?.deployment?.active && unitId) {
                const res = removeUnitDuringDeployment(state, unitId);
                if (!res.ok) toast('warning', res.error || 'Could not remove that enemy.');
                else {
                    persist(state);
                    render();
                }
            }
            break;
        }
        case 'deploy-boss': {
            const state = getState();
            const unitId = element?.dataset?.unitId || '';
            if (state?.deployment?.active && unitId) {
                const res = toggleUnitBossDuringDeployment(state, unitId);
                if (!res.ok) toast('warning', res.error || 'Could not toggle Boss status.');
                else {
                    persist(state);
                    render();
                }
            }
            break;
        }
        case 'use-fallback': {
            const state = getState();
            if (state?.preparing?.active) {
                if (ui.abortController) {
                    ui.abortController.abort();
                    ui.abortController = null;
                }
                cancelArchitectPreparation();
                const settings = getSettings();
                const options = state.preparing.options || {};
                let context = null;
                const warnings = [];
                try {
                    context = collectStartContext(settings, options);
                } catch (error) {
                    warnings.push(`Could not read the current scene: ${error?.message || error}`);
                }
                if (context && hasPendingSkillIntents(context)) {
                    warnings.push('Some abilities are still being classified; they remain safe utility abilities until the next encounter.');
                }
                if (context && hasPendingPassiveRecipes(context)) {
                    warnings.push('Passive abilities could not be compiled while the narrator was generating; click a pending passive to retry.');
                }
                void finalizePreparedEncounter(state, settings, options, {
                    context,
                    warnings,
                    error: 'The local roster was used instead of the encounter architect.',
                });
                if (context) scheduleIdlePassiveCompile(context, state.id, state.chatId || getActiveChatId());
            }
            break;
        }
        case 'end-turn':
            handleEndTurn();
            break;
        case 'retreat':
            handleRetreat();
            break;
        case 'toggle-observe':
            handleToggleObserve();
            break;
        case 'toggle-observer-ai':
            handleToggleObserverAi();
            break;
        case 'surrender':
            handleSurrender();
            break;
        case 'surrender-self':
            handleSurrenderSelf();
            break;
        case 'surrender-party':
            handleSurrenderParty();
            break;
        case 'surrender-cancel':
            handleSurrenderCancel();
            break;
        case 'switch-sides':
            handleSwitchSides();
            break;
        case 'resume-agent': {
            const state = getState();
            if (state) void runEnemyTurnForState(state);
            break;
        }
        case 'abort-agent':
            abortAgent();
            break;
        case 'mode-move':
            handleMode('move');
            break;
        case 'dash': {
            const ok = applyPlayerAction({ type: 'dash', unitId: buildTacticalView(getState()).selectedUnitId });
            if (ok && getState()?.status === 'active') {
                ui.view.mode = 'move';
                render();
            }
            break;
        }
        case 'mode-stabilize':
            handleMode('stabilize');
            break;
        case 'mode-attack':
            handleMode('attack');
            break;
        case 'mode-skill':
            handleMode('skill');
            break;
        case 'mode-item':
            handleMode('item');
            break;
        case 'defend':
            applyPlayerAction({ type: 'defend', unitId: buildTacticalView(getState()).selectedUnitId });
            break;
        case 'wait':
            applyPlayerAction(
                { type: 'wait', unitId: buildTacticalView(getState()).selectedUnitId },
                { autoEndUnit: getState()?.turnStyle === 'initiative' },
            );
            break;
        case 'flee':
            applyPlayerAction(
                { type: 'flee', unitId: buildTacticalView(getState()).selectedUnitId },
                { autoEndUnit: getState()?.turnStyle === 'initiative' },
            );
            break;
        case 'select-skill':
            handleSelectSkill(element?.dataset?.tcSkillId || '');
            break;
        case 'select-item':
            handleSelectItem(element?.dataset?.tcItemId || '');
            break;
        case 'resolve-passive':
            void handleResolvePassive(element);
            break;
        case 'continue-narration': {
            const current = getState();
            if (current?.finalization?.finalizing) {
                const since = Number(current.finalization.finalizingStartedAt) || 0;
                if (!since || Date.now() - since < 90000) {
                    toast('info', 'Updating the State Tracker with the final combat state…');
                    break;
                }
                current.finalization = { ...(current.finalization || {}), finalizing: false, waitingForNarration: false };
                finalizeIfEnded(current, getSettings());
                break;
            }
            cancelAutoNarrate();
            closeBoard();
            void continueToNarration(getSettings()).then(ok => {
                if (!ok) toast('info', 'The result is queued. Send your next message to continue the story.');
            });
            break;
        }
        case 'dismiss-result':
            cancelAutoNarrate();
            ui.view.dismissResult = true;
            render();
            break;
        case 'new-encounter':
            cancelAutoNarrate();
            ui.view.dismissResult = false;
            void startEncounterFlow();
            break;
        default:
            break;
    }
}

function onOverlayClick(event) {
    if (event.target === ui.overlay) {
        closeBoard();
        return;
    }
    const actionEl = event.target.closest?.('[data-tc-action]');
    if (actionEl && ui.overlay?.contains(actionEl)) {
        event.preventDefault();
        handleOverlayAction(actionEl.dataset.tcAction, actionEl);
        return;
    }
    const unitEl = event.target.closest?.('[data-tc-select-unit]');
    if (unitEl && ui.overlay?.contains(unitEl)) {
        event.preventDefault();
        selectUnit(unitEl.dataset.tcSelectUnit);
        return;
    }
    const cellEl = event.target.closest?.('[data-tc-cell]');
    if (cellEl && ui.overlay?.contains(cellEl)) {
        event.preventDefault();
        const [x, y] = String(cellEl.dataset.tcCell || '').split(',').map(Number);
        if (Number.isFinite(x) && Number.isFinite(y)) handleCellClick(x, y);
    }
}

function cellFromEvent(event) {
    const cell = event.target?.closest?.('[data-tc-cell]');
    return cell && ui.overlay?.contains(cell) ? cell : null;
}

function onOverlayPointerMove(event) {
    if (!ui.overlayOpen) return;
    const cell = cellFromEvent(event);
    if (!cell) {
        if (ui.hoverKey) clearAoePreview();
        return;
    }
    const [x, y] = String(cell.dataset.tcCell || '').split(',').map(Number);
    if (Number.isFinite(x) && Number.isFinite(y)) scheduleAoePreview(x, y);
}

function onOverlayPointerLeave() {
    if (ui.hoverKey) clearAoePreview();
}

function onOverlayFocusIn(event) {
    const cell = cellFromEvent(event);
    if (!cell) return;
    const [x, y] = String(cell.dataset.tcCell || '').split(',').map(Number);
    if (Number.isFinite(x) && Number.isFinite(y)) scheduleAoePreview(x, y);
}

function onOverlayFocusOut(event) {
    const next = event.relatedTarget?.closest?.('[data-tc-cell]');
    if (!next) clearAoePreview();
}

function onDocumentClick(event) {
    const trigger = event.target.closest?.('[data-tc-open-board], [data-tactical-open-board]');
    if (!trigger) return;
    event.preventDefault();
    openBoard();
}

function onKeydown(event) {
    if (event.key === 'Escape' && ui.overlayOpen) {
        event.preventDefault();
        closeBoard();
    }
}

/**
 * Install once after the runtime bridge is configured.
 */
export function installTacticalCombatUi() {
    if (ui.installed) return;
    ui.installed = true;
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onKeydown);
    document.addEventListener('rt_open_tactical_combat', openBoard);
    document.addEventListener('rt_combat_board_opening', (event) => {
        if (event?.detail?.board !== 'tactical' && ui.overlayOpen) closeBoard();
    });
}

/**
 * Called from CHAT_CHANGED. Aborts work for the departing chat and redraws the
 * board for the arriving chat (or shows the empty state).
 * @param {string} [chatId]
 */
export function onTacticalCombatChatChanged(chatId = getActiveChatId()) {
    if (ui.abortController) {
        ui.abortController.abort();
        ui.abortController = null;
    }
    ui.agentRunToken += 1;
    ui.starting = false;
    cancelAutoNarrate();
    cancelArchitectPreparation();
    setBusy(false);
    resetViewSelection();
    ui.centerNextRender = true;
    const arrived = chatId ? getEncounterForChat(chatId, getSettings()) : null;
    if (arrived?.preparing?.active) {
        scheduleDeferredEncounterArchitect(arrived, getSettings(), arrived.preparing.options || {});
    } else if (arrived?.opening?.requiresAgent && !arrived.opening?.resolving) {
        scheduleOpeningResolution(arrived, getSettings(), arrived.preparing?.options || {});
    } else if (arrived && arrived.status !== 'active') {
        if (arrived.finalization?.narrationQueued) requeueCombatOutcomeIfMissing(arrived, getSettings());
        else finalizeIfEnded(arrived, getSettings());
    }
    notifySettings();
    if (ui.overlayOpen) render();
}

/**
 * Board entry point used by the settings tab and the tracker header button.
 */
export function openTacticalCombatBoard() {
    openBoard();
}

/**
 * Settings-tab "Start encounter" entry point.
 * @param {{ title?: string, location?: string, description?: string, reason?: string, silentNew?: boolean }} [options]
 */
export function startTacticalCombatFlow(options = {}) {
    return startEncounterFlow(options);
}

/**
 * Narrator function-tool entry point. Opens/focuses the board, starts or resumes
 * the encounter, and returns a short status message for the model.
 * @param {{ title?: string, location?: string, description?: string, reason?: string }} [args]
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
export async function startTacticalCombatFromNarrator(args = {}, options = {}) {
    const settings = getSettings();
    if (!isTacticalCombatMode(settings)) {
        return {
            ok: false,
            message: 'Tactical Combat is not selected. Ask the player to choose it in Settings → Combat.',
        };
    }
    const result = await startEncounterFlow({
        title: args.title,
        location: args.location,
        description: args.description,
        reason: args.reason,
        openingAction: args.openingAction,
        openingTarget: args.openingTarget,
        openingSkill: args.openingSkill,
        surprise: args.surprise,
        enemyNames: args.enemyNames,
        rosterLocked: args.rosterLocked,
        engagementRange: args.engagementRange,
        pcParticipation: args.pcParticipation,
        silentNew: true,
        source: options.source || settings.tacticalCombatEncounterSource || 'auto',
        fromNarrator: true,
    });
    if (!result.ok) {
        return {
            ok: false,
            message: result.error || (result.cancelled ? 'Encounter start was cancelled.' : 'Could not start the tactical encounter.'),
        };
    }
    openBoard();
    const state = result.state || getState();
    if (result.alreadyActive) {
        return { ok: true, message: `A tactical encounter is already active (${state?.title || 'encounter'}); the board is open.` };
    }
    const deploymentHint = state?.deployment?.active
        ? ' Deploy the party in the highlighted lane, then press Start battle.'
        : '';
    if (state?.preparing?.active) {
        return {
            ok: true,
            message: `Tactical encounter preparation started: ${state?.title || 'encounter'}. The encounter architect is designing the opposition from the current scene; the board will open for deployment when the roster is ready.`,
        };
    }
    return {
        ok: true,
        message: `Tactical encounter ${state?.status === 'active' ? 'started' : (state?.outcome?.label || 'prepared')}: ${state?.title || 'encounter'}. The board is open.${deploymentHint} Resolve the fight on the grid and the result will return to narration when it ends.`,
    };
}

/**
 * Settings-tab / board stop button.
 */
export function stopTacticalCombatAgent() {
    abortAgent();
}

/** True while an encounter/agent request is in flight. */
export function isTacticalCombatBusy() {
    return !!ui.view.busy || !!ui.starting;
}

/**
 * Re-render after a relevant setting changes (e.g. coordinates on/off).
 */
export function refreshTacticalCombatUi() {
    if (ui.overlayOpen) render();
}

/**
 * Start a fresh encounter for the current chat, discarding the saved board.
 */
export function resetTacticalCombatEncounter() {
    const chatId = getActiveChatId();
    if (!chatId) return;
    const settings = getSettings();
    const existing = getEncounterForChat(chatId, settings);
    cancelAutoNarrate();
    if (ui.abortController) {
        ui.abortController.abort();
        ui.abortController = null;
    }
    ui.agentRunToken += 1;
    cancelArchitectPreparation();
    // Remove the board-owned COMBAT block and narration handoff so clearing the
    // board cannot leave a stale encounter in the prompt.
    if (existing) clearStaleCombatMemo(existing, settings);
    clearPendingNarration(settings, { chatId });
    removeEncounterForChat(chatId, settings);
    resetViewSelection();
    setBusy(false);
    notifySettings();
    if (ui.overlayOpen) render();
}
