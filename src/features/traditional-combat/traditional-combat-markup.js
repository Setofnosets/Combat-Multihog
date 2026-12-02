/**
 * traditional-combat-markup.js — pure HTML for the no-grid combat board.
 *
 * The layout is a roster/target picker, not a battlefield. It intentionally
 * reuses the tactical shell classes (header, sidebar, log, result dialog) and
 * adds only the roster and target-selection pieces.
 */

import { escapeHtml, renderActionPreview } from '../tactical-combat/tactical-combat-markup.js';
import {
    baseSlotUnitId,
    getEffectiveAc,
    getEffectiveAttackBonus,
    getEncounterShapeMeta,
    getUnitAttackSchedule,
    hasFrontlineScreen,
    isBossExtraSlot,
    isUnitAiControlled,
} from '../tactical-combat/tactical-combat-engine.js';
import { TC_SIDE_COLORS, TC_SIDE_LABELS } from '../tactical-combat/tactical-combat-constants.js';
import { describeResource, hasUses } from '../tactical-combat/tactical-combat-resources.js';
import { describePassiveTrigger, isPassiveFlavourOnly, isPassiveRecipePending } from '../tactical-combat/tactical-combat-passives.js';
import { formatStatusCondition } from '../tactical-combat/tactical-combat-status.js';

function pct(value, max) {
    const n = Number(value) || 0;
    const m = Number(max) || 1;
    return Math.max(0, Math.min(100, Math.round((n / m) * 100)));
}

function phaseLabel(state) {
    if (state.deployment?.active) return 'Pre-Battle Review';
    if (state.status !== 'active') return state.outcome?.label || 'Combat ended';
    if (state.turnStyle === 'phase') return state.phase === 'enemy' ? 'Enemy Phase' : 'Player Phase';
    const rawSlot = state.initiativeOrder?.[state.turnIndex];
    const active = state.units.find(unit => unit.id === baseSlotUnitId(rawSlot));
    if (!active) return 'Initiative';
    return isBossExtraSlot(rawSlot) ? `${active.name}'s Extra Turn` : `${active.name}'s Turn`;
}

function turnStyleLabel(state) {
    return state.turnStyle === 'initiative' ? 'Initiative' : 'Phased';
}

function unitClass(unit) {
    return [unit.classLabel, unit.level ? `Lv ${unit.level}` : ''].filter(Boolean).join(' · ');
}

function renderDeathSavePips(unit) {
    if (!unit?.downed) return '';
    if (unit.stabilized) {
        return '<span class="rt-tc-downed-pips is-stabilized">STABILIZED</span>';
    }
    const ds = unit.deathSaves || { successes: 0, failures: 0 };
    const s = Math.max(0, Math.min(3, Number(ds.successes) || 0));
    const f = Math.max(0, Math.min(3, Number(ds.failures) || 0));
    const sPips = `${'●'.repeat(s)}${'○'.repeat(3 - s)}`;
    const fPips = `${'●'.repeat(f)}${'○'.repeat(3 - f)}`;
    return `<span class="rt-tc-downed-pips" title="Death Saves — ${s} successes, ${f} failures">DOWNED ✓${sPips} / ✕${fPips}</span>`;
}

function renderBossAndAffinityChips(unit) {
    const chips = [];
    const apr = getUnitAttackSchedule(unit).length;
    if (apr > 1) {
        chips.push(`<span class="rt-tc-apr-chip" title="${apr} attacks per Attack action">${apr} APR</span>`);
    }
    if (unit.isBoss || unit.tier === 'boss' || unit.tier === 'legendary') {
        const tierLabel = unit.tier === 'legendary' ? 'Legendary' : 'Boss';
        chips.push(`<span class="rt-tc-boss-badge">${tierLabel}</span>`);
    }
    const lrMax = Number(unit.bossMeta?.maxLegendaryResistances ?? unit.bossMeta?.legendaryResistancesMax) || 0;
    const lrRem = Number(unit.bossMeta?.legendaryResistances) || 0;
    if (lrMax > 0) {
        chips.push(`<span class="rt-tc-lr-pips" title="Legendary Resistances remaining">LR ${lrRem}/${lrMax}</span>`);
    }
    if (unit.bossMeta?.bloodiedTriggered) {
        chips.push('<span class="rt-tc-bloodied-badge">BLOODIED</span>');
    }
    const imm = Array.isArray(unit.immunities) ? unit.immunities.filter(Boolean) : [];
    const res = Array.isArray(unit.resistances) ? unit.resistances.filter(Boolean) : [];
    const vul = Array.isArray(unit.vulnerabilities) ? unit.vulnerabilities.filter(Boolean) : [];
    if (imm.length) chips.push(`<span class="rt-tc-affinity-chip is-immune" title="Immune (0x)">Imm: ${escapeHtml(imm.slice(0, 3).join(', '))}</span>`);
    if (res.length) chips.push(`<span class="rt-tc-affinity-chip is-resist" title="Resistant (0.5x)">Res: ${escapeHtml(res.slice(0, 3).join(', '))}</span>`);
    if (vul.length) chips.push(`<span class="rt-tc-affinity-chip is-vulnerable" title="Vulnerable (2x)">Vuln: ${escapeHtml(vul.slice(0, 3).join(', '))}</span>`);
    return chips.join('');
}

function statusChips(unit) {
    const chips = (unit.statuses || []).map(status => {
        const label = formatStatusCondition(status);
        return `<span class="rt-tc-chip rt-tc-chip-status">${escapeHtml(label)}</span>`;
    });
    if (unit.defending) chips.push('<span class="rt-tc-chip rt-tc-chip-status">Defending (Disadv vs attacks, +2 Ref)</span>');
    if (unit.actionUsed) chips.push('<span class="rt-tc-chip">Action used</span>');
    if (unit.bonusUsed) chips.push('<span class="rt-tc-chip">Bonus used</span>');
    return chips.join('');
}

function describeTheaterAoeTag(area) {
    if (!area || typeof area !== 'object') return '';
    const radius = Number(area.radius) || 1;
    if (area.origin === 'self' || radius >= 3) return ' · ALL SIDE';
    if (radius === 2) return ' · ROW AOE';
    return ' · CLEAVE';
}

function formatMod(value) {
    const number = Number(value) || 0;
    return number >= 0 ? `+${number}` : String(number);
}

function targetList(view) {
    if (!Array.isArray(view.targetIds) || !view.targetIds.length) return '';
    const labels = view.targetLabels && typeof view.targetLabels === 'object' ? view.targetLabels : {};
    return `<div class="rt-trad-target-list">
        <div class="rt-tc-subtitle">Choose a target</div>
        <div class="rt-trad-target-grid">${view.targetIds.map(id => {
            const label = labels[id] || id;
            const split = String(label).split(' — ');
            const name = split.shift();
            const detail = split.join(' — ');
            return `
            <button type="button" class="rt-trad-target" data-trad-action="target" data-trad-target-id="${escapeHtml(id)}">
                ${escapeHtml(name)}${detail ? `<small>${escapeHtml(detail)}</small>` : ''}
            </button>`;
        }).join('')}
        </div>
    </div>`;
}

function renderHeader(state, view) {
    const status = state.status !== 'active'
        ? `<span class="rt-tc-outcome-pill rt-tc-outcome-${escapeHtml(state.status)}">${escapeHtml(state.outcome?.label || 'Ended')}</span>`
        : '';
    const shape = getEncounterShapeMeta(state);
    const shapeClasses = [
        'rt-tc-shape-pill',
        shape.highestEnemyTier === 'legendary' ? 'is-legendary' : shape.highestEnemyTier === 'boss' ? 'is-boss' : '',
    ].filter(Boolean).join(' ');
    const shapePill = `<span class="${shapeClasses}" title="Encounter shape, threat tier, and roster source">${escapeHtml(shape.label)}</span>`;
    const busy = view.busy
        ? `<span class="rt-tc-busy-pill"><i class="rt-tc-spinner" aria-hidden="true"></i> ${escapeHtml(view.busyLabel || 'Combat agent thinking…')}</span>`
        : '';
    return `<header class="rt-tc-header">
        <div class="rt-tc-title-wrap">
            <div class="rt-tc-kicker">Traditional Combat ${shapePill} ${status}</div>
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
            <button type="button" class="rt-tc-icon-btn" data-trad-action="export" title="Download game state JSON" aria-label="Download game state JSON">⤓</button>
            <button type="button" class="rt-tc-icon-btn" data-trad-action="settings" title="Combat settings" aria-label="Open combat settings">⚙</button>
            <button type="button" class="rt-tc-icon-btn rt-tc-close" data-trad-action="close" title="Close board" aria-label="Close combat board">✕</button>
        </div>
    </header>`;
}

function renderTelegraphBanner(state) {
    const list = [];
    for (const unit of state.units || []) {
        if (unit?.bossMeta?.activeTelegraph && !unit.defeated && !unit.fled) {
            list.push({ ...unit.bossMeta.activeTelegraph, unitId: unit.id, casterName: unit.name });
        }
    }
    for (const entry of state.telegraphs || []) {
        if (!entry || entry.resolved) continue;
        if (!list.some(item => item.unitId === (entry.unitId || entry.casterId))) list.push(entry);
    }
    if (!list.length || state.status !== 'active') return '';
    const bits = list.map(entry => {
        const actor = state.units.find(u => u.id === (entry.unitId || entry.casterId));
        const actorName = entry.casterName || actor?.name || 'Boss';
        const rowTarget = entry.row || entry.targetRow;
        const scope = rowTarget
            ? `${rowTarget === 'back' ? 'Back Row' : 'Front Row'}`
            : (entry.targetId ? (state.units.find(u => u.id === entry.targetId)?.name || 'Target') : 'Front Row');
        return `⚠ ${actorName} telegraphs ${entry.label || entry.name || 'Heavy Strike'} on ${scope} (${entry.damage || 'heavy damage'}) — Switch Row or Defend!`;
    });
    return `<div class="rt-tc-telegraph-banner" role="alert">${bits.map(text => `<span>${escapeHtml(text)}</span>`).join('')}</div>`;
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
            <button type="button" class="rt-tc-primary" data-trad-action="toggle-observe" ${busy}>Join Fight</button>
            ${hasControllableAllies ? `<button type="button" class="rt-tc-ghost ${aiOn ? 'is-active' : ''}" data-trad-action="toggle-observer-ai" aria-pressed="${aiOn ? 'true' : 'false'}" ${busy}>${aiOn ? 'AI Allies: On' : 'AI Allies'}</button>` : ''}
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
        ? `<button type="button" class="rt-tc-ghost" data-trad-action="toggle-observe" title="Step back as a non-combatant observer — skipped in turn order and untargetable" ${busy}>Stand Back (Observe)</button>`
        : '';
    const surrenderBlock = view.surrenderPromptOpen && pcLiving && otherLivingParty.length > 0
        ? `<div class="rt-tc-surrender-choice" role="group" aria-label="Surrender options">
            <button type="button" class="rt-tc-ghost rt-tc-action-danger" data-trad-action="surrender-self" ${busy}>Surrender Self</button>
            <button type="button" class="rt-tc-ghost rt-tc-action-danger" data-trad-action="surrender-party" ${busy}>Surrender Party</button>
            <button type="button" class="rt-tc-ghost" data-trad-action="surrender-cancel" ${busy}>Cancel</button>
        </div>`
        : `<button type="button" class="rt-tc-ghost rt-tc-action-danger" data-trad-action="surrender" title="Lower weapons and surrender" ${busy}>Surrender</button>`;
    const switchSidesBtn = `<button type="button" class="rt-tc-ghost" data-trad-action="switch-sides" title="Defect to join the opposing faction and resolve narratively" ${busy}>Switch Sides</button>`;
    return `<div class="rt-tc-participation-bar" aria-label="Combat participation controls">
        ${observeBtn}
        ${surrenderBlock}
        ${switchSidesBtn}
    </div>`;
}

function renderDeploymentPanel(state, view) {
    if (!state.deployment?.active) return '';
    const shape = getEncounterShapeMeta(state);
    const enemies = state.units.filter(u => u.side === 'enemy' && !u.defeated && !u.fled);
    const party = state.units.filter(u => (u.side === 'player' || u.side === 'ally') && !u.defeated && !u.fled);
    const enemyRows = enemies.map(enemy => {
        const tierLabel = enemy.tier ? enemy.tier.charAt(0).toUpperCase() + enemy.tier.slice(1) : 'Soldier';
        const bossLabel = enemy.isBoss ? '★ Boss' : 'Mark Boss';
        return `<div class="rt-tc-deploy-enemy-row" data-unit-id="${escapeHtml(enemy.id)}">
            <div class="rt-tc-deploy-enemy-meta">
                <strong>${escapeHtml(enemy.name)}</strong>
                <span class="rt-tc-source-badge">${escapeHtml(tierLabel)}</span>
                <span class="rt-tc-source-badge">${escapeHtml(enemy.row === 'back' ? 'Back Row' : 'Front Row')}</span>
                <span class="rt-tc-source-badge">${escapeHtml(shape.sourceLabel)}</span>
            </div>
            <div class="rt-tc-deploy-enemy-actions">
                <button type="button" class="rt-tc-ghost" data-trad-action="deploy-boss" data-unit-id="${escapeHtml(enemy.id)}" ${view.busy ? 'disabled' : ''}>${bossLabel}</button>
                <button type="button" class="rt-tc-ghost" data-trad-action="deploy-remove" data-unit-id="${escapeHtml(enemy.id)}" ${enemies.length <= 1 || view.busy ? 'disabled' : ''}>Remove</button>
            </div>
        </div>`;
    }).join('');
    const partyRows = party.map(member => {
        const nextRow = member.row === 'back' ? 'front' : 'back';
        const curLabel = member.row === 'back' ? 'Back Row' : 'Front Row';
        return `<div class="rt-tc-deploy-enemy-row" data-unit-id="${escapeHtml(member.id)}">
            <div class="rt-tc-deploy-enemy-meta">
                <strong>${escapeHtml(member.name)}</strong>
                <span class="rt-tc-source-badge">${escapeHtml(curLabel)}</span>
                ${member.observing ? '<span class="rt-tc-chip rt-tc-chip-wp">Observer</span>' : ''}
            </div>
            <div class="rt-tc-deploy-enemy-actions">
                <button type="button" class="rt-tc-ghost" data-trad-action="deploy-row" data-unit-id="${escapeHtml(member.id)}" data-row="${nextRow}" ${view.busy ? 'disabled' : ''}>Move to ${nextRow === 'front' ? 'Front' : 'Back'}</button>
            </div>
        </div>`;
    }).join('');
    return `<div class="rt-tc-deploy-roster">
        <div class="rt-tc-deploy-roster-title">Pre-Battle Roster &amp; Row Setup (${escapeHtml(shape.label)})</div>
        ${partyRows}
        ${enemyRows}
        <div class="rt-tc-turnbar">
            <div class="rt-tc-turn-info">Review enemy count, Boss flags, and Front/Back row positions before Round 1.</div>
            <button type="button" class="rt-tc-primary" data-trad-action="finish-deployment" ${view.busy ? 'disabled' : ''}>Start battle</button>
        </div>
        ${renderParticipationControls(state, view)}
    </div>`;
}

function renderInitiativeRail(state, view) {
    const order = Array.isArray(state.initiativeOrder) && state.initiativeOrder.length
        ? state.initiativeOrder
        : state.units.map(unit => unit.id);
    const items = order.map((rawId, idx) => {
        const unitId = baseSlotUnitId(rawId);
        const isExtra = isBossExtraSlot(rawId);
        const unit = state.units.find(candidate => candidate.id === unitId);
        if (!unit || unit.observing) return '';
        const active = state.turnStyle === 'initiative' && state.turnIndex === idx && state.status === 'active';
        const score = isExtra ? Math.max(1, Math.floor((Number(unit.initiative) || 1) / 2)) : (Number(unit.initiative) || 0);
        const classes = [
            'rt-tc-init-item',
            `rt-tc-side-${unit.side}`,
            active ? 'is-active' : '',
            isExtra ? 'is-boss-extra' : '',
            unit.defeated ? 'is-defeated' : '',
            unit.downed ? 'is-downed' : '',
            unit.fled ? 'is-fled' : '',
            unit.surrendered ? 'is-surrendered' : '',
            view.selectedUnitId === unit.id ? 'is-selected' : '',
        ].filter(Boolean).join(' ');
        const displayName = isExtra ? `${unit.name} ⚡` : unit.name;
        return `<button type="button" class="${classes}" data-trad-select-unit="${escapeHtml(unit.id)}" title="${escapeHtml(`${displayName} — initiative ${score}`)}">
            <span class="rt-tc-init-dot" style="--tc-unit:${escapeHtml(unit.color || TC_SIDE_COLORS[unit.side])}"></span>
            <span class="rt-tc-init-name">${escapeHtml(displayName)}</span>
            <span class="rt-tc-init-score">${score}</span>
        </button>`;
    }).join('');
    return `<div class="rt-tc-initiative" aria-label="Initiative order">${items}</div>`;
}

function renderUnitCard(state, unit, view) {
    const selected = view.selectedUnitId === unit.id;
    const active = view.activeUnitId === unit.id;
    const targetable = Array.isArray(view.targetIds) && view.targetIds.includes(unit.id);
    const hpPct = pct(unit.hp, unit.maxHp);
    const wpPct = unit.maxWillpower ? pct(unit.willpower, unit.maxWillpower) : 0;
    const sideLabel = TC_SIDE_LABELS[unit.side] || unit.side;
    const isAiControlled = isUnitAiControlled(state, unit);
    const classes = [
        'rt-trad-unit',
        `rt-tc-side-${unit.side}`,
        selected ? 'is-selected' : '',
        active ? 'is-active' : '',
        targetable ? 'is-targetable' : '',
        unit.defeated ? 'is-defeated' : '',
        unit.downed ? 'is-downed' : '',
        unit.fled ? 'is-fled' : '',
        unit.observing ? 'is-observing' : '',
        unit.surrendered ? 'is-surrendered' : '',
    ].filter(Boolean).join(' ');
    const dead = unit.surrendered
        ? '<span class="rt-tc-chip rt-tc-chip-danger">Surrendered</span>'
        : unit.downed
            ? renderDeathSavePips(unit)
            : unit.defeated
                ? `<span class="rt-tc-chip rt-tc-chip-danger">${unit.defeatCause === 'willpower' ? 'Willpower broken' : 'Defeated'}</span>`
                : unit.fled
                    ? '<span class="rt-tc-chip">Fled</span>'
                    : unit.willpowerBroken ? '<span class="rt-tc-chip rt-tc-chip-danger">Willpower broken</span>' : '';
    const observerChip = unit.observing ? '<span class="rt-tc-chip rt-tc-chip-wp" title="Non-combatant observer — skipped in turns and cannot be targeted">Observer</span>' : '';
    const aiAutoChip = isAiControlled && unit.side === 'player' && !unit.observing ? '<span class="rt-tc-chip" title="Controlled by AI while PC is observing">AI Auto</span>' : '';
    const defectChip = unit.switchedSides ? '<span class="rt-tc-chip rt-tc-chip-wp">Switched Sides</span>' : '';
    const rowBadge = `<span class="rt-tc-chip">${unit.row === 'back' ? 'Back' : 'Front'}</span>`;
    return `<button type="button" class="${classes}" data-trad-select-unit="${escapeHtml(unit.id)}" ${targetable ? `data-trad-target="${escapeHtml(unit.id)}"` : ''} style="--trad-side:${escapeHtml(unit.color || TC_SIDE_COLORS[unit.side] || '#888')}" title="${escapeHtml(`${unit.name}${unit.observing ? ' [Observer]' : ''} — ${unit.hp}/${unit.maxHp} HP${unit.maxWillpower ? `, ${unit.willpower}/${unit.maxWillpower} WP` : ''}, AC ${getEffectiveAc(state, unit)}`)}">
        <div class="rt-trad-unit-head">
            <div>
                <div class="rt-trad-unit-name">${escapeHtml(unit.name)} <span class="rt-tc-chip">${escapeHtml(sideLabel)}</span> ${rowBadge}</div>
                <div class="rt-trad-unit-class">${escapeHtml(unitClass(unit) || 'Combatant')}</div>
            </div>
            <div class="rt-trad-unit-vitals">
                <strong>${Number(unit.hp)}</strong><span>/${Number(unit.maxHp)}</span>
                ${unit.maxWillpower ? `<small>${Number(unit.willpower)}/${Number(unit.maxWillpower)} WP</small>` : '<small>Mindless</small>'}
            </div>
        </div>
        <div class="rt-tc-hpbar" aria-hidden="true"><i style="width:${hpPct}%"></i></div>
        ${unit.maxWillpower ? `<div class="rt-tc-wpbar" aria-hidden="true"><i style="width:${wpPct}%"></i></div>` : ''}
        <div class="rt-tc-chip-row">
            <span class="rt-tc-chip">AC ${getEffectiveAc(state, unit)}</span>
            <span class="rt-tc-chip">ATK ${formatMod(getEffectiveAttackBonus(state, unit))}</span>
            <span class="rt-tc-chip">INIT ${Number(unit.initiative) || 0}</span>
            ${renderBossAndAffinityChips(unit)}
            ${observerChip}
            ${aiAutoChip}
            ${defectChip}
            ${dead}
            ${statusChips(unit)}
        </div>
        ${targetable ? '<div class="rt-trad-target-badge">Click to target</div>' : ''}
    </button>`;
}

function renderRowGroupedSide(state, units, side, view, emptyText) {
    if (!units.length) return `<div class="rt-tc-log-empty">${escapeHtml(emptyText)}</div>`;
    const front = units.filter(unit => unit.row !== 'back');
    const back = units.filter(unit => unit.row === 'back');
    const screened = hasFrontlineScreen(state, side);
    const groups = [];
    if (front.length) {
        groups.push(`<div class="rt-trad-row-group rt-trad-row-front">
            <div class="rt-trad-row-header"><span>Front Row</span><span>${front.length}</span></div>
            <div class="rt-trad-roster">${front.map(unit => renderUnitCard(state, unit, view)).join('')}</div>
        </div>`);
    }
    if (back.length) {
        groups.push(`<div class="rt-trad-row-group rt-trad-row-back">
            <div class="rt-trad-row-header">
                <span>Back Row</span>
                ${screened ? '<span class="rt-trad-row-screened" title="Protected from enemy melee attacks while a Front Row ally stands">Screened vs Melee</span>' : `<span>${back.length}</span>`}
            </div>
            <div class="rt-trad-roster">${back.map(unit => renderUnitCard(state, unit, view)).join('')}</div>
        </div>`);
    }
    return groups.join('');
}

function findSelectedUnit(state, view) {
    return state.units.find(unit => unit.id === view.selectedUnitId) || null;
}

function canUnitAct(state, unit, view) {
    if (!unit || state.status !== 'active' || state.deployment?.active || view.busy) return false;
    if (unit.side !== 'player' || unit.defeated || unit.downed || unit.fled || unit.doneForRound) return false;
    if (unit.observing || unit.surrendered || isUnitAiControlled(state, unit)) return false;
    if (state.phase !== 'player') return false;
    return state.turnStyle === 'phase' || view.activeUnitId === unit.id;
}

function renderSelectedPanel(state, view) {
    const unit = findSelectedUnit(state, view);
    if (!unit) {
        return `<div class="rt-tc-unit-card is-empty"><div class="rt-tc-empty-title">No combatant selected</div><p>Select a party member to declare an action.</p></div>`;
    }
    const isPlayer = unit.side === 'player';
    const canAct = canUnitAct(state, unit, view);
    const key = (type) => (state.actionCatalog || []).find(entry => entry.type === type);
    const enabled = (type) => !!key(type) && key(type).enabled !== false;
    const label = (type, fallback) => escapeHtml(key(type)?.label || fallback);
    const hasDownedAlly = state.units.some(candidate =>
        (candidate.side === 'player' || candidate.side === 'ally')
        && candidate.downed
        && !candidate.stabilized
        && !candidate.defeated
        && !candidate.fled
        && candidate.id !== unit.id,
    );
    const buttons = [];
    if (enabled('attack')) buttons.push(`<button type="button" class="rt-tc-action ${view.mode === 'attack' ? 'is-armed' : ''}" data-trad-action="mode-attack" ${!canAct || unit.actionUsed ? 'disabled' : ''}>⚔ ${label('attack', 'Attack')}</button>`);
    const unitSkills = (unit.skills || []).filter(skill => !skill.passive && !skill.noncombat && !(skill.utility === true && skill.kind === 'special'));
    const unitUtilities = (unit.skills || []).filter(skill => !skill.passive && !skill.noncombat && skill.utility === true && skill.kind === 'special');
    const unitPassives = (unit.skills || []).filter(skill => skill.passive && !skill.noncombat);
    if (enabled('skill') && (unitSkills.length || unitUtilities.length)) buttons.push(`<button type="button" class="rt-tc-action ${view.mode === 'skill' ? 'is-armed' : ''}" data-trad-action="mode-skill" ${!canAct ? 'disabled' : ''}>✦ ${label('skill', 'Skill')}</button>`);
    if (enabled('item') && (unit.items || []).length) buttons.push(`<button type="button" class="rt-tc-action ${view.mode === 'item' ? 'is-armed' : ''}" data-trad-action="mode-item" ${!canAct || unit.actionUsed ? 'disabled' : ''}>◉ ${label('item', 'Item')}</button>`);
    if (enabled('defend')) buttons.push(`<button type="button" class="rt-tc-action" data-trad-action="defend" title="Impose Disadvantage on incoming attacks and gain +2 Reflex saves until your next turn." ${!canAct || unit.actionUsed ? 'disabled' : ''}>◈ ${label('defend', 'Defend')}</button>`);
    if (enabled('switch_row')) {
        const destRow = unit.row === 'back' ? 'Front' : 'Back';
        buttons.push(`<button type="button" class="rt-tc-action" data-trad-action="switch-row" title="Use your bonus action to move to the ${destRow} Row." ${!canAct || unit.bonusUsed ? 'disabled' : ''}>⇅ ${label('switch_row', 'Switch Row')}</button>`);
    }
    if (enabled('stabilize')) {
        buttons.push(`<button type="button" class="rt-tc-action ${view.mode === 'stabilize' ? 'is-armed' : ''}" data-trad-action="mode-stabilize" title="Stabilize a downed ally so they stop rolling death saves." ${!canAct || unit.actionUsed || !hasDownedAlly ? 'disabled' : ''}>✚ ${label('stabilize', 'Stabilize')}</button>`);
    }
    if (enabled('wait')) buttons.push(`<button type="button" class="rt-tc-action" data-trad-action="wait" ${!canAct ? 'disabled' : ''}>⏳ ${label('wait', 'Wait')}</button>`);
    if (enabled('flee')) buttons.push(`<button type="button" class="rt-tc-action rt-tc-action-danger" data-trad-action="flee" ${!canAct ? 'disabled' : ''}>↩ ${label('flee', 'Flee')}</button>`);

    const renderSkillButtons = list => list.map(skill => {
        const resource = describeResource(skill, unit);
        const areaNote = skill.area ? describeTheaterAoeTag(skill.area) : '';
        const utility = skill.utility === true;
        const meta = utility
            ? 'UTILITY'
            : skill.kind === 'attack'
                ? `${skill.resource === 'willpower' ? 'WILLPOWER' : skill.resource === 'both' ? 'HP+WP' : 'ATK'}${skill.damage ? ` · ${skill.damage}` : ''}`
                : skill.kind === 'heal'
                    ? `HEAL${skill.heal ? ` · ${skill.heal}` : ''}${skill.resource === 'willpower' ? ' · WP' : ''}`
                    : skill.kind === 'special' ? 'SPECIAL' : 'BUFF';
        return `
            <button type="button" class="rt-tc-skill ${view.selectedSkillId === skill.id ? 'is-selected' : ''}" data-trad-action="select-skill" data-trad-skill-id="${escapeHtml(skill.id)}" ${!canAct || !hasUses(skill, unit) || (skill.bonusAction ? unit.bonusUsed : unit.actionUsed) ? 'disabled' : ''}>
                <span class="rt-tc-skill-name">${escapeHtml(skill.name)}</span>
                <span class="rt-tc-skill-meta">${escapeHtml(`${meta}${skill.bonusAction ? ' · bonus' : ''}${areaNote}`)}</span>
                <span class="rt-tc-skill-uses">${escapeHtml(resource.label)}</span>
            </button>`;
    }).join('');
    const skillsPane = unitSkills.length ? `<div class="rt-tc-subpane">
        <div class="rt-tc-subtitle">Skills & spells</div>
        <div class="rt-tc-skill-list">${renderSkillButtons(unitSkills)}</div>
    </div>` : '';
    const utilityPane = unitUtilities.length ? `<div class="rt-tc-subpane">
        <div class="rt-tc-subtitle">Utility</div>
        <div class="rt-tc-skill-list">${renderSkillButtons(unitUtilities)}</div>
    </div>` : '';
    const skills = view.mode === 'skill' && isPlayer ? `${skillsPane}${utilityPane}` : '';

    const passives = unitPassives.length ? `<div class="rt-tc-subpane">
        <div class="rt-tc-subtitle">Passives</div>
        <div class="rt-tc-skill-list">${unitPassives.map(skill => {
            const flavour = isPassiveFlavourOnly(skill);
            const pending = isPassiveRecipePending(skill);
            if (pending) {
                const description = skill.description || skill.name;
                return `
            <button type="button" class="rt-tc-skill rt-tc-skill-passive is-pending" data-trad-action="resolve-passive" data-trad-unit-id="${escapeHtml(unit.id)}" data-trad-skill-id="${escapeHtml(skill.id)}" title="${escapeHtml(`${description} — click to compile this passive's recipe.`)}" ${state.status !== 'active' || view.busy ? 'disabled' : ''}>
                <span class="rt-tc-skill-name">${escapeHtml(skill.name)}</span>
                <span class="rt-tc-skill-meta">recipe pending · click to compile</span>
                <span class="rt-tc-skill-uses">PASSIVE</span>
            </button>`;
            }
            return `
            <div class="rt-tc-skill rt-tc-skill-passive" title="${escapeHtml(skill.description || skill.name)}">
                <span class="rt-tc-skill-name">${escapeHtml(skill.name)}</span>
                <span class="rt-tc-skill-meta">${escapeHtml(`${describePassiveTrigger(skill.trigger)}${flavour ? ' · flavour, no mechanical effect' : ''}`)}</span>
                <span class="rt-tc-skill-uses">PASSIVE</span>
            </div>`;
        }).join('')}</div>
    </div>` : '';

    const items = view.mode === 'item' && isPlayer ? `<div class="rt-tc-subpane">
        <div class="rt-tc-subtitle">Items</div>
        <div class="rt-tc-skill-list">${(unit.items || []).map(item => {
            const resource = describeResource(item, unit);
            const areaNote = item.area ? describeTheaterAoeTag(item.area) : '';
            return `
            <button type="button" class="rt-tc-skill ${view.selectedItemId === item.id ? 'is-selected' : ''}" data-trad-action="select-item" data-trad-item-id="${escapeHtml(item.id)}" ${!canAct || !hasUses(item, unit) || unit.actionUsed ? 'disabled' : ''}>
                <span class="rt-tc-skill-name">${escapeHtml(item.name)}</span>
                <span class="rt-tc-skill-meta">${escapeHtml(`${item.kind === 'heal' ? `HEAL${item.amount ? ` · ${item.amount}` : ''}` : item.kind === 'special' ? 'SPECIAL' : 'ITEM'}${areaNote}`)}</span>
                <span class="rt-tc-skill-uses">${escapeHtml(resource.label)}</span>
            </button>`;
        }).join('')}</div>
    </div>` : '';

    const isAiControlled = isUnitAiControlled(state, unit);
    const canEndUnit = state.status === 'active' && !state.deployment?.active && state.turnStyle === 'initiative'
        && state.phase === 'player' && view.activeUnitId === unit.id && isPlayer
        && !isAiControlled && !unit.observing && !unit.surrendered;
    const endUnit = canEndUnit ? `<button type="button" class="rt-tc-end-unit" data-trad-action="end-turn" ${view.busy ? 'disabled' : ''}>End ${escapeHtml(unit.name)}'s turn</button>` : '';
    const observerChip = unit.observing ? '<span class="rt-tc-chip rt-tc-chip-wp">Observer</span>' : '';
    const aiAutoChip = isAiControlled && isPlayer && !unit.observing ? '<span class="rt-tc-chip">AI Auto</span>' : '';
    const surrenderedChip = unit.surrendered ? '<span class="rt-tc-chip rt-tc-chip-danger">Surrendered</span>' : '';
    const defectChip = unit.switchedSides ? '<span class="rt-tc-chip rt-tc-chip-wp">Switched Sides</span>' : '';
    const hint = unit.observing
        ? 'Standing back as a non-combatant observer. Click Join Fight to enter combat.'
        : isAiControlled && isPlayer
            ? 'AI Auto-Control is active for this party member.'
            : view.mode === 'attack'
                ? 'Choose an enemy below or on their card.'
                : view.mode === 'stabilize'
                    ? 'Choose a downed ally to stabilize.'
                    : view.mode === 'skill' && !view.selectedSkillId ? 'Choose a skill, then a target.'
                        : view.mode === 'item' && !view.selectedItemId ? 'Choose an item, then a target.'
                            : view.mode ? 'Choose a highlighted target.' : 'Select an action.';

    return `<div class="rt-tc-unit-card rt-tc-side-${unit.side}">
        <div class="rt-tc-unit-head">
            <div>
                <div class="rt-tc-unit-name">${escapeHtml(unit.name)} <span class="rt-tc-chip">${escapeHtml(TC_SIDE_LABELS[unit.side] || unit.side)}</span> <span class="rt-tc-chip">${unit.row === 'back' ? 'Back Row' : 'Front Row'}</span></div>
                <div class="rt-tc-unit-class">${escapeHtml(unitClass(unit) || 'Combatant')}</div>
            </div>
            <div class="rt-tc-unit-vitals">
                <div class="rt-tc-unit-hp">${Number(unit.hp)}<span>/${Number(unit.maxHp)}</span></div>
                ${unit.maxWillpower ? `<div class="rt-tc-unit-wp">${Number(unit.willpower)}<span>/${Number(unit.maxWillpower)} WP</span></div>` : '<div class="rt-tc-unit-wp is-immune">Mindless</div>'}
            </div>
        </div>
        <div class="rt-tc-chip-row">
            <span class="rt-tc-chip">AC ${getEffectiveAc(state, unit)}</span>
            <span class="rt-tc-chip">ATK ${formatMod(getEffectiveAttackBonus(state, unit))}</span>
            <span class="rt-tc-chip">INIT ${Number(unit.initiative) || 0}</span>
            ${renderBossAndAffinityChips(unit)}
            ${observerChip}
            ${aiAutoChip}
            ${surrenderedChip}
            ${defectChip}
            ${unit.downed ? renderDeathSavePips(unit) : ''}
            ${statusChips(unit)}
        </div>
        ${isPlayer && state.status === 'active' && !state.deployment?.active ? `<div class="rt-tc-actions">${buttons.join('')}</div>` : ''}
        ${isPlayer && state.status === 'active' && !state.deployment?.active ? `<div class="rt-tc-hint">${escapeHtml(hint)}</div>` : ''}
        ${renderActionPreview({ ...view, actionPreviewClass: 'rt-trad-action-preview' })}
        ${skills}
        ${passives}
        ${items}
        ${targetList(view)}
        ${endUnit}
    </div>`;
}

function renderLog(state) {
    const entries = (state.log || []).slice(-40);
    if (!entries.length) return '<div class="rt-tc-log-empty">The battle has not begun.</div>';
    return entries.map(entry => {
        const cls = ['rt-tc-log-entry', `rt-tc-log-${entry.type || 'info'}`].join(' ');
        return `<div class="${cls}"><span class="rt-tc-log-round">R${Number(entry.round) || 1}</span><span class="rt-tc-log-text">${escapeHtml(entry.text)}</span></div>`;
    }).join('');
}

function renderTurnControls(state, view) {
    if (state.preparing?.active || state.deployment?.active) return '';
    if (state.status !== 'active') {
        return `<div class="rt-tc-turnbar">
            <div class="rt-tc-turn-info"><span class="rt-tc-side-dot"></span>${escapeHtml(state.outcome?.label || 'Combat ended')} <small>Round ${Number(state.round) || 1}</small></div>
            <button type="button" class="rt-tc-primary" data-trad-action="new-encounter">New encounter</button>
        </div>`;
    }
    const busy = view.busy ? 'disabled' : '';
    if (state.turnStyle === 'phase') {
        const pending = Array.isArray(state.pendingAgentUnitIds) ? state.pendingAgentUnitIds.length : 0;
        return `<div class="rt-tc-turnbar">
            <div class="rt-tc-turn-info"><span class="rt-tc-side-dot rt-tc-side-${state.phase}"></span>${escapeHtml(state.phase === 'enemy' ? 'Enemy phase' : 'Player phase')} <small>Round ${state.round}</small></div>
            <button type="button" class="rt-tc-primary" data-trad-action="end-turn" ${busy}>${state.phase === 'enemy' ? (pending ? 'Resolve enemy phase' : 'Continue') : 'End player phase'}</button>
            <button type="button" class="rt-tc-ghost" data-trad-action="retreat" ${busy}>Retreat</button>
        </div>
        ${renderParticipationControls(state, view)}`;
    }
    const active = state.units.find(unit => unit.id === view.activeUnitId);
    return `<div class="rt-tc-turnbar">
        <div class="rt-tc-turn-info"><span class="rt-tc-side-dot rt-tc-side-${active?.side || 'player'}"></span>${escapeHtml(active ? `${active.name}'s turn` : 'Initiative')} <small>Round ${state.round}</small></div>
        <button type="button" class="rt-tc-primary" data-trad-action="end-turn" ${busy}>End turn</button>
        <button type="button" class="rt-tc-ghost" data-trad-action="retreat" ${busy}>Retreat</button>
    </div>
    ${renderParticipationControls(state, view)}`;
}

function renderBusy(state, view) {
    if (!view.busy) return '';
    return `<div class="rt-tc-busy" role="status" aria-live="polite">
        <i class="rt-tc-spinner" aria-hidden="true"></i>
        <div><strong>${escapeHtml(view.busyLabel || 'The combat agent is planning…')}</strong><span>Actions are validated by the local engine before they resolve.</span></div>
        ${view.abortable ? '<button type="button" class="rt-tc-ghost" data-trad-action="abort-agent">Stop</button>' : ''}
    </div>`;
}

function renderPending(state, view) {
    if (state.status !== 'active' || state.deployment?.active || view.busy) return '';
    const pending = Array.isArray(state.pendingAgentUnitIds) ? state.pendingAgentUnitIds : [];
    if (!pending.length || state.phase !== 'enemy') return '';
    const aiAlliesActive = Boolean(state.observerAutoControlAllies);
    return `<div class="rt-tc-pending">
        <div><strong>${aiAlliesActive ? 'AI turn pending.' : 'Enemy turn pending.'}</strong><span>${pending.length} unit${pending.length === 1 ? '' : 's'} still to activate.</span></div>
        <button type="button" class="rt-tc-primary" data-trad-action="resume-agent">${aiAlliesActive ? 'Resolve AI turn' : 'Resolve enemy turn'}</button>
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
                <button type="button" class="rt-tc-primary" data-trad-action="continue-narration" ${finalizing ? 'disabled' : ''}>${finalizing ? 'Updating tracker…' : 'Return to narration'}</button>
                <button type="button" class="rt-tc-ghost" data-trad-action="new-encounter">New encounter</button>
                <button type="button" class="rt-tc-ghost" data-trad-action="dismiss-result">Review board</button>
            </div>
            <div class="rt-tc-result-note">${finalizing ? 'Writing final HP and closing [COMBAT] before the narrator reads the result.' : 'The result and final state are queued for the main narrator. The outcome is one-shot and will not be repeated after the next scene.'}</div>
        </div>
    </div>`;
}

function renderEmptyState(view) {
    const error = view.error ? `<div class="rt-tc-error">${escapeHtml(view.error)}</div>` : '';
    const loading = view.busy ? `<div class="rt-tc-loading"><i class="rt-tc-spinner" aria-hidden="true"></i><span>${escapeHtml(view.busyLabel || 'Building the encounter…')}</span><button type="button" class="rt-tc-ghost" data-trad-action="abort-agent">Stop</button></div>` : '';
    return `<div class="rt-tc-empty">
        <div class="rt-tc-empty-art" aria-hidden="true"><span>⚔</span><span>✦</span><span>◈</span></div>
        <div class="rt-tc-kicker">Traditional Combat</div>
        <h2>No encounter on the board</h2>
        <p>Build a turn-based encounter from your party and the active <code>[COMBAT]</code> block. There is no grid: choose a skill and a target, and the engine resolves it.</p>
        ${error}
        ${loading}
        <div class="rt-tc-empty-actions">
            <button type="button" class="rt-tc-primary" data-trad-action="start" ${view.busy ? 'disabled' : ''}>Start encounter</button>
            <button type="button" class="rt-tc-ghost" data-trad-action="settings">Combat settings</button>
            <button type="button" class="rt-tc-ghost" data-trad-action="close">Close</button>
        </div>
        <div class="rt-tc-empty-foot">Uses your State Tracker memo for party, enemies, stats, skills, and items. Configure the connection and prompts in Settings → Combat → Traditional Combat.</div>
    </div>`;
}

/**
 * @param {object|null} state
 * @param {object} view
 * @returns {string}
 */
export function buildTraditionalCombatMarkup(state, view = {}) {
    const safeView = {
        selectedUnitId: '',
        activeUnitId: '',
        mode: '',
        selectedSkillId: '',
        selectedItemId: '',
        targetIds: [],
        targetLabels: {},
        busy: false,
        busyLabel: '',
        abortable: false,
        error: '',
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
                <div class="rt-tc-empty-art" aria-hidden="true"><span>⚔</span><span>✦</span><span>◈</span></div>
                <div class="rt-tc-kicker">Traditional Combat</div>
                <h2>Designing the encounter…</h2>
                <p>The encounter architect is building opposition from the current scene and the player's declaration. Combat actions are disabled until the roster is ready.</p>
                ${error}
                <div class="rt-tc-loading"><i class="rt-tc-spinner" aria-hidden="true"></i><span>Designing the encounter…</span></div>
                <div class="rt-tc-empty-actions">
                    <button type="button" class="rt-tc-ghost" data-trad-action="use-fallback">Use local roster</button>
                </div>
            </div>
        </div>`;
    }

    const players = state.units.filter(unit => unit.side === 'player');
    const enemies = state.units.filter(unit => unit.side === 'enemy');
    const allies = state.units.filter(unit => unit.side === 'ally');

    return `<div class="rt-tc-shell rt-trad-shell">
        ${renderHeader(state, safeView)}
        ${renderObserverBanner(state, safeView)}
        <div class="rt-tc-body rt-trad-body">
            <div class="rt-trad-main">
                ${renderTelegraphBanner(state)}
                ${renderDeploymentPanel(state, safeView)}
                <section class="rt-trad-team rt-trad-team-player">
                    <div class="rt-trad-team-title"><span class="rt-tc-side-dot rt-tc-side-player"></span>Party</div>
                    ${renderRowGroupedSide(state, players, 'player', safeView, 'No party members found.')}
                </section>
                ${allies.length ? `<section class="rt-trad-team rt-trad-team-ally">
                    <div class="rt-trad-team-title"><span class="rt-tc-side-dot rt-tc-side-ally"></span>Allies</div>
                    ${renderRowGroupedSide(state, allies, 'ally', safeView, '')}
                </section>` : ''}
                <section class="rt-trad-team rt-trad-team-enemy">
                    <div class="rt-trad-team-title"><span class="rt-tc-side-dot rt-tc-side-enemy"></span>Enemies</div>
                    ${renderRowGroupedSide(state, enemies, 'enemy', safeView, 'No enemies remaining.')}
                </section>
                ${renderTurnControls(state, safeView)}
                ${renderPending(state, safeView)}
                ${renderBusy(state, safeView)}
            </div>
            <aside class="rt-tc-sidebar rt-trad-sidebar">
                ${state.turnStyle === 'initiative' ? renderInitiativeRail(state, safeView) : ''}
                ${renderSelectedPanel(state, safeView)}
                <div class="rt-tc-subpane">
                    <div class="rt-tc-subtitle">Combat log</div>
                    <div class="rt-tc-log">
                        <div class="rt-tc-log-list">${renderLog(state)}</div>
                    </div>
                </div>
            </aside>
        </div>
        ${safeView.dismissResult ? '' : renderOutcome(state)}
    </div>`;
}
