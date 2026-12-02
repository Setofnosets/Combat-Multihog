/**
 * tactical-combat-markup.js — pure HTML builders for the tactical board.
 *
 * No DOM access: the UI controller sets `innerHTML` and uses event delegation.
 * Keeping markup pure makes it testable in Node and easy to preview offline.
 */

import {
    TC_ACTION_TYPES,
    TC_ENEMY_TIERS,
    TC_PACING_PRESETS,
    TC_SIDE_COLORS,
    TC_SIDE_LABELS,
    TC_TERRAIN,
    TC_TERRAIN_KEYS,
    TC_TURN_STYLES,
    describeArea,
    getCombatPacingConfig,
    inferEnemyTierFromStats,
    normalizeEnemyTier,
} from './tactical-combat-constants.js';
import {
    baseSlotUnitId,
    getEncounterShapeMeta,
    getUnitMovementBudget,
    isBossExtraSlot,
    isUnitAiControlled,
} from './tactical-combat-engine.js';
import { describeResource, hasUses } from './tactical-combat-resources.js';
import { describePassiveTrigger, isPassiveFlavourOnly, isPassiveRecipePending } from './tactical-combat-passives.js';
import { formatStatusCondition } from './tactical-combat-status.js';

export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function pct(value, max) {
    const n = Number(value) || 0;
    const m = Number(max) || 1;
    return Math.max(0, Math.min(100, Math.round((n / m) * 100)));
}

export function formatRosterSourceLabel(source) {
    const key = String(source || '').trim().toLowerCase();
    if (key === 'existing' || key === 'combat' || key === '[combat]') return '[COMBAT]';
    if (key === 'agent' || key === 'architect') return 'Architect';
    if (key === 'lorebook') return 'Lorebook';
    if (key === 'dungeon' || key === 'dungeon_reality') return 'Dungeon';
    if (key === 'memo') return 'Memo';
    return 'Local';
}

export function renderEncounterShapePill(state) {
    if (!state || !Array.isArray(state.units) || !state.units.length) return '';
    const meta = getEncounterShapeMeta(state);
    const sourceRaw = state.meta?.rosterSource || state.rosterSource || meta.source || 'local';
    const sourceLabel = formatRosterSourceLabel(sourceRaw);
    const roleLabel = meta.isBossFight
        ? (meta.highestTier === 'legendary' ? 'Legendary' : 'Boss')
        : (meta.tierLabel || 'Standard');
    const pacing = meta.pacingPreset && meta.pacingPreset !== 'standard'
        ? (TC_PACING_PRESETS[meta.pacingPreset]?.label || meta.pacingPreset)
        : '';
    const parts = [meta.ratioLabel, roleLabel, sourceLabel];
    if (pacing) parts.push(pacing);
    const text = parts.join(' · ');
    const title = `Encounter shape: ${meta.playerCount} party vs ${meta.enemyCount} enemies · Highest tier: ${meta.tierLabel} · Source: ${sourceLabel} · Pacing: ${TC_PACING_PRESETS[meta.pacingPreset]?.label || 'Standard'}`;
    return `<span class="rt-tc-shape-pill" title="${escapeHtml(title)}">${escapeHtml(text)}</span>`;
}

export function collectActiveTelegraphs(state) {
    const list = [];
    const seen = new Set();
    const pushUnique = (telegraph, fallbackCasterId = '', fallbackCasterName = '') => {
        if (!telegraph || typeof telegraph !== 'object' || telegraph.resolved) return;
        const casterId = String(telegraph.casterId || telegraph.unitId || fallbackCasterId || '');
        const caster = casterId
            ? (state?.units || []).find(unit => unit.id === casterId)
            : null;
        if (caster && (caster.defeated || caster.fled)) return;
        const name = String(telegraph.name || telegraph.label || 'Telegraphed Strike');
        const key = `${casterId}:${name.toLowerCase()}`;
        if (seen.has(key)) return;
        seen.add(key);
        list.push({
            ...telegraph,
            casterId,
            casterName: telegraph.casterName || fallbackCasterName || caster?.name || '',
        });
    };
    if (Array.isArray(state?.telegraphs)) {
        for (const telegraph of state.telegraphs) {
            pushUnique(telegraph);
        }
    }
    for (const unit of state?.units || []) {
        if (!unit || unit.defeated || unit.fled || !unit.bossMeta?.activeTelegraph) continue;
        pushUnique(unit.bossMeta.activeTelegraph, unit.id, unit.name);
    }
    return list;
}

export function renderTelegraphBanner(state) {
    const telegraphs = collectActiveTelegraphs(state);
    if (!telegraphs.length) return '';
    const items = telegraphs.map(telegraph => {
        const who = telegraph.casterName ? `${telegraph.casterName}: ` : '';
        const name = telegraph.name || 'Telegraphed Strike';
        const save = String(telegraph.save || 'ref').toUpperCase();
        const dc = Number(telegraph.saveDC) || 0;
        const zone = Array.isArray(telegraph.cells) && telegraph.cells.length
            ? `${telegraph.cells.length} danger tile${telegraph.cells.length === 1 ? '' : 's'}`
            : telegraph.row
                ? `${telegraph.row === 'back' ? 'Back Row' : 'Front Row'}`
                : Array.isArray(telegraph.targetIds) && telegraph.targetIds.length
                    ? `${telegraph.targetIds.length} marked target${telegraph.targetIds.length === 1 ? '' : 's'}`
                    : 'marked zone';
        const dcText = dc ? ` · ${save} DC ${dc}` : '';
        return `<span class="rt-tc-telegraph-item">⚠ <strong>${escapeHtml(`${who}${name}`)}</strong> (${escapeHtml(zone)}${escapeHtml(dcText)})</span>`;
    }).join('');
    return `<div class="rt-tc-telegraph-banner" role="alert">${items}</div>`;
}

export function renderUnitHudChips(unit, state = null) {
    if (!unit) return '';
    const chips = [];
    const apr = Array.isArray(unit.attacks) && unit.attacks.length
        ? unit.attacks.length
        : (Number(unit.apr) || 1);
    if (apr > 1) {
        chips.push(`<span class="rt-tc-chip rt-tc-apr-chip" title="${escapeHtml(`${apr} attacks per Attack action`)}">${apr} APR</span>`);
    }
    if (unit.isBoss || unit.bossMeta) {
        const maxLr = Math.max(0, Number(unit.bossMeta?.maxLegendaryResistances) || 0);
        const curLr = Math.max(0, Number(unit.bossMeta?.legendaryResistances) || 0);
        if (maxLr > 0) {
            const pips = `${'●'.repeat(Math.min(curLr, maxLr))}${'○'.repeat(Math.max(0, maxLr - curLr))}`;
            chips.push(`<span class="rt-tc-chip rt-tc-lr-pips" title="${escapeHtml(`Legendary Resistance: ${curLr}/${maxLr} remaining`)}">LR ${curLr}/${maxLr} ${pips}</span>`);
        }
        if (unit.bossMeta?.bloodiedTriggered) {
            chips.push('<span class="rt-tc-chip rt-tc-bloodied-badge" title="Phase 2 — Bloodied (50% HP triggered)">BLOODIED</span>');
        }
    }
    if (unit.downed && !unit.defeated && !unit.fled) {
        if (unit.stabilized) {
            chips.push('<span class="rt-tc-chip rt-tc-downed-pips is-stabilized" title="Downed but stabilized — no longer rolling death saves">STABILIZED</span>');
        } else {
            const pacing = getCombatPacingConfig(state?.rules?.pacingPreset);
            const maxFails = Math.max(1, Number(pacing.deathSaveMaxFails) || 3);
            const succ = Math.max(0, Math.min(3, Number(unit.deathSaves?.successes) || 0));
            const fail = Math.max(0, Math.min(maxFails, Number(unit.deathSaves?.failures) || 0));
            const succPips = `${'●'.repeat(succ)}${'○'.repeat(Math.max(0, 3 - succ))}`;
            const failPips = `${'●'.repeat(fail)}${'○'.repeat(Math.max(0, maxFails - fail))}`;
            chips.push(`<span class="rt-tc-chip rt-tc-chip-danger rt-tc-downed-pips" title="${escapeHtml(`Downed — Death Saves: ${succ}/3 successes, ${fail}/${maxFails} failures`)}">DOWNED ✓${succPips} / ✕${failPips}</span>`);
        }
    }
    if (Array.isArray(unit.immunities) && unit.immunities.length) {
        chips.push(`<span class="rt-tc-chip rt-tc-affinity-chip is-immune" title="Damage immunities (0×)">Immune: ${escapeHtml(unit.immunities.join(', '))}</span>`);
    }
    if (Array.isArray(unit.resistances) && unit.resistances.length) {
        chips.push(`<span class="rt-tc-chip rt-tc-affinity-chip is-resist" title="Damage resistances (0.5×)">Resist: ${escapeHtml(unit.resistances.join(', '))}</span>`);
    }
    if (Array.isArray(unit.vulnerabilities) && unit.vulnerabilities.length) {
        chips.push(`<span class="rt-tc-chip rt-tc-affinity-chip is-vulnerable" title="Damage vulnerabilities (2×)">Vuln: ${escapeHtml(unit.vulnerabilities.join(', '))}</span>`);
    }
    if (unit.side === 'enemy' && !unit.isBoss) {
        const moraleState = typeof unit.morale === 'object' && unit.morale
            ? String(unit.morale.status || unit.morale.label || '')
            : String(unit.morale || '');
        if (unit.routed || moraleState.toLowerCase() === 'routed' || unit.defeatCause === 'morale') {
            chips.push('<span class="rt-tc-chip rt-tc-chip-danger rt-tc-morale-chip" title="Enemy morale broken">Routed</span>');
        } else if (moraleState) {
            chips.push(`<span class="rt-tc-chip rt-tc-morale-chip" title="Enemy morale state">Morale: ${escapeHtml(moraleState)}</span>`);
        } else if (Number(unit.moraleCheckedRound) > 0 && !unit.defeated && !unit.fled) {
            chips.push(`<span class="rt-tc-chip rt-tc-morale-chip" title="${escapeHtml(`Morale tested in Round ${unit.moraleCheckedRound}`)}">Morale: Shaken</span>`);
        }
    }
    return chips.join('');
}

function phaseLabel(state) {
    if (state.status !== 'active') return state.outcome?.label || 'Combat ended';
    if (state.turnStyle === 'phase') return state.phase === 'enemy' ? 'Enemy Phase' : 'Player Phase';
    const slotId = state.initiativeOrder?.[state.turnIndex];
    const active = state.units.find(unit => unit.id === baseSlotUnitId(slotId));
    if (!active) return 'Initiative';
    return isBossExtraSlot(slotId) ? `${active.name}'s Turn (⚡ Extra)` : `${active.name}'s Turn`;
}

function turnStyleLabel(state) {
    return state.turnStyle === 'initiative' ? 'Initiative' : 'Phased';
}

function unitClass(unit) {
    return [unit.classLabel, unit.level ? `Lv ${unit.level}` : ''].filter(Boolean).join(' · ');
}

function statusChips(unit) {
    let hasDefendingStatus = false;
    const chips = (unit.statuses || []).map(status => {
        if (status?.id === 'defending') {
            hasDefendingStatus = true;
            return '<span class="rt-tc-chip rt-tc-chip-status" title="Incoming attacks suffer Disadvantage; +2 Reflex saves until next turn.">Defending (Disadv vs attacks, +2 Ref)</span>';
        }
        const label = formatStatusCondition(status);
        return `<span class="rt-tc-chip rt-tc-chip-status">${escapeHtml(label)}</span>`;
    });
    if (unit.defending && !hasDefendingStatus) {
        chips.push('<span class="rt-tc-chip rt-tc-chip-status" title="Incoming attacks suffer Disadvantage; +2 Reflex saves until next turn.">Defending (Disadv vs attacks, +2 Ref)</span>');
    }
    return chips.join('');
}

function actionEnabled(catalog, type) {
    return (catalog || []).some(entry => entry.type === type && entry.enabled !== false);
}

function renderHeader(state, view) {
    const status = state.status !== 'active'
        ? `<span class="rt-tc-outcome-pill rt-tc-outcome-${escapeHtml(state.status)}">${escapeHtml(state.outcome?.label || 'Ended')}</span>`
        : '';
    const shapePill = renderEncounterShapePill(state);
    const busy = view.busy
        ? `<span class="rt-tc-busy-pill"><i class="rt-tc-spinner" aria-hidden="true"></i> ${escapeHtml(view.busyLabel || 'Combat agent thinking…')}</span>`
        : '';
    return `<header class="rt-tc-header">
        <div class="rt-tc-title-wrap">
            <div class="rt-tc-kicker">Tactical Combat ${shapePill} ${status}</div>
            <h2 class="rt-tc-title">${escapeHtml(state.title)}</h2>
            <div class="rt-tc-meta">
                <span>Round ${Number(state.round) || 1}</span>
                <span class="rt-tc-dot">·</span>
                <span>${escapeHtml(phaseLabel(state))}</span>
                <span class="rt-tc-dot">·</span>
                <span>${escapeHtml(turnStyleLabel(state))}</span>
                ${state.location ? `<span class="rt-tc-dot">·</span><span class="rt-tc-location">${escapeHtml(state.location)}</span>` : ''}
            </div>
            ${busy}
        </div>
        <div class="rt-tc-header-actions">
            <button type="button" class="rt-tc-icon-btn" data-tc-action="export" title="Download game state JSON" aria-label="Download game state JSON">⤓</button>
            <button type="button" class="rt-tc-icon-btn" data-tc-action="settings" title="Tactical Combat settings" aria-label="Open Tactical Combat settings">⚙</button>
            <button type="button" class="rt-tc-icon-btn rt-tc-close" data-tc-action="close" title="Close board" aria-label="Close combat board">✕</button>
        </div>
    </header>`;
}

function renderInitiativeRail(state) {
    if (state.deployment?.active) return '';
    const order = Array.isArray(state.initiativeOrder) && state.initiativeOrder.length
        ? state.initiativeOrder
        : state.units.map(unit => unit.id);
    const activeSlot = state.initiativeOrder?.[state.turnIndex];
    const items = order.map(slotId => {
        const extra = isBossExtraSlot(slotId);
        const unitId = baseSlotUnitId(slotId);
        const unit = state.units.find(candidate => candidate.id === unitId);
        if (!unit || unit.observing) return '';
        const active = state.turnStyle === 'initiative' && activeSlot === slotId && state.status === 'active';
        const score = extra ? Math.floor((Number(unit.initiative) || 0) / 2) : (Number(unit.initiative) || 0);
        const classes = [
            'rt-tc-init-item',
            `rt-tc-side-${unit.side}`,
            extra ? 'is-boss-extra' : '',
            active ? 'is-active' : '',
            unit.defeated ? 'is-defeated' : '',
            unit.fled ? 'is-fled' : '',
            unit.downed ? 'is-downed' : '',
            unit.surrendered ? 'is-surrendered' : '',
        ].filter(Boolean).join(' ');
        const title = extra
            ? `${unit.name} (Boss Extra Activation) — initiative ${score}`
            : `${unit.name} — initiative ${score}`;
        return `<button type="button" class="${classes}" data-tc-select-unit="${escapeHtml(unit.id)}" title="${escapeHtml(title)}">
            <span class="rt-tc-init-dot" style="--tc-unit:${escapeHtml(unit.color || TC_SIDE_COLORS[unit.side])}"></span>
            <span class="rt-tc-init-name">${escapeHtml(unit.name)}</span>
            ${extra ? '<span class="rt-tc-init-extra">⚡ Extra</span>' : ''}
            <span class="rt-tc-init-score">${score}</span>
        </button>`;
    }).join('');
    return `<div class="rt-tc-initiative" aria-label="Initiative order">${items}</div>`;
}

function buildTelegraphCellSet(state) {
    const set = new Set();
    for (const telegraph of collectActiveTelegraphs(state)) {
        for (const cell of telegraph.cells || []) {
            if (cell && Number.isFinite(Number(cell.x)) && Number.isFinite(Number(cell.y))) {
                set.add(`${Number(cell.x)},${Number(cell.y)}`);
            }
        }
    }
    return set;
}

export function buildCellMarkup(state, unit, x, y, view = {}, corpse = null) {
    const terrainId = state.terrain?.[y]?.[x] || 'floor';
    const terrain = TC_TERRAIN[terrainId] || TC_TERRAIN.floor;
    const key = `${x},${y}`;
    const reachable = view.reachableCells instanceof Set ? view.reachableCells.has(key) : Array.isArray(view.reachableCells) && view.reachableCells.includes(key);
    const target = view.targetCells instanceof Set ? view.targetCells.has(key) : Array.isArray(view.targetCells) && view.targetCells.includes(key);
    const supportTarget = view.supportTargets instanceof Set
        ? view.supportTargets.has(key)
        : Array.isArray(view.supportTargets) && view.supportTargets.includes(key);
    const inRange = view.rangeCells instanceof Set ? view.rangeCells.has(key) : Array.isArray(view.rangeCells) && view.rangeCells.includes(key);
    const telegraphSet = view.telegraphCells instanceof Set
        ? view.telegraphCells
        : (Array.isArray(view.telegraphCells) ? new Set(view.telegraphCells) : buildTelegraphCellSet(state));
    const isTelegraphed = telegraphSet.has(key);
    const preview = view.aoePreview || null;
    const inArea = preview?.cells instanceof Set ? preview.cells.has(key) : false;
    const areaTarget = preview?.targetCells instanceof Set ? preview.targetCells.has(key) : false;
    const areaHeal = areaTarget && preview?.kind === 'support';
    const areaBlocked = preview?.blockedCells instanceof Set ? preview.blockedCells.has(key) : false;
    const areaWarning = preview?.warningCells instanceof Set ? preview.warningCells.has(key) : false;
    const areaAnchor = preview?.anchor && Number(preview.anchor.x) === x && Number(preview.anchor.y) === y;
    // A defeated combatant is scenery, not an occupant. Callers may still pass
    // one as `unit`, so normalize it into the corpse slot defensively.
    const liveUnit = unit && !unit.defeated && !unit.fled ? unit : null;
    const corpseUnit = corpse || (unit?.defeated ? unit : null);
    const occupied = !!liveUnit;
    const hasCorpse = !occupied && !!corpseUnit;
    const selected = occupied && view.selectedUnitId === liveUnit.id;
    const active = occupied && view.activeUnitId === liveUnit.id;
    const classes = [
        'rt-tc-cell',
        `rt-tc-terrain-${terrain.id}`,
        occupied ? 'is-occupied' : '',
        hasCorpse ? 'has-corpse' : '',
        reachable ? 'is-reachable' : '',
        supportTarget ? 'is-support-target' : (target ? 'is-target' : ''),
        inRange ? 'is-in-range' : '',
        isTelegraphed ? 'rt-tc-telegraph-cell' : '',
        inArea ? 'is-area-preview' : '',
        areaHeal ? 'is-area-heal' : (areaTarget ? 'is-area-hit' : ''),
        areaBlocked ? 'is-area-blocked' : '',
        areaWarning ? 'is-area-warning' : '',
        areaAnchor ? 'is-area-anchor' : '',
        selected ? 'is-selected' : '',
        active ? 'is-active' : '',
        view.showCoords ? 'has-coords' : '',
    ].filter(Boolean).join(' ');

    let content = `<span class="rt-tc-terrain-glyph" aria-hidden="true">${escapeHtml(terrain.glyph)}</span>`;
    if (occupied) {
        const tokenClasses = [
            'rt-tc-token',
            `rt-tc-side-${liveUnit.side}`,
            liveUnit.downed ? 'is-downed' : '',
            liveUnit.observing ? 'is-observing' : '',
            liveUnit.surrendered ? 'is-surrendered' : '',
            liveUnit.isBoss ? 'is-boss' : '',
            selected ? 'is-selected' : '',
            active ? 'is-active' : '',
        ].filter(Boolean).join(' ');
        const hpWidth = pct(liveUnit.hp, liveUnit.maxHp);
        const wpWidth = liveUnit.maxWillpower ? pct(liveUnit.willpower, liveUnit.maxWillpower) : 0;
        const statusTag = liveUnit.observing ? ' [Observer]' : liveUnit.surrendered ? ' [Surrendered]' : liveUnit.downed ? ' [Downed]' : '';
        const tokenTitle = `${liveUnit.name}${liveUnit.classLabel ? ` (${liveUnit.classLabel})` : ''}${statusTag} — ${liveUnit.hp}/${liveUnit.maxHp} HP${liveUnit.maxWillpower ? `, ${liveUnit.willpower}/${liveUnit.maxWillpower} Willpower` : ''}, AC ${liveUnit.ac}`;
        content += `<span class="${tokenClasses}" style="--tc-unit:${escapeHtml(liveUnit.color || TC_SIDE_COLORS[liveUnit.side])}" data-tc-select-unit="${escapeHtml(liveUnit.id)}" title="${escapeHtml(tokenTitle)}">
            <span class="rt-tc-token-glyph">${escapeHtml(liveUnit.glyph || liveUnit.name.slice(0, 2).toUpperCase())}</span>
            <span class="rt-tc-token-hp" aria-hidden="true"><i style="width:${hpWidth}%"></i></span>
            ${liveUnit.maxWillpower ? `<span class="rt-tc-token-wp" aria-hidden="true"><i style="width:${wpWidth}%"></i></span>` : ''}
            ${(liveUnit.statuses || []).length ? `<span class="rt-tc-token-status" aria-hidden="true">●</span>` : ''}
        </span>`;
    } else if (hasCorpse) {
        const broken = corpseUnit.defeatCause === 'willpower';
        const surrendered = corpseUnit.surrendered || corpseUnit.defeatCause === 'surrender';
        const corpseTitle = `${corpseUnit.name}${corpseUnit.classLabel ? ` (${corpseUnit.classLabel})` : ''} — ${surrendered ? 'surrendered' : broken ? 'Willpower broken' : 'defeated'}`;
        content += `<span class="${broken ? 'rt-tc-broken' : 'rt-tc-corpse'}" title="${escapeHtml(corpseTitle)}" aria-hidden="true">${surrendered ? '⚑' : broken ? 'z' : '✕'}</span>`;
    }
    const coord = view.showCoords ? `<span class="rt-tc-coords">${x},${y}</span>` : '';
    const label = `${terrain.label} at ${x},${y}${occupied ? `; ${liveUnit.name}${liveUnit.observing ? ' (observer)' : ''}` : hasCorpse ? `; ${corpseUnit.surrendered ? 'surrendered' : 'defeated'} ${corpseUnit.name}` : ''}${reachable ? '; reachable' : ''}${supportTarget ? '; support target' : target ? '; targetable' : ''}${inRange ? '; in ability range' : ''}${isTelegraphed ? '; telegraphed strike danger' : ''}${inArea ? '; area preview' : ''}${areaTarget ? '; area target' : ''}${areaBlocked ? '; blocked' : ''}`;
    return `<button type="button" class="${classes}" data-tc-cell="${key}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}" style="--tc-terrain:${terrain.color};--tc-terrain-fg:${terrain.textColor}">${content}${coord}</button>`;
}

function renderGrid(state, view) {
    const liveByCell = new Map();
    const corpseByCell = new Map();
    for (const unit of state.units) {
        if (unit.fled) continue;
        const key = `${unit.x},${unit.y}`;
        if (unit.defeated) corpseByCell.set(key, unit);
        else liveByCell.set(key, unit);
    }
    const telegraphCells = buildTelegraphCellSet(state);
    const gridView = { ...view, telegraphCells };
    const cells = [];
    for (let y = 0; y < state.grid.rows; y += 1) {
        for (let x = 0; x < state.grid.cols; x += 1) {
            const key = `${x},${y}`;
            cells.push(buildCellMarkup(state, liveByCell.get(key) || null, x, y, gridView, corpseByCell.get(key) || null));
        }
    }
    const hint = view.aoePreview?.hint || view.targetHint || '';
    const telegraphBanner = renderTelegraphBanner(state);
    return `${telegraphBanner}
        <div class="rt-tc-target-hint" id="rt-tc-target-hint" data-default-hint="${escapeHtml(hint)}" aria-live="polite">${escapeHtml(hint)}</div>
        <div class="rt-tc-grid-wrap">
        <div class="rt-tc-grid" role="grid" aria-label="Combat grid ${state.grid.cols} by ${state.grid.rows}" style="--tc-cols:${state.grid.cols};--tc-rows:${state.grid.rows}">
            ${cells.join('')}
        </div>
    </div>`;
}

function renderLegend(state, view = {}) {
    const theme = state.terrainTheme ? state.terrainTheme[0].toUpperCase() + state.terrainTheme.slice(1) : 'Battlefield';
    const items = TC_TERRAIN_KEYS.map(id => {
        const terrain = TC_TERRAIN[id];
        return `<span class="rt-tc-legend-item" title="${escapeHtml(terrain.description)}">
            <i style="background:${terrain.color};color:${terrain.textColor}">${escapeHtml(terrain.glyph)}</i>
            <span>${escapeHtml(terrain.label)}</span>
        </span>`;
    }).join('');
    return `<details class="rt-tc-legend" ${view.compact ? '' : 'open'}>
        <summary>Terrain key <span class="rt-tc-legend-theme">${escapeHtml(theme)}</span></summary>
        <div class="rt-tc-legend-grid">${items}</div>
    </details>`;
}

export function renderActionPreview(view) {
    const preview = view.actionPreview;
    if (!preview) return '';
    const chip = preview.special
        ? '<span class="rt-tc-preview-chip">special · resolver</span>'
        : '';
    const description = preview.description
        ? `<p class="rt-tc-preview-desc">${escapeHtml(preview.description)}</p>`
        : '';
    const lines = (preview.lines || [])
        .map(line => `<li>${escapeHtml(line)}</li>`)
        .join('');
    const className = view.actionPreviewClass || 'rt-tc-action-preview';
    return `<div class="${className}" aria-live="polite">
        <div class="rt-tc-preview-head"><b>${escapeHtml(preview.title)}</b>${chip}</div>
        ${description}
        ${lines ? `<ul class="rt-tc-preview-lines">${lines}</ul>` : ''}
    </div>`;
}

function renderDeploymentRoster(state, view) {
    if (state.status !== 'active' || !state.deployment?.active) return '';
    const enemies = (state.units || []).filter(unit => unit.side === 'enemy' && !unit.defeated && !unit.fled);
    const fallbackSource = state.meta?.rosterSource || state.rosterSource || state.encounterSource || 'local';
    const rows = enemies.map(enemy => {
        const tierKey = normalizeEnemyTier(enemy.tier) || inferEnemyTierFromStats(enemy);
        const tierLabel = TC_ENEMY_TIERS[tierKey]?.label || 'Soldier';
        const sourceLabel = formatRosterSourceLabel(enemy.source || fallbackSource);
        const bossLabel = enemy.isBoss ? '★ Boss' : 'Boss';
        return `<div class="rt-tc-deploy-row" data-unit-id="${escapeHtml(enemy.id)}">
            <div class="rt-tc-deploy-info">
                <strong class="rt-tc-deploy-name">${escapeHtml(enemy.name)}</strong>
                <span class="rt-tc-source-badge">${escapeHtml(sourceLabel)}</span>
                <span class="rt-tc-chip">${escapeHtml(tierLabel)}</span>
                <span class="rt-tc-deploy-stats">HP ${Number(enemy.hp)}/${Number(enemy.maxHp)} · AC ${Number(enemy.ac)}</span>
            </div>
            <div class="rt-tc-deploy-controls">
                <button type="button" class="rt-tc-mini-btn ${enemy.isBoss ? 'is-active' : ''}" data-tc-action="deploy-boss" data-unit-id="${escapeHtml(enemy.id)}" title="${enemy.isBoss ? 'Remove Boss mechanics' : 'Mark as Boss'}" ${view.busy ? 'disabled' : ''}>${bossLabel}</button>
                <button type="button" class="rt-tc-mini-btn rt-tc-mini-danger" data-tc-action="deploy-remove" data-unit-id="${escapeHtml(enemy.id)}" title="Remove enemy from pre-battle roster" ${enemies.length <= 1 || view.busy ? 'disabled' : ''}>Remove</button>
            </div>
        </div>`;
    }).join('');
    return `<section class="rt-tc-deploy-roster" aria-label="Pre-battle enemy roster review">
        <div class="rt-tc-subtitle">Enemy roster review <span>(${enemies.length})</span></div>
        <div class="rt-tc-deploy-list">${rows || '<div class="rt-tc-log-empty">No enemies in roster.</div>'}</div>
    </section>`;
}

function renderUnitCard(state, view) {
    const unit = state.units.find(candidate => candidate.id === view.selectedUnitId && !candidate.defeated && !candidate.fled)
        || state.units.find(candidate => candidate.id === view.activeUnitId && !candidate.defeated && !candidate.fled)
        || state.units.find(candidate => candidate.side === 'player' && !candidate.defeated && !candidate.fled)
        || null;
    if (!unit) {
        return `<div class="rt-tc-unit-card is-empty"><div class="rt-tc-empty-title">No combatant selected</div><p>Start an encounter and select a unit on the board.</p></div>`;
    }
    const isPlayer = unit.side === 'player';
    const isAiControlled = isUnitAiControlled(state, unit);
    const isActiveTurn = state.turnStyle !== 'initiative' || view.activeUnitId === unit.id;
    const canAct = state.status === 'active' && !state.deployment?.active && state.phase === 'player' && isPlayer
        && !isAiControlled && !unit.observing && !unit.surrendered
        && isActiveTurn && !unit.defeated && !unit.fled && !unit.downed && !unit.doneForRound && !view.busy;
    const hpPct = pct(unit.hp, unit.maxHp);
    const wpPct = unit.maxWillpower ? pct(unit.willpower, unit.maxWillpower) : 0;
    const movementLeft = getUnitMovementBudget(unit);
    const movementTotal = (Number(unit.speed) || 0) + Math.max(0, Number(unit.dashBonus) || 0);
    const hasDownedAlly = (state.units || []).some(other =>
        other && other.id !== unit.id && (other.side === 'player' || other.side === 'ally')
        && other.downed && !other.stabilized && !other.defeated && !other.fled,
    );
    const skills = (unit.skills || []).filter(skill => !skill.passive && !skill.noncombat && !(skill.utility === true && skill.kind === 'special'));
    const utilities = (unit.skills || []).filter(skill => !skill.passive && !skill.noncombat && skill.utility === true && skill.kind === 'special');
    const passives = (unit.skills || []).filter(skill => skill.passive && !skill.noncombat);
    const allSkills = [...skills, ...utilities];
    const items = unit.items || [];
    const catalogEntry = type => (state.actionCatalog || []).find(entry => entry.type === type);
    const actionLabel = (type, fallback) => escapeHtml(catalogEntry(type)?.label || fallback);
    const actionTitle = (type, fallback) => escapeHtml(catalogEntry(type)?.description || fallback);
    const actionButtons = [];
    if (actionEnabled(state.actionCatalog, 'move')) {
        actionButtons.push(`<button type="button" class="rt-tc-action ${view.mode === 'move' ? 'is-armed' : ''}" data-tc-action="mode-move" title="${actionTitle('move', 'Move up to your remaining movement.')}" ${!canAct || movementLeft <= 0 ? 'disabled' : ''}><span class="rt-tc-action-icon">➜</span>${actionLabel('move', 'Move')} <small>${movementLeft}/${movementTotal}</small></button>`);
    }
    if (actionEnabled(state.actionCatalog, 'dash')) {
        actionButtons.push(`<button type="button" class="rt-tc-action" data-tc-action="dash" title="${actionTitle('dash', 'Spend your main action to double your movement budget this turn.')}" ${!canAct || unit.actionUsed ? 'disabled' : ''}><span class="rt-tc-action-icon">»</span>${actionLabel('dash', 'Dash')}</button>`);
    }
    if (actionEnabled(state.actionCatalog, 'attack')) {
        actionButtons.push(`<button type="button" class="rt-tc-action ${view.mode === 'attack' ? 'is-armed' : ''}" data-tc-action="mode-attack" title="${actionTitle('attack', 'Make one attack against a target in range.')}" ${!canAct || unit.actionUsed ? 'disabled' : ''}><span class="rt-tc-action-icon">⚔</span>${actionLabel('attack', 'Attack')}</button>`);
    }
    if (actionEnabled(state.actionCatalog, 'skill') && allSkills.length) {
        actionButtons.push(`<button type="button" class="rt-tc-action ${view.mode === 'skill' ? 'is-armed' : ''}" data-tc-action="mode-skill" title="${actionTitle('skill', 'Use a listed ability or spell.')}" ${!canAct ? 'disabled' : ''}><span class="rt-tc-action-icon">✦</span>${actionLabel('skill', 'Skill')}</button>`);
    }
    if (actionEnabled(state.actionCatalog, 'item') && items.length) {
        actionButtons.push(`<button type="button" class="rt-tc-action ${view.mode === 'item' ? 'is-armed' : ''}" data-tc-action="mode-item" title="${actionTitle('item', 'Use a consumable.')}" ${!canAct || unit.actionUsed ? 'disabled' : ''}><span class="rt-tc-action-icon">◉</span>${actionLabel('item', 'Item')}</button>`);
    }
    if (actionEnabled(state.actionCatalog, 'defend')) {
        actionButtons.push(`<button type="button" class="rt-tc-action" data-tc-action="defend" title="${actionTitle('defend', 'Impose Disadvantage on incoming attacks and gain +2 Reflex saves until your next turn.')}" ${!canAct || unit.actionUsed ? 'disabled' : ''}><span class="rt-tc-action-icon">◈</span>${actionLabel('defend', 'Defend')}</button>`);
    }
    if (actionEnabled(state.actionCatalog, 'stabilize') || hasDownedAlly) {
        actionButtons.push(`<button type="button" class="rt-tc-action ${view.mode === 'stabilize' ? 'is-armed' : ''}" data-tc-action="mode-stabilize" title="${actionTitle('stabilize', 'Stabilize an adjacent downed ally so they stop rolling death saves.')}" ${!canAct || unit.actionUsed || !hasDownedAlly ? 'disabled' : ''}><span class="rt-tc-action-icon">✚</span>${actionLabel('stabilize', 'Stabilize')}</button>`);
    }
    if (actionEnabled(state.actionCatalog, 'wait')) {
        actionButtons.push(`<button type="button" class="rt-tc-action" data-tc-action="wait" title="${actionTitle('wait', 'End this unit\'s turn.')}" ${!canAct ? 'disabled' : ''}><span class="rt-tc-action-icon">⏳</span>${actionLabel('wait', 'Wait')}</button>`);
    }
    if (actionEnabled(state.actionCatalog, 'flee')) {
        actionButtons.push(`<button type="button" class="rt-tc-action rt-tc-action-danger" data-tc-action="flee" title="${actionTitle('flee', 'Leave the battlefield.')}" ${!canAct ? 'disabled' : ''}><span class="rt-tc-action-icon">↩</span>${actionLabel('flee', 'Flee')}</button>`);
    }

    const renderSkillButtons = list => list.map(skill => {
        const areaLabel = skill.area ? describeArea(skill.area) : '';
        const resource = describeResource(skill, unit);
        const title = `${skill.description || skill.name}${areaLabel ? ` (${areaLabel}: affects every eligible unit in the burst.)` : ''}`;
        const utility = skill.utility === true;
        const meta = utility
            ? `UTILITY ${skill.range}c`
            : skill.kind === 'attack'
                ? `${skill.resource === 'willpower' ? 'WILLPOWER' : skill.resource === 'both' ? 'HP+WP' : 'ATK'} ${skill.range}c${skill.damage ? ` · ${skill.damage}` : ''}${skill.resource === 'both' && skill.willpowerDamage ? `+${skill.willpowerDamage}` : ''}`
                : skill.kind === 'heal'
                    ? `HEAL ${skill.range}c${skill.heal ? ` · ${skill.heal}` : ''}${skill.resource === 'willpower' ? ' · WP' : ''}`
                    : skill.kind === 'special' ? `SPECIAL ${skill.range}c` : `BUFF ${skill.range}c`;
        return `
            <button type="button" class="rt-tc-skill ${view.selectedSkillId === skill.id ? 'is-selected' : ''}" data-tc-action="select-skill" data-tc-skill-id="${escapeHtml(skill.id)}" title="${escapeHtml(title)}" ${!canAct || !hasUses(skill, unit) ? 'disabled' : ''}>
                <span class="rt-tc-skill-name">${escapeHtml(skill.name)}</span>
                <span class="rt-tc-skill-meta">${escapeHtml(`${meta}${areaLabel ? ` · ${areaLabel.toUpperCase()}` : ''}${skill.bonusAction ? ' · bonus' : ''}`)}</span>
                <span class="rt-tc-skill-uses">${escapeHtml(resource.label)}</span>
            </button>`;
    }).join('');
    const skillsPane = skills.length ? `<div class="rt-tc-subpane">
        <div class="rt-tc-subtitle">Skills & spells</div>
        <div class="rt-tc-skill-list">${renderSkillButtons(skills)}</div>
    </div>` : '';
    const utilityPane = utilities.length ? `<div class="rt-tc-subpane">
        <div class="rt-tc-subtitle">Utility</div>
        <div class="rt-tc-skill-list">${renderSkillButtons(utilities)}</div>
    </div>` : '';
    const skillList = skillsPane || utilityPane ? `${skillsPane}${utilityPane}` : '';

    const passiveList = passives.length ? `<div class="rt-tc-subpane">
        <div class="rt-tc-subtitle">Passives</div>
        <div class="rt-tc-skill-list">${passives.map(skill => {
            const flavour = isPassiveFlavourOnly(skill);
            const pending = isPassiveRecipePending(skill);
            if (pending) {
                const description = skill.description || skill.name;
                return `
            <button type="button" class="rt-tc-skill rt-tc-skill-passive is-pending" data-tc-action="resolve-passive" data-tc-unit-id="${escapeHtml(unit.id)}" data-tc-skill-id="${escapeHtml(skill.id)}" title="${escapeHtml(`${description} — click to compile this passive's recipe.`)}" ${state.status !== 'active' || view.busy ? 'disabled' : ''}>
                <span class="rt-tc-skill-name">${escapeHtml(skill.name)}</span>
                <span class="rt-tc-skill-meta">recipe pending · click to compile</span>
                <span class="rt-tc-skill-uses">PASSIVE</span>
            </button>`;
            }
            const trigger = describePassiveTrigger(skill.trigger);
            return `
            <div class="rt-tc-skill rt-tc-skill-passive" title="${escapeHtml(skill.description || skill.name)}">
                <span class="rt-tc-skill-name">${escapeHtml(skill.name)}</span>
                <span class="rt-tc-skill-meta">${escapeHtml(`${trigger}${flavour ? ' · flavour, no mechanical effect' : ''}`)}</span>
                <span class="rt-tc-skill-uses">PASSIVE</span>
            </div>`;
        }).join('')}</div>
    </div>` : '';

    const itemList = items.length ? `<div class="rt-tc-subpane">
        <div class="rt-tc-subtitle">Items</div>
        <div class="rt-tc-skill-list">${items.map(item => {
            const areaLabel = item.area ? describeArea(item.area) : '';
            const resource = describeResource(item, unit);
            return `
            <button type="button" class="rt-tc-skill" data-tc-action="select-item" data-tc-item-id="${escapeHtml(item.id)}" ${!canAct || !hasUses(item, unit) ? 'disabled' : ''}>
                <span class="rt-tc-skill-name">${escapeHtml(item.name)}</span>
                <span class="rt-tc-skill-meta">${escapeHtml(item.kind === 'heal' ? `HEAL ${item.amount || ''}` : item.kind === 'special' ? 'SPECIAL' : 'ITEM')}${areaLabel ? ` · ${areaLabel.toUpperCase()}` : ''}</span>
                <span class="rt-tc-skill-uses">${escapeHtml(resource.label)}</span>
            </button>`;
        }).join('')}</div>
    </div>` : '';

    const inventory = unit.inventory || [];
    const inventoryList = inventory.length ? `<details class="rt-tc-inventory">
        <summary>Inventory <span>${inventory.length} item${inventory.length === 1 ? '' : 's'}</span></summary>
        <div class="rt-tc-inventory-list">${inventory.map(entry => `
            <div class="rt-tc-inventory-entry">
                <div class="rt-tc-inventory-name">${escapeHtml(entry.name)}${entry.equipped ? ' <span class="rt-tc-inventory-equipped">E</span>' : ''}${entry.rarity ? ` <span class="rt-tc-inventory-rarity">${escapeHtml(entry.rarity)}</span>` : ''}</div>
                ${entry.description ? `<div class="rt-tc-inventory-desc">${escapeHtml(entry.description)}</div>` : ''}
            </div>`).join('')}</div>
    </details>` : '';

    const sideBadge = `<span class="rt-tc-side-badge rt-tc-side-${unit.side}">${escapeHtml(TC_SIDE_LABELS[unit.side] || unit.side)}</span>`;
    const dead = unit.surrendered
        ? '<span class="rt-tc-chip rt-tc-chip-danger">Surrendered</span>'
        : unit.defeated
            ? (unit.defeatCause === 'willpower'
                ? `<span class="rt-tc-chip rt-tc-chip-danger">${unit.incapacitated ? 'Incapacitated' : 'Willpower broken'}</span>`
                : '<span class="rt-tc-chip rt-tc-chip-danger">Defeated</span>')
            : unit.fled
                ? `<span class="rt-tc-chip">${unit.willpowerBroken ? 'Fled (Willpower)' : 'Fled'}</span>`
                : unit.willpowerBroken ? '<span class="rt-tc-chip rt-tc-chip-danger">Willpower broken</span>' : '';
    const observerChip = unit.observing ? '<span class="rt-tc-chip rt-tc-chip-wp" title="Non-combatant observer — skipped in turns and cannot be targeted">Observer</span>' : '';
    const aiAutoChip = isAiControlled && isPlayer && !unit.observing ? '<span class="rt-tc-chip" title="Controlled by AI while PC is observing">AI Auto</span>' : '';
    const sideChangeChip = unit.switchedSides
        ? '<span class="rt-tc-chip rt-tc-chip-wp">Switched Sides</span>'
        : unit.sideChanged ? '<span class="rt-tc-chip rt-tc-chip-wp">Changed sides</span>' : '';
    const transformChip = unit.transform ? '<span class="rt-tc-chip rt-tc-chip-wp">Transformed</span>' : '';
    const canEndUnit = state.status === 'active' && state.turnStyle === 'initiative' && state.phase === 'player'
        && view.activeUnitId === unit.id && isPlayer && !isAiControlled && !unit.observing && !unit.surrendered;
    const endUnit = canEndUnit
        ? `<button type="button" class="rt-tc-end-unit" data-tc-action="end-turn" ${view.busy ? 'disabled' : ''}>End ${escapeHtml(unit.name)}'s turn</button>`
        : '';

    return `<div class="rt-tc-unit-card rt-tc-side-${unit.side}">
        <div class="rt-tc-unit-head">
            <div>
                <div class="rt-tc-unit-name">${escapeHtml(unit.name)} ${sideBadge}</div>
                <div class="rt-tc-unit-class">${escapeHtml(unitClass(unit) || 'Combatant')}</div>
            </div>
            <div class="rt-tc-unit-vitals">
                <div class="rt-tc-unit-hp">${Number(unit.hp)}<span>/${Number(unit.maxHp)}</span></div>
                ${unit.maxWillpower ? `<div class="rt-tc-unit-wp">${Number(unit.willpower)}<span>/${Number(unit.maxWillpower)} WP</span></div>` : '<div class="rt-tc-unit-wp is-immune">Mindless</div>'}
            </div>
        </div>
        <div class="rt-tc-hpbar" aria-label="${Number(unit.hp)} of ${Number(unit.maxHp)} HP"><i style="width:${hpPct}%"></i></div>
        ${unit.maxWillpower ? `<div class="rt-tc-wpbar" aria-label="${Number(unit.willpower)} of ${Number(unit.maxWillpower)} Willpower"><i style="width:${wpPct}%"></i></div>` : ''}
        <div class="rt-tc-chip-row">
            <span class="rt-tc-chip">AC ${getEffectiveAcDisplay(state, unit)}</span>
            <span class="rt-tc-chip">ATK ${formatMod(getEffectiveAttackDisplay(state, unit))}</span>
            <span class="rt-tc-chip">MOV ${movementLeft}/${movementTotal}</span>
            <span class="rt-tc-chip">INIT ${Number(unit.initiative) || 0}</span>
            ${unit.maxWillpower ? `<span class="rt-tc-chip rt-tc-chip-wp">WP ${Number(unit.willpower)}/${Number(unit.maxWillpower)}</span>` : '<span class="rt-tc-chip">WP —</span>'}
            ${renderUnitHudChips(unit, state)}
            ${observerChip}
            ${aiAutoChip}
            ${dead}
            ${sideChangeChip}
            ${transformChip}
            ${statusChips(unit)}
        </div>
        <div class="rt-tc-resource-row">
            <span class="${unit.actionUsed ? 'is-used' : ''}">Action ${unit.actionUsed ? 'used' : 'ready'}</span>
            <span class="${unit.bonusUsed ? 'is-used' : ''}">Bonus ${unit.bonusUsed ? 'used' : 'ready'}</span>
            <span class="${unit.doneForRound ? 'is-used' : ''}">${unit.observing ? 'Observing' : unit.doneForRound ? 'Finished' : 'Acting'}</span>
        </div>
        ${isPlayer && state.status === 'active' && !state.deployment?.active ? `<div class="rt-tc-actions">${actionButtons.join('')}</div>` : ''}
        ${state.deployment?.active ? '<div class="rt-tc-hint">Deployment: select a player unit, then choose a highlighted cell in the left zone. Press Start battle when ready.</div>' : ''}
        ${!state.deployment?.active && view.mode === 'skill' ? '<div class="rt-tc-hint">Choose a skill, then a highlighted target.</div>' : ''}
        ${!state.deployment?.active && view.mode === 'item' ? '<div class="rt-tc-hint">Choose an item, then a highlighted ally.</div>' : ''}
        ${!state.deployment?.active && view.mode === 'attack' ? '<div class="rt-tc-hint">Choose a highlighted enemy to attack.</div>' : ''}
        ${!state.deployment?.active && view.mode === 'stabilize' ? '<div class="rt-tc-hint">Choose an adjacent downed ally to stabilize.</div>' : ''}
        ${!state.deployment?.active && view.mode === 'move' ? '<div class="rt-tc-hint">Choose a highlighted cell to move.</div>' : ''}
        ${renderActionPreview(view)}
        ${skillList}
        ${passiveList}
        ${itemList}
        ${inventoryList}
        ${endUnit}
    </div>`;
}

function getEffectiveAcDisplay(state, unit) {
    const terrain = TC_TERRAIN[state.terrain?.[unit.y]?.[unit.x]] || TC_TERRAIN.floor;
    const statusBonus = (unit.statuses || []).reduce((sum, status) => sum + (Number(status.acBonus) || 0), 0);
    return (Number(unit.ac) || 10) + (Number(terrain.cover) || 0) + statusBonus;
}

function getEffectiveAttackDisplay(state, unit) {
    const terrain = TC_TERRAIN[state.terrain?.[unit.y]?.[unit.x]] || TC_TERRAIN.floor;
    const statusBonus = (unit.statuses || []).reduce((sum, status) => sum + (Number(status.attackBonus) || 0), 0);
    return (Number(unit.attackBonus) || 0) + (Number(terrain.attackBonus) || 0) + statusBonus;
}

function formatMod(value) {
    const n = Number(value) || 0;
    return `${n >= 0 ? '+' : ''}${n}`;
}

function renderLog(state) {
    const entries = (state.log || []).slice(-40);
    if (!entries.length) return '<div class="rt-tc-log-empty">The battle has not begun.</div>';
    return entries.map(entry => {
        const cls = ['rt-tc-log-entry', `rt-tc-log-${entry.type || 'info'}`].join(' ');
        return `<div class="${cls}"><span class="rt-tc-log-round">R${Number(entry.round) || 1}</span><span class="rt-tc-log-text">${escapeHtml(entry.text)}</span></div>`;
    }).join('');
}

function findPcUnit(state) {
    if (!state || !Array.isArray(state.units)) return null;
    return state.units.find(unit => unit.isPlayerCharacter)
        || state.units.find(unit => unit.side === 'player')
        || null;
}

function renderObserverBanner(state, view) {
    if (state.status !== 'active') return '';
    const pc = findPcUnit(state);
    if (!pc?.observing) return '';
    const busy = view.busy ? 'disabled' : '';
    const hasFightingAllies = (state.units || []).some(unit =>
        unit && unit.id !== pc.id
        && (unit.side === 'player' || unit.side === 'ally')
        && !unit.defeated && !unit.fled && !unit.downed && !unit.surrendered && !unit.observing,
    );
    const hasControllableAllies = (state.units || []).some(unit =>
        unit && unit.id !== pc.id && unit.side === 'player'
        && !unit.defeated && !unit.fled && !unit.downed && !unit.surrendered && !unit.observing,
    );
    const aiOn = Boolean(state.observerAutoControlAllies);
    const subtext = hasFightingAllies
        ? 'Skipped in turn order and cannot be targeted. You can jump in at any time.'
        : 'No other friendly combatants are fighting — Join Fight, Surrender, or Switch Sides to continue.';
    return `<div class="rt-tc-observer-banner" role="status">
        <div class="rt-tc-observer-info">
            <strong>Observer Mode — ${escapeHtml(pc.name)} is standing back</strong>
            <span>${escapeHtml(subtext)}</span>
        </div>
        <div class="rt-tc-observer-actions">
            <button type="button" class="rt-tc-primary" data-tc-action="toggle-observe" ${busy}>Join Fight</button>
            ${hasControllableAllies ? `<button type="button" class="rt-tc-ghost ${aiOn ? 'is-active' : ''}" data-tc-action="toggle-observer-ai" aria-pressed="${aiOn ? 'true' : 'false'}" ${busy}>${aiOn ? 'AI Allies: On' : 'AI Auto-Control Allies'}</button>` : ''}
        </div>
    </div>`;
}

function renderParticipationControls(state, view) {
    if (state.status !== 'active') return '';
    const busy = view.busy ? 'disabled' : '';
    const pc = findPcUnit(state);
    const pcLiving = Boolean(pc && !pc.defeated && !pc.fled && !pc.downed && !pc.surrendered);
    const otherLivingParty = (state.units || []).filter(unit =>
        unit && unit.side === 'player' && unit.id !== pc?.id
        && !unit.defeated && !unit.fled && !unit.downed && !unit.surrendered && !unit.observing,
    );
    const observeBtn = pcLiving && !pc.observing
        ? `<button type="button" class="rt-tc-ghost" data-tc-action="toggle-observe" title="Step back as a non-combatant observer — skipped in turn order and untargetable" ${busy}>Stand Back (Observe)</button>`
        : '';
    const surrenderBlock = view.surrenderPromptOpen && pcLiving && otherLivingParty.length > 0
        ? `<div class="rt-tc-surrender-choice" role="group" aria-label="Surrender options">
            <button type="button" class="rt-tc-ghost rt-tc-action-danger" data-tc-action="surrender-self" ${busy}>Surrender Self</button>
            <button type="button" class="rt-tc-ghost rt-tc-action-danger" data-tc-action="surrender-party" ${busy}>Surrender Party</button>
            <button type="button" class="rt-tc-ghost" data-tc-action="surrender-cancel" ${busy}>Cancel</button>
        </div>`
        : `<button type="button" class="rt-tc-ghost rt-tc-action-danger" data-tc-action="surrender" title="Lower weapons and surrender" ${busy}>Surrender</button>`;
    const switchSidesBtn = `<button type="button" class="rt-tc-ghost" data-tc-action="switch-sides" title="Defect to join the opposing faction and resolve narratively" ${busy}>Switch Sides</button>`;
    return `<div class="rt-tc-participation-bar" aria-label="Combat participation controls">
        ${observeBtn}
        ${surrenderBlock}
        ${switchSidesBtn}
    </div>`;
}

function renderTurnControls(state, view) {
    if (state.status === 'active' && state.deployment?.active) {
        const columns = Number(state.deployment.columns) || (Number(state.deployment.maxX) + 1) || 3;
        return `<div class="rt-tc-turnbar">
            <div class="rt-tc-turn-info"><span class="rt-tc-side-dot rt-tc-side-player"></span>Deployment <small>${columns}-column zone</small></div>
            <button type="button" class="rt-tc-primary" data-tc-action="start-battle" ${view.busy ? 'disabled' : ''}>Start battle</button>
        </div>
        ${renderParticipationControls(state, view)}`;
    }
    if (state.status !== 'active') {
        return `<div class="rt-tc-turnbar">
            <div class="rt-tc-turn-info"><span class="rt-tc-side-dot"></span>${escapeHtml(state.outcome?.label || 'Combat ended')} <small>Round ${Number(state.round) || 1}</small></div>
            <button type="button" class="rt-tc-primary" data-tc-action="new-encounter">New encounter</button>
        </div>`;
    }
    const busy = view.busy ? 'disabled' : '';
    if (state.turnStyle === 'phase') {
        return `<div class="rt-tc-turnbar">
            <div class="rt-tc-turn-info"><span class="rt-tc-side-dot rt-tc-side-${state.phase}"></span>${escapeHtml(state.phase === 'enemy' ? 'Enemy phase' : 'Player phase')} <small>Round ${state.round}</small></div>
            <button type="button" class="rt-tc-primary" data-tc-action="end-turn" ${busy}>${state.phase === 'enemy' ? 'Resolve enemy phase' : 'End player phase'}</button>
            <button type="button" class="rt-tc-ghost" data-tc-action="retreat" ${busy}>Retreat</button>
        </div>
        ${renderParticipationControls(state, view)}`;
    }
    const active = state.units.find(unit => unit.id === view.activeUnitId);
    const activeSlot = state.initiativeOrder?.[state.turnIndex];
    const extraSuffix = isBossExtraSlot(activeSlot) ? ' (⚡ Extra)' : '';
    return `<div class="rt-tc-turnbar">
        <div class="rt-tc-turn-info"><span class="rt-tc-side-dot rt-tc-side-${active?.side || 'player'}"></span>${escapeHtml(active ? `${active.name}'s turn${extraSuffix}` : 'Initiative')} <small>Round ${state.round}</small></div>
        <button type="button" class="rt-tc-primary" data-tc-action="end-turn" ${busy}>End turn</button>
        <button type="button" class="rt-tc-ghost" data-tc-action="retreat" ${busy}>Retreat</button>
    </div>
    ${renderParticipationControls(state, view)}`;
}

function renderBusy(state, view) {
    if (!view.busy) return '';
    return `<div class="rt-tc-busy" role="status" aria-live="polite">
        <i class="rt-tc-spinner" aria-hidden="true"></i>
        <div><strong>${escapeHtml(view.busyLabel || 'The combat agent is planning…')}</strong><span>Actions are validated against the board before they resolve.</span></div>
        ${view.abortable ? '<button type="button" class="rt-tc-ghost" data-tc-action="abort-agent">Stop</button>' : ''}
    </div>`;
}

function renderPending(state, view) {
    if (state.status !== 'active' || view.busy) return '';
    const pending = Array.isArray(state.pendingAgentUnitIds) ? state.pendingAgentUnitIds : [];
    if (!pending.length || state.phase !== 'enemy') return '';
    const aiAlliesActive = Boolean(state.observerAutoControlAllies);
    return `<div class="rt-tc-pending">
        <div><strong>${aiAlliesActive ? 'AI turn pending.' : 'Enemy turn pending.'}</strong><span>${pending.length} unit${pending.length === 1 ? '' : 's'} still to activate.</span></div>
        <button type="button" class="rt-tc-primary" data-tc-action="resume-agent">${aiAlliesActive ? 'Resolve AI turn' : 'Resolve enemy turn'}</button>
    </div>`;
}

function renderOutcome(state) {
    if (state.status === 'active' || !state.outcome) return '';
    const outcome = state.outcome;
    const finalizingSince = Number(state.finalization?.finalizingStartedAt) || 0;
    const finalizing = !!state.finalization?.finalizing
        && (!finalizingSince || Date.now() - finalizingSince < 90000);
    const details = (outcome.details || []).map(item => `<li>${escapeHtml(item)}</li>`).join('');
    return `<div class="rt-tc-result-wrap" role="alertdialog" aria-modal="true" aria-label="${escapeHtml(outcome.label)}">
        <div class="rt-tc-result rt-tc-outcome-${escapeHtml(state.status)}">
            <div class="rt-tc-result-kicker">Encounter complete</div>
            <h3>${escapeHtml(outcome.label)}</h3>
            <p class="rt-tc-result-summary">${escapeHtml(outcome.summary)}</p>
            <ul class="rt-tc-result-details">${details}</ul>
            <div class="rt-tc-result-actions">
                <button type="button" class="rt-tc-primary" data-tc-action="continue-narration" ${finalizing ? 'disabled' : ''}>${finalizing ? 'Updating tracker…' : 'Return to narration'}</button>
                <button type="button" class="rt-tc-ghost" data-tc-action="new-encounter">New encounter</button>
                <button type="button" class="rt-tc-ghost" data-tc-action="dismiss-result">Review board</button>
            </div>
            <div class="rt-tc-result-note">${finalizing ? 'Writing final HP and closing [COMBAT] before the narrator reads the result.' : 'The result and final state are queued for the main narrator. The outcome is one-shot and will not be repeated after the next scene.'}</div>
        </div>
    </div>`;
}

function renderEmptyState(view) {
    const error = view.error ? `<div class="rt-tc-error">${escapeHtml(view.error)}</div>` : '';
    const loading = view.busy ? `<div class="rt-tc-loading"><i class="rt-tc-spinner" aria-hidden="true"></i><span>${escapeHtml(view.busyLabel || 'Building the battlefield…')}</span><button type="button" class="rt-tc-ghost" data-tc-action="abort-agent">Stop</button></div>` : '';
    return `<div class="rt-tc-empty">
        <div class="rt-tc-empty-art" aria-hidden="true">
            <span>⚔</span><span>◈</span><span>♜</span>
        </div>
        <div class="rt-tc-kicker">Tactical Combat</div>
        <h2>No encounter on the board</h2>
        <p>Build a grid encounter from your party and the active <code>[COMBAT]</code> block. The combat agent can also design opposition from the current scene.</p>
        ${error}
        ${loading}
        <div class="rt-tc-empty-actions">
            <button type="button" class="rt-tc-primary" data-tc-action="start" ${view.busy ? 'disabled' : ''}>Start encounter</button>
            <button type="button" class="rt-tc-ghost" data-tc-action="settings">Combat settings</button>
            <button type="button" class="rt-tc-ghost" data-tc-action="close">Close</button>
        </div>
        <div class="rt-tc-empty-foot">Uses your State Tracker memo for party, enemies, stats, skills, and items. Configure the connection and prompts in Settings → Tactical Combat.</div>
    </div>`;
}

/**
 * Full board markup. The UI controller wraps this in `#rt-tactical-combat-overlay`.
 *
 * @param {object|null} state
 * @param {{ selectedUnitId?: string, activeUnitId?: string, mode?: string, selectedSkillId?: string, selectedItemId?: string, reachableCells?: Set<string>|string[], targetCells?: Set<string>|string[], showCoords?: boolean, busy?: boolean, busyLabel?: string, abortable?: boolean, error?: string, dismissResult?: boolean, surrenderPromptOpen?: boolean, actionCatalog?: object[] }} view
 * @returns {string}
 */
export function buildTacticalCombatMarkup(state, view = {}) {
    const safeView = {
        selectedUnitId: '',
        activeUnitId: '',
        mode: 'move',
        showCoords: false,
        busy: false,
        abortable: false,
        dismissResult: false,
        surrenderPromptOpen: false,
        ...view,
    };
    if (!state) {
        return `<div class="rt-tc-shell is-empty-shell">${renderEmptyState(safeView)}</div>`;
    }
    if (state.preparing?.active) {
        const error = safeView.error ? `<div class="rt-tc-error">${escapeHtml(safeView.error)}</div>` : '';
        return `<div class="rt-tc-shell is-empty-shell">
            <div class="rt-tc-empty">
                <div class="rt-tc-empty-art" aria-hidden="true"><span>⚔</span><span>◈</span><span>♜</span></div>
                <div class="rt-tc-kicker">Tactical Combat</div>
                <h2>Designing the encounter…</h2>
                <p>The encounter architect is building opposition from the current scene and the player's declaration. Combat actions are disabled until the roster is ready.</p>
                ${error}
                <div class="rt-tc-loading"><i class="rt-tc-spinner" aria-hidden="true"></i><span>Designing the encounter…</span></div>
                <div class="rt-tc-empty-actions">
                    <button type="button" class="rt-tc-ghost" data-tc-action="use-fallback">Use local roster</button>
                    <button type="button" class="rt-tc-ghost" data-tc-action="close">Close</button>
                </div>
            </div>
        </div>`;
    }
    const activeSlot = state.initiativeOrder?.[state.turnIndex];
    const activeUnitId = state.turnStyle === 'initiative'
        ? (state.units.find(unit => unit.id === baseSlotUnitId(activeSlot))?.id || '')
        : '';
    const mergedView = { ...safeView, activeUnitId, actionCatalog: state.actionCatalog || [] };
    const showResult = state.status !== 'active' && !safeView.dismissResult;
    return `<div class="rt-tc-shell">
        ${renderHeader(state, mergedView)}
        ${renderObserverBanner(state, mergedView)}
        ${renderBusy(state, mergedView)}
        ${renderPending(state, mergedView)}
        ${showResult ? renderOutcome(state) : ''}
        <div class="rt-tc-body">
            <div class="rt-tc-board-area">
                ${renderInitiativeRail(state)}
                ${renderGrid(state, mergedView)}
                ${renderLegend(state, mergedView)}
            </div>
            <aside class="rt-tc-sidebar">
                ${renderDeploymentRoster(state, mergedView)}
                ${renderUnitCard(state, mergedView)}
                ${renderTurnControls(state, mergedView)}
                <details class="rt-tc-log" open>
                    <summary>Combat log <span>${(state.log || []).length} entries</span></summary>
                    <div class="rt-tc-log-list">${renderLog(state)}</div>
                </details>
                ${state.description ? `<details class="rt-tc-brief"><summary>Encounter brief</summary><p>${escapeHtml(state.description)}</p></details>` : ''}
            </aside>
        </div>
    </div>`;
}

export const TACTICAL_ACTION_TYPES = TC_ACTION_TYPES;
export const TACTICAL_TURN_STYLES = TC_TURN_STYLES;
