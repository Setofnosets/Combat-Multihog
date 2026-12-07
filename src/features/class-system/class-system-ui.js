/**
 * class-system-ui.js — pure HTML builder for the Dynamic Class Codex,
 * interactive Class Codex modal controller, and Settings UI bindings for the
 * opt-in Dynamic Class System.
 *
 * Notice: `classSystemAllowLewdClasses` is strictly independent and never
 * reads, checks, disables, or mutates any separate combat module setting.
 */

import {
    CLASS_MASTERY_TIERS,
    CLASS_MAX_CUMULATIVE_SAVE_BONUS,
    CLASS_MAX_CUMULATIVE_SKILL_BONUS,
    areClassNamesEquivalent,
    getMasteryTier,
    getMasteryTierIndex,
    sanitizeClassDisplayName,
} from './class-system-constants.js';
import {
    createEmptyClassSystemState,
    getClassSystemState,
    setClassSystemState,
} from './class-system-store.js';
import {
    advanceAmbitionStep,
    clearClassAmbition,
    closeAmbitionHook,
    completeCapstoneTrial,
    computeActiveClassLoadout,
    evaluateAmbitionStatus,
    evaluateClassTransitionEligibility,
    findCompanionEntry,
    removeAmbitionHook,
    setClassAmbition,
    syncClassLoadoutToRegistry,
    transitionClass,
} from './class-system-engine.js';
import {
    buildFallbackClassCard,
    compileAmbitionChecklistWithAgent,
    compileClassCardWithAgent,
    discoverClassOptionsWithAgent,
} from './class-system-compiler.js';
import {
    buildClassSystemMemoBlock,
    extractPcIdentityFromMemo,
    replaceClassSystemBlock,
    syncClassSkillsIntoMemo,
    syncCompanionClassHeaderInPartyMemo,
} from './class-system-memo.js';
import { DEFAULT_CLASS_SYSTEM_GM_PROMPT } from './class-system-prompts.js';
import {
    getAvailableLorebookNames,
    normalizeLorebookFilterList,
    summarizeClassLorebookSelection,
} from './class-system-lorebooks.js';
import {
    ensureSkillRegistry,
    findSkillClass,
    normalizeSkillKey,
    slugifySkill,
    upsertSkillClass,
} from '../skill-registry/skill-registry.js';

const CODEX_OVERLAY_ID = 'rt-class-codex-overlay';
const CODEX_STYLE_ID = 'rt-class-codex-fallback-styles';
const CLASS_SYSTEM_CHANGED_EVENT = 'rt_class_system_changed';
export const FLOATING_WIDGET_ID = 'rt-class-floating-widget';
export const WIDGET_POS_STORAGE_KEY = 'rt_class_widget_pos';
export const WIDGET_COLLAPSED_STORAGE_KEY = 'rt_class_widget_collapsed';

let _activeKeydownHandler = null;
let _activeModalSession = null;
let _widgetDeps = {};
let _widgetChangeListener = null;
let _widgetResizeListener = null;
let _widgetDragCleanup = null;

/**
 * Pure HTML escaper (zero DOM dependency).
 * @param {any} value
 * @returns {string}
 */
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function cleanStr(value, max = 240) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function titleCase(value) {
    const text = cleanStr(value, 60);
    if (!text) return '';
    return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
}

function formatTierBonus(bonus) {
    if (!bonus || typeof bonus !== 'object' || !bonus.target) return '';
    const val = Math.max(1, Math.round(Number(bonus.value) || 1));
    if (bonus.type === 'save') {
        return `+${val} ${String(bonus.target).toUpperCase()} Save`;
    }
    return `+${val} ${String(bonus.target)}`;
}

function formatSkillBadges(skill) {
    if (!skill || typeof skill !== 'object') return [];
    const mech = skill.mechanics || {};
    const badges = [];
    if (mech.passive || skill.passive || skill.intent === 'passive') badges.push('Passive');
    else if (mech.noncombat || skill.noncombat || skill.intent === 'noncombat') badges.push('Noncombat');
    else if (mech.utility || skill.utility || skill.intent === 'utility') badges.push('Utility');
    if (mech.resource === 'willpower' || mech.resource === 'both') badges.push('Willpower');
    if (mech.bonusAction) badges.push('Bonus Action');
    if (!mech.passive && !mech.unlimited && Number(mech.maxUses) > 0) {
        badges.push(`${Math.round(Number(mech.maxUses))}/rest`);
    }
    return badges;
}

function renderProgressionSummary(progression) {
    if (!progression || typeof progression !== 'object') return '';
    const combatTier = titleCase(progression.combatTier || 'medium');
    const hitDie = progression.hitDie || 'd8';
    const favoredSaves = Array.isArray(progression.favoredSaves) && progression.favoredSaves.length
        ? progression.favoredSaves.map(s => String(s).toUpperCase()).join(' / ')
        : '—';
    const preferredRow = titleCase(progression.preferredRow || 'front');
    const primaryStats = Array.isArray(progression.primaryStats) && progression.primaryStats.length
        ? progression.primaryStats.join(' / ')
        : '—';

    return `<div class="rt-cs-progression-grid">
        <div class="rt-cs-stat-chip"><span class="rt-cs-stat-label">Combat Tier</span><span class="rt-cs-stat-value">${escapeHtml(combatTier)}</span></div>
        <div class="rt-cs-stat-chip"><span class="rt-cs-stat-label">Hit Die</span><span class="rt-cs-stat-value">${escapeHtml(hitDie)}</span></div>
        <div class="rt-cs-stat-chip"><span class="rt-cs-stat-label">Favored Saves</span><span class="rt-cs-stat-value">${escapeHtml(favoredSaves)}</span></div>
        <div class="rt-cs-stat-chip"><span class="rt-cs-stat-label">Preferred Row</span><span class="rt-cs-stat-value">${escapeHtml(preferredRow)}</span></div>
        <div class="rt-cs-stat-chip"><span class="rt-cs-stat-label">Primary Stats</span><span class="rt-cs-stat-value">${escapeHtml(primaryStats)}</span></div>
    </div>`;
}

function renderUnlockTrack(card, currentTierIdx, showUnlockStates = true) {
    const unlocks = card?.unlocks && typeof card.unlocks === 'object' ? card.unlocks : {};
    const rows = CLASS_MASTERY_TIERS.map((tier, idx) => {
        const tierData = unlocks[tier.id] || null;
        const isUnlocked = showUnlockStates && idx <= currentTierIdx;
        const stateClass = showUnlockStates
            ? (isUnlocked ? 'rt-cs-tier-unlocked' : 'rt-cs-tier-upcoming')
            : 'rt-cs-tier-preview';
        const stateLabel = showUnlockStates
            ? (isUnlocked ? 'Unlocked' : `Upcoming (${tier.min}/100)`)
            : `${tier.min}/100`;

        const skill = tierData?.skill || null;
        const bonusText = formatTierBonus(tierData?.bonus);
        const capstoneTrial = tier.id === 'mastered' ? cleanStr(tierData?.capstoneTrial, 300) : '';
        const badges = formatSkillBadges(skill);

        const skillHtml = skill?.name
            ? `<div class="rt-cs-tier-skill">
                <span class="rt-cs-tier-skill-name">${escapeHtml(skill.name)}</span>
                ${badges.map(b => `<span class="rt-cs-mini-badge">${escapeHtml(b)}</span>`).join('')}
                ${skill.brief ? `<div class="rt-cs-tier-skill-brief">${escapeHtml(skill.brief)}</div>` : ''}
            </div>`
            : `<div class="rt-cs-tier-empty">No skill compiled for this tier.</div>`;

        const bonusHtml = bonusText
            ? `<span class="rt-cs-bonus-pill">${escapeHtml(bonusText)}</span>`
            : '';

        const trialHtml = capstoneTrial
            ? `<div class="rt-cs-capstone-trial-note"><strong>Capstone Trial:</strong> ${escapeHtml(capstoneTrial)}</div>`
            : '';

        return `<div class="rt-cs-tier-item ${stateClass}" data-tier-id="${escapeHtml(tier.id)}">
            <div class="rt-cs-tier-item-head">
                <span class="rt-cs-tier-name">${escapeHtml(tier.label)}</span>
                <div class="rt-cs-tier-meta">
                    ${bonusHtml}
                    <span class="rt-cs-tier-state">${escapeHtml(stateLabel)}</span>
                </div>
            </div>
            ${skillHtml}
            ${trialHtml}
        </div>`;
    });

    return `<div class="rt-cs-tier-list">${rows.join('')}</div>`;
}

function renderInlineClassEditor(editingClassId, state, registry) {
    const cleanId = slugifySkill(editingClassId, '');
    if (!cleanId) return '';
    const existingCard = registry ? findSkillClass(registry, cleanId) : null;
    const historyEntry = state?.history?.[cleanId] || null;
    const className = existingCard?.name
        || (state?.activeClassId === cleanId ? state.activeClassName : '')
        || historyEntry?.name
        || cleanId;

    const brief = existingCard?.brief || '';
    const combatTier = existingCard?.progression?.combatTier || 'medium';
    const hitDie = existingCard?.progression?.hitDie || 'd8';
    const preferredRow = existingCard?.progression?.preferredRow || 'front';
    const capstoneTrial = existingCard?.unlocks?.mastered?.capstoneTrial || '';

    const opt = (val, current, label) =>
        `<option value="${escapeHtml(val)}"${val === current ? ' selected' : ''}>${escapeHtml(label)}</option>`;

    return `<div class="rt-cs-editor" data-cs-editor="1" data-class-id="${escapeHtml(cleanId)}" data-class-name="${escapeHtml(className)}">
        <div class="rt-cs-editor-head">
            <strong>Edit Class Card — ${escapeHtml(className)}</strong>
        </div>
        <div class="rt-cs-editor-grid">
            <label class="rt-cs-field rt-cs-field-full">
                <span>Brief</span>
                <textarea class="rt-cs-input" name="brief" data-cs-field="brief" rows="2">${escapeHtml(brief)}</textarea>
            </label>
            <label class="rt-cs-field">
                <span>Combat Tier</span>
                <select class="rt-cs-input" name="combatTier" data-cs-field="combatTier">
                    ${opt('low', combatTier, 'Low')}
                    ${opt('medium', combatTier, 'Medium')}
                    ${opt('high', combatTier, 'High')}
                </select>
            </label>
            <label class="rt-cs-field">
                <span>Hit Die</span>
                <select class="rt-cs-input" name="hitDie" data-cs-field="hitDie">
                    ${opt('d6', hitDie, 'd6')}
                    ${opt('d8', hitDie, 'd8')}
                    ${opt('d10', hitDie, 'd10')}
                    ${opt('d12', hitDie, 'd12')}
                </select>
            </label>
            <label class="rt-cs-field">
                <span>Preferred Row</span>
                <select class="rt-cs-input" name="preferredRow" data-cs-field="preferredRow">
                    ${opt('front', preferredRow, 'Front')}
                    ${opt('back', preferredRow, 'Back')}
                </select>
            </label>
            <label class="rt-cs-field rt-cs-field-full">
                <span>Capstone Trial</span>
                <input type="text" class="rt-cs-input" name="capstoneTrial" data-cs-field="capstoneTrial" value="${escapeHtml(capstoneTrial)}" placeholder="Describe the defining mastery trial…" />
            </label>
        </div>
        <div class="rt-cs-editor-actions">
            <button type="button" class="rt-cs-btn rt-cs-btn-primary" data-cs-action="save-card" data-class-id="${escapeHtml(cleanId)}" data-class-name="${escapeHtml(className)}">Save Card</button>
            <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="cancel-edit">Cancel</button>
        </div>
    </div>`;
}

function renderActiveClassSection(state, registry, options) {
    const activeName = cleanStr(state?.activeClassName, 80);
    if (!activeName) {
        const standaloneEditor = options.editingClassId
            ? renderInlineClassEditor(options.editingClassId, state, registry)
            : '';
        return `<section class="rt-cs-section rt-cs-active-section">
            <div class="rt-cs-section-head"><h3>Active Class</h3></div>
            <div class="rt-cs-empty">No active class is tracked for this chat yet. Create a character with the Dynamic Class System enabled or trigger a class event in play.</div>
            ${standaloneEditor}
        </section>`;
    }

    const activeId = state.activeClassId || slugifySkill(activeName, 'class');
    const card = registry ? (findSkillClass(registry, activeId) || findSkillClass(registry, activeName)) : null;
    const mastery = Math.max(0, Math.min(100, Math.round(Number(state.mastery) || 0)));
    const tier = getMasteryTier(mastery);
    const tierIdx = getMasteryTierIndex(mastery);
    const isEditingActive = slugifySkill(options.editingClassId || '', '') === activeId;

    const capstoneTrialText = cleanStr(card?.unlocks?.mastered?.capstoneTrial, 300);
    const capstoneBanner = state.capstonePending
        ? `<div class="rt-cs-banner rt-cs-banner-capstone">
            <div class="rt-cs-banner-text">
                <strong>Capstone Trial Ready (99/100)</strong>
                <span>${escapeHtml(capstoneTrialText || `Complete a defining mastery trial as ${activeName} to unlock 100/100 Mastery.`)}</span>
            </div>
            <button type="button" class="rt-cs-btn rt-cs-btn-primary" data-cs-action="complete-capstone">Complete Capstone Trial</button>
        </div>`
        : '';

    const forcedBanner = state.forcedArc?.className
        ? `<div class="rt-cs-banner rt-cs-banner-forced">
            <div class="rt-cs-banner-text">
                <strong>Forced Class Arc: ${escapeHtml(state.forcedArc.className)}</strong>
                <span>${state.forcedArc.cause ? `${escapeHtml(state.forcedArc.cause)} · ` : ''}${state.forcedArc.suppressPriorTraits ? 'Prior class traits suppressed' : 'Prior class traits active'}</span>
            </div>
        </div>`
        : '';

    const cardBodyHtml = card
        ? `${card.brief ? `<p class="rt-cs-brief">${escapeHtml(card.brief)}</p>` : ''}
            ${renderProgressionSummary(card.progression)}
            <div class="rt-cs-subhead">Mastery Unlock Track</div>
            ${renderUnlockTrack(card, tierIdx, true)}`
        : `<div class="rt-cs-empty">Class Card not compiled yet. Click <strong>Compile / Refresh Card</strong> to generate progression, tiered unlocks, and promotion paths.</div>`;

    const editorHtml = isEditingActive
        ? renderInlineClassEditor(activeId, state, registry)
        : '';

    const kindBadge = card?.kind && card.kind !== 'base'
        ? `<span class="rt-cs-mini-badge">${escapeHtml(titleCase(card.kind))}</span>`
        : '';

    return `<section class="rt-cs-section rt-cs-active-section">
        <div class="rt-cs-section-head">
            <div class="rt-cs-title-group">
                <h3 class="rt-cs-active-name">${escapeHtml(activeName)}</h3>
                <span class="rt-cs-tier-badge rt-cs-tier-${escapeHtml(tier.id)}">${escapeHtml(tier.label)}</span>
                ${kindBadge}
            </div>
            <div class="rt-cs-head-actions">
                <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="compile-class" data-class-id="${escapeHtml(activeId)}" data-class-name="${escapeHtml(activeName)}">Compile / Refresh Card</button>
                <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="edit-card" data-class-id="${escapeHtml(activeId)}" data-class-name="${escapeHtml(activeName)}">${isEditingActive ? 'Close Editor' : 'Edit Card'}</button>
            </div>
        </div>
        <div class="rt-cs-mastery-row">
            <div class="rt-cs-bar-wrap" role="progressbar" aria-valuenow="${mastery}" aria-valuemin="0" aria-valuemax="100">
                <div class="rt-cs-bar-fill" style="width:${mastery}%;"></div>
            </div>
            <span class="rt-cs-mastery-label">${mastery}/100</span>
        </div>
        ${capstoneBanner}
        ${forcedBanner}
        ${editorHtml}
        ${cardBodyHtml}
    </section>`;
}

function renderInspectedClassSection(state, registry, options) {
    const inspectedId = slugifySkill(options.inspectedClassId || '', '');
    const activeId = slugifySkill(state?.activeClassId || '', '');
    if (!inspectedId || inspectedId === activeId) {
        // If editing a non-active class without inspected preview, still render its inline editor.
        const editingId = slugifySkill(options.editingClassId || '', '');
        if (editingId && editingId !== activeId) {
            return `<section class="rt-cs-section rt-cs-inspect-section">
                ${renderInlineClassEditor(editingId, state, registry)}
            </section>`;
        }
        return '';
    }

    const card = registry ? findSkillClass(registry, inspectedId) : null;
    const displayName = card?.name || cleanStr(options.inspectedClassName, 80) || inspectedId;
    const isEditingThis = slugifySkill(options.editingClassId || '', '') === inspectedId;
    const hist = state?.history?.[inspectedId] || null;
    const histTierIdx = hist ? getMasteryTierIndex(hist.mastery) : -1;

    return `<section class="rt-cs-section rt-cs-inspect-section">
        <div class="rt-cs-section-head">
            <div class="rt-cs-title-group">
                <h3>Inspecting: ${escapeHtml(displayName)}</h3>
                ${card?.kind ? `<span class="rt-cs-mini-badge">${escapeHtml(titleCase(card.kind))}</span>` : ''}
            </div>
            <div class="rt-cs-head-actions">
                <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="compile-class" data-class-id="${escapeHtml(inspectedId)}" data-class-name="${escapeHtml(displayName)}">Compile / Refresh Card</button>
                <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="edit-card" data-class-id="${escapeHtml(inspectedId)}" data-class-name="${escapeHtml(displayName)}">${isEditingThis ? 'Close Editor' : 'Edit Card'}</button>
                <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="close-inspect">Close Preview</button>
            </div>
        </div>
        ${isEditingThis ? renderInlineClassEditor(inspectedId, state, registry) : ''}
        ${card
            ? `${card.brief ? `<p class="rt-cs-brief">${escapeHtml(card.brief)}</p>` : ''}
                ${card.parents?.length ? `<div class="rt-cs-meta-line"><strong>Parents:</strong> ${escapeHtml(card.parents.join(' + '))}</div>` : ''}
                ${renderProgressionSummary(card.progression)}
                ${renderUnlockTrack(card, histTierIdx, !!hist)}`
            : `<div class="rt-cs-empty">No compiled Class Card stored for ${escapeHtml(displayName)} yet.</div>`}
    </section>`;
}

function eligTargetWasSealed(state, targetId, targetName) {
    const history = state?.history;
    if (!history || typeof history !== 'object') return false;
    if (targetId && history[targetId]?.reclaimLocked === true) return true;
    for (const entry of Object.values(history)) {
        if (!entry || entry.reclaimLocked !== true) continue;
        if (targetId && entry.classId === targetId) return true;
        if (targetName && areClassNamesEquivalent(entry.name || entry.classId, targetName)) return true;
    }
    return false;
}

function findRosterItemForEvaluation(state, targetId, targetName, preferredKind = '') {
    const roster = state?.roster;
    if (!roster || typeof roster !== 'object') return null;
    const bucketMap = {
        promotion: 'promotions',
        hybrid: 'hybrids',
        discoverable: 'discoverables',
    };
    const allBuckets = ['promotions', 'hybrids', 'discoverables'];
    const preferredBucket = preferredKind && bucketMap[preferredKind] ? bucketMap[preferredKind] : '';
    const order = preferredBucket
        ? [preferredBucket, ...allBuckets.filter(b => b !== preferredBucket)]
        : allBuckets;
    const nameKey = normalizeSkillKey(targetName);
    for (const bucket of order) {
        const list = Array.isArray(roster[bucket]) ? roster[bucket] : [];
        const hit = list.find(item =>
            slugifySkill(item.classId || item.name, '') === targetId
            || (nameKey && normalizeSkillKey(item.name) === nameKey)
            || (targetName && areClassNamesEquivalent(item.name || item.classId, targetName)),
        );
        if (hit) {
            const kind = bucket === 'promotions' ? 'promotion' : (bucket === 'hybrids' ? 'hybrid' : 'discoverable');
            return { item: hit, kind };
        }
    }
    return null;
}

function renderAmbitionSection(state, evalCtx = {}) {
    const ambition = state?.ambition;
    if (!ambition || !ambition.targetName) {
        return `<section class="rt-cs-section rt-cs-ambition-section">
            <div class="rt-cs-section-head">
                <h3>Pinned Ambition</h3>
                <span class="rt-cs-status-badge rt-cs-status-idle">None</span>
            </div>
            <p class="rt-cs-hint">Pin a Promotion, Hybrid, Discoverable, or custom goal to generate a 2–4 step unlock checklist and organic narrative hooks.</p>
            <div class="rt-cs-custom-ambition">
                <input type="text" id="rt-cs-custom-ambition-input" class="rt-cs-input" data-cs-input="custom-ambition" placeholder="Enter target class or custom ambition…" />
                <button type="button" class="rt-cs-btn rt-cs-btn-primary" data-cs-action="pin-custom-ambition">Pin Custom Ambition</button>
            </div>
        </section>`;
    }

    const steps = Array.isArray(ambition.steps) ? ambition.steps : [];
    const doneCount = steps.filter(s => s.done).length;
    const totalCount = steps.length;
    const status = ambition.status === 'ready' ? 'ready' : (ambition.status === 'blocked' ? 'blocked' : 'active');
    const statusLabel = status === 'ready' ? 'Ready' : (status === 'blocked' ? 'Blocked' : 'Active');
    const targetId = ambition.targetClassId || slugifySkill(ambition.targetName, 'class');
    const transitionType = ambition.kind === 'promotion'
        ? 'promotion'
        : (ambition.kind === 'hybrid' ? 'hybrid' : 'change');

    const blockedHtml = status === 'blocked'
        ? `<div class="rt-cs-banner rt-cs-banner-blocked">
            <strong>Blocked:</strong> ${escapeHtml(ambition.blockedReason || 'Original route lost — needs an alternate path.')}
        </div>`
        : '';

    const stepsHtml = steps.length
        ? `<div class="rt-cs-ambition-steps">${steps.map(step => {
            const checked = step.done === true;
            const mark = checked ? '✓' : '○';
            const typeLabel = step.type === 'mechanical' ? 'Auto' : 'Story';
            return `<button type="button" class="rt-cs-ambition-step${checked ? ' is-done' : ''}" data-cs-action="toggle-step" data-step-id="${escapeHtml(step.id)}" data-step-type="${escapeHtml(step.type || 'narrative')}" aria-pressed="${checked ? 'true' : 'false'}">
                <span class="rt-cs-step-mark">${mark}</span>
                <span class="rt-cs-step-body">
                    <span class="rt-cs-step-label">${escapeHtml(step.label)}</span>
                    ${step.completedNote ? `<span class="rt-cs-step-note">${escapeHtml(step.completedNote)}</span>` : ''}
                </span>
                <span class="rt-cs-mini-badge">${escapeHtml(typeLabel)}</span>
            </button>`;
        }).join('')}</div>`
        : `<div class="rt-cs-empty">No checklist steps compiled yet.</div>`;

    let readyTransitionBtn = '';
    if (status === 'ready') {
        const ambKind = ['promotion', 'hybrid', 'discoverable', 'reclaim'].includes(ambition.kind)
            ? ambition.kind
            : 'change';
        const rosterHit = ambKind === 'reclaim'
            ? null
            : findRosterItemForEvaluation(state, targetId, ambition.targetName, ambKind);
        const ambParents = Array.isArray(rosterHit?.item?.parents) ? rosterHit.item.parents.filter(Boolean) : [];
        const ambElig = evaluateClassTransitionEligibility(state, {
            kind: rosterHit?.kind || ambKind,
            classId: targetId,
            className: ambition.targetName,
            status: rosterHit?.item?.status || 'ready',
            condition: rosterHit?.item?.condition || '',
            parents: ambParents,
            reason: rosterHit?.item?.reason || '',
        }, evalCtx) || { allowed: true, locked: false, bypassActive: false, softWarning: '', reasons: [], missingSummary: '' };
        const ambDisabledAttr = ambElig.locked ? ' disabled' : '';
        const ambSoftWarnAttr = ambElig.allowed && ambElig.softWarning
            ? ` data-soft-warning="${escapeHtml(ambElig.softWarning)}"`
            : '';
        const ambTitleAttr = ambElig.locked
            ? ` title="${escapeHtml((ambElig.reasons || []).join(' · '))}"`
            : (ambElig.bypassActive
                ? ' title="Sandbox Mode: transition gates bypassed"'
                : (ambElig.allowed && ambElig.softWarning
                    ? ` title="${escapeHtml('Narrative condition: ' + ambElig.softWarning)}"`
                    : ''));
        const ambParentsAttr = ambParents.length
            ? ` data-parents="${escapeHtml(ambParents.join('|'))}"`
            : '';
        const ambGateChip = ambElig.locked && ambElig.missingSummary
            ? `<span class="rt-cs-gate-chip">🔒 ${escapeHtml(ambElig.missingSummary)}</span>`
            : '';
        const btnLabel = ambKind === 'reclaim' ? 'Reclaim & Re-equip' : 'Transition (Safe Zone)';
        readyTransitionBtn = `${ambGateChip}<button type="button" class="rt-cs-btn rt-cs-btn-primary" data-cs-action="transition-class" data-class-id="${escapeHtml(targetId)}" data-class-name="${escapeHtml(ambition.targetName)}" data-transition-type="${escapeHtml(transitionType)}" data-roster-kind="${escapeHtml(rosterHit?.kind || ambKind)}"${ambParentsAttr}${ambDisabledAttr}${ambSoftWarnAttr}${ambTitleAttr}>${btnLabel}</button>`;
    }

    const collectedHooks = [];
    for (const step of steps) {
        const stepHooks = Array.isArray(step?.hooks) ? step.hooks : [];
        for (const hook of stepHooks) {
            if (!hook || !hook.summary) continue;
            collectedHooks.push({
                ...hook,
                stepId: step.id || '',
                stepLabel: step.label || step.id || 'Step',
            });
        }
    }
    const unlinkedHooks = Array.isArray(ambition.hooks) ? ambition.hooks : [];
    for (const hook of unlinkedHooks) {
        if (!hook || !hook.summary) continue;
        collectedHooks.push({
            ...hook,
            stepId: '',
            stepLabel: 'General',
        });
    }

    const totalHooksCount = collectedHooks.length;
    const activeHooksCount = collectedHooks.filter(h => (h.status || 'active') === 'active').length;
    const closedHooksCount = totalHooksCount - activeHooksCount;

    const hooksDrawerHtml = totalHooksCount > 0
        ? `<details class="rt-cs-hooks-drawer">
            <summary class="rt-cs-hooks-summary">Planted Hooks (Spoiler) — ${activeHooksCount} active${closedHooksCount ? `, ${closedHooksCount} closed` : ''}</summary>
            <div class="rt-cs-hook-list">${collectedHooks.map(hook => {
                const hookStatus = hook.status === 'resolved'
                    ? 'resolved'
                    : (hook.status === 'closed' ? 'closed' : 'active');
                const hookStatusLabel = titleCase(hookStatus);
                const stepBadgeText = hook.stepId ? hook.stepId : 'General';
                const reasonHtml = hookStatus !== 'active' && hook.closedReason
                    ? `<div class="rt-cs-hook-reason">${escapeHtml(hook.closedReason)}</div>`
                    : '';
                const closeBtnHtml = hookStatus === 'active'
                    ? `<button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="close-hook" data-hook-id="${escapeHtml(hook.id || '')}" data-step-id="${escapeHtml(hook.stepId || '')}">Close</button>`
                    : '';
                return `<div class="rt-cs-hook-item rt-cs-hook-item-${escapeHtml(hookStatus)}" data-hook-id="${escapeHtml(hook.id || '')}">
                    <div class="rt-cs-hook-main">
                        <div class="rt-cs-hook-meta">
                            <span class="rt-cs-status-badge rt-cs-hook-status-${escapeHtml(hookStatus)}">${escapeHtml(hookStatusLabel)}</span>
                            <span class="rt-cs-mini-badge rt-cs-hook-step-badge" title="${escapeHtml(hook.stepLabel || stepBadgeText)}">${escapeHtml(stepBadgeText)}</span>
                        </div>
                        <div class="rt-cs-hook-summary-text">${escapeHtml(hook.summary)}</div>
                        ${reasonHtml}
                    </div>
                    <div class="rt-cs-hook-actions">
                        ${closeBtnHtml}
                        <button type="button" class="rt-cs-btn rt-cs-btn-danger" data-cs-action="remove-hook" data-hook-id="${escapeHtml(hook.id || '')}" data-step-id="${escapeHtml(hook.stepId || '')}">Remove</button>
                    </div>
                </div>`;
            }).join('')}</div>
        </details>`
        : '';

    return `<section class="rt-cs-section rt-cs-ambition-section">
        <div class="rt-cs-section-head">
            <div class="rt-cs-title-group">
                <h3>Ambition: ${escapeHtml(ambition.targetName)}</h3>
                <span class="rt-cs-count-badge">${doneCount}/${totalCount}</span>
                <span class="rt-cs-status-badge rt-cs-status-${escapeHtml(status)}">${escapeHtml(statusLabel)}</span>
            </div>
            <div class="rt-cs-head-actions">
                ${readyTransitionBtn}
                <button type="button" class="rt-cs-btn rt-cs-btn-danger" data-cs-action="clear-ambition">Clear Ambition</button>
            </div>
        </div>
        ${blockedHtml}
        ${stepsHtml}
        ${hooksDrawerHtml}
    </section>`;
}

function renderRosterBucket(title, items, bucketKind, transitionType, includeParents, state = null, evalCtx = {}) {
    const list = Array.isArray(items) ? items : [];
    const rowsHtml = list.length
        ? list.map(item => {
            const classId = item.classId || slugifySkill(item.name, 'class');
            const status = cleanStr(item.status || 'available', 24).toLowerCase();
            const statusLabel = titleCase(status);
            const parents = Array.isArray(item.parents) ? item.parents.filter(Boolean) : [];
            const parentsHtml = includeParents && parents.length
                ? `<div class="rt-cs-roster-parents">Combines: ${escapeHtml(parents.join(' + '))}</div>`
                : '';
            const conditionText = status === 'lost'
                ? (item.reason || item.condition || 'Path lost')
                : (item.condition || '');
            const conditionHtml = conditionText
                ? `<div class="rt-cs-roster-cond">${escapeHtml(conditionText)}</div>`
                : '';
            const elig = evaluateClassTransitionEligibility(state, {
                kind: bucketKind,
                classId,
                className: item.name,
                status,
                condition: item.condition,
                parents,
                reason: item.reason,
            }, evalCtx) || {
                allowed: status !== 'lost',
                locked: status === 'lost',
                bypassActive: false,
                softWarning: '',
                reasons: [],
                missingSummary: '',
            };
            const disabledAttr = elig.locked ? ' disabled' : '';
            const softWarnAttr = elig.allowed && elig.softWarning
                ? ` data-soft-warning="${escapeHtml(elig.softWarning)}"`
                : '';
            const titleAttr = elig.locked
                ? ` title="${escapeHtml((elig.reasons || []).join(' · '))}"`
                : (elig.bypassActive
                    ? ' title="Sandbox Mode: transition gates bypassed"'
                    : (elig.allowed && elig.softWarning
                        ? ` title="${escapeHtml('Narrative condition: ' + elig.softWarning)}"`
                        : ''));
            const gateChipHtml = elig.locked && elig.missingSummary
                ? `<div class="rt-cs-gate-chip">🔒 ${escapeHtml(elig.missingSummary)}</div>`
                : '';

            return `<div class="rt-cs-roster-item rt-cs-roster-status-${escapeHtml(status)}" data-class-id="${escapeHtml(classId)}">
                <div class="rt-cs-roster-info">
                    <div class="rt-cs-roster-head">
                        <strong class="rt-cs-roster-name">${escapeHtml(item.name)}</strong>
                        <span class="rt-cs-status-badge rt-cs-status-${escapeHtml(status)}">${escapeHtml(statusLabel)}</span>
                    </div>
                    ${parentsHtml}
                    ${conditionHtml}
                    ${gateChipHtml}
                </div>
                <div class="rt-cs-roster-actions">
                    <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="pin-ambition" data-class-id="${escapeHtml(classId)}" data-class-name="${escapeHtml(item.name)}" data-roster-kind="${escapeHtml(bucketKind)}" data-condition="${escapeHtml(item.condition || '')}" data-parents="${escapeHtml(parents.join('|'))}">Pin Ambition</button>
                    <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="inspect-class" data-class-id="${escapeHtml(classId)}" data-class-name="${escapeHtml(item.name)}" data-roster-kind="${escapeHtml(bucketKind)}" data-parents="${escapeHtml(parents.join('|'))}">Inspect / Compile</button>
                    <button type="button" class="rt-cs-btn rt-cs-btn-primary" data-cs-action="transition-class" data-class-id="${escapeHtml(classId)}" data-class-name="${escapeHtml(item.name)}" data-transition-type="${escapeHtml(transitionType)}" data-roster-kind="${escapeHtml(bucketKind)}" data-parents="${escapeHtml(parents.join('|'))}"${disabledAttr}${softWarnAttr}${titleAttr}>Transition (Safe Zone)</button>
                </div>
            </div>`;
        }).join('')
        : `<div class="rt-cs-empty-inline">None discovered yet.</div>`;

    return `<div class="rt-cs-roster-group">
        <div class="rt-cs-subhead">${escapeHtml(title)}</div>
        <div class="rt-cs-roster-list">${rowsHtml}</div>
    </div>`;
}

function renderRosterSection(state, evalCtx = {}) {
    const roster = state?.roster || { promotions: [], hybrids: [], discoverables: [] };
    return `<section class="rt-cs-section rt-cs-roster-section">
        <div class="rt-cs-section-head">
            <h3>Living Class Roster</h3>
            <div class="rt-cs-head-actions">
                <button type="button" class="rt-cs-btn rt-cs-btn-primary" data-cs-action="discover-classes">🔍 Discover Classes</button>
            </div>
        </div>
        ${renderRosterBucket('Promotion Paths', roster.promotions, 'promotion', 'promotion', false, state, evalCtx)}
        ${renderRosterBucket('Hybrid Classes', roster.hybrids, 'hybrid', 'hybrid', true, state, evalCtx)}
        ${renderRosterBucket('Discoverable Classes', roster.discoverables, 'discoverable', 'change', false, state, evalCtx)}
    </section>`;
}

function renderMasteredAndHistorySection(state, registry, evalCtx = {}) {
    const loadout = computeActiveClassLoadout(state, registry);
    const capstoneByClass = new Map(
        (loadout.capstoneSkills || []).map(skill => [skill.sourceClassId, skill]),
    );

    const capstonesHtml = loadout.masteredClasses.length
        ? `<div class="rt-cs-capstone-list">${loadout.masteredClasses.map(entry => {
            const capSkill = capstoneByClass.get(entry.classId);
            const capName = entry.capstoneName || capSkill?.name || 'Mastery Capstone';
            const capBrief = capSkill?.brief || '';
            return `<div class="rt-cs-capstone-item">
                <div class="rt-cs-capstone-head">
                    <strong>${escapeHtml(entry.name)}</strong>
                    <span class="rt-cs-tier-badge rt-cs-tier-mastered">${escapeHtml(capName)}</span>
                </div>
                ${capBrief ? `<div class="rt-cs-capstone-brief">${escapeHtml(capBrief)}</div>` : ''}
            </div>`;
        }).join('')}</div>`
        : `<div class="rt-cs-empty-inline">No classes mastered yet. Reaching 100/100 permanently retains a class's Capstone perk.</div>`;

    const suppressedHtml = loadout.suppressedClasses.length
        ? `<div class="rt-cs-hint">Temporarily suppressed by forced arc: ${escapeHtml(loadout.suppressedClasses.map(c => c.name).join(', '))}</div>`
        : '';

    const saveBonuses = Object.entries(loadout.bonuses?.saves || {})
        .filter(([, val]) => Number(val) > 0)
        .map(([save, val]) => {
            const raw = Number(loadout.rawBonuses?.saves?.[save]) || val;
            const capTag = raw > val ? ` (capped from +${raw})` : '';
            return `+${val} ${save.toUpperCase()}${capTag}`;
        });

    const skillBonuses = Object.entries(loadout.bonuses?.skills || {})
        .filter(([, val]) => Number(val) > 0)
        .map(([skill, val]) => {
            const raw = Number(loadout.rawBonuses?.skills?.[skill]) || val;
            const capTag = raw > val ? ` (capped from +${raw})` : '';
            return `+${val} ${skill}${capTag}`;
        });

    const bonusesHtml = `<div class="rt-cs-bonuses-summary">
        <div class="rt-cs-bonus-row">
            <span class="rt-cs-bonus-label">Saves (capped at +${CLASS_MAX_CUMULATIVE_SAVE_BONUS}):</span>
            <span class="rt-cs-bonus-values">${escapeHtml(saveBonuses.length ? saveBonuses.join(', ') : 'None')}</span>
        </div>
        <div class="rt-cs-bonus-row">
            <span class="rt-cs-bonus-label">Skills (capped at +${CLASS_MAX_CUMULATIVE_SKILL_BONUS}):</span>
            <span class="rt-cs-bonus-values">${escapeHtml(skillBonuses.length ? skillBonuses.join(', ') : 'None')}</span>
        </div>
    </div>`;

    const pastClasses = Object.values(state?.history || {})
        .filter(entry => entry && entry.classId && entry.classId !== state?.activeClassId)
        .sort((a, b) => (Number(b.lastActiveAt) || 0) - (Number(a.lastActiveAt) || 0));

    const pastHtml = pastClasses.length
        ? `<div class="rt-cs-past-list">${pastClasses.map(entry => {
            const tier = getMasteryTier(entry.mastery);
            const elig = evaluateClassTransitionEligibility(state, {
                kind: 'reequip',
                classId: entry.classId,
                className: entry.name,
            }, evalCtx) || {
                allowed: true,
                locked: false,
                bypassActive: false,
                softWarning: '',
                reasons: [],
                missingSummary: '',
                isSealedClass: false,
                isReclaimReady: false,
            };
            const isSealed = entry.reclaimLocked === true;
            const isReclaimReady = isSealed && (elig.isReclaimReady === true || entry.reclaimUnlocked === true);
            const disabledAttr = elig.locked ? ' disabled' : '';
            const titleAttr = elig.locked
                ? ` title="${escapeHtml((elig.reasons || []).join(' · '))}"`
                : (elig.bypassActive ? ' title="Sandbox Mode: transition gates bypassed"' : '');
            const gateChipHtml = elig.locked && elig.missingSummary
                ? `<span class="rt-cs-gate-chip">🔒 ${escapeHtml(elig.missingSummary)}</span>`
                : '';
            const sealBadgeHtml = isSealed
                ? (isReclaimReady
                    ? '<span class="rt-cs-status-badge rt-cs-status-ready">Reclaim Ready</span>'
                    : '<span class="rt-cs-status-badge rt-cs-status-blocked">Sealed</span>')
                : '';
            const sealReasonHtml = isSealed && entry.reclaimReason
                ? `<div class="rt-cs-hint">Sealed: ${escapeHtml(entry.reclaimReason)}</div>`
                : '';
            const pinReclaimBtnHtml = isSealed && !isReclaimReady
                ? `<button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="pin-ambition" data-class-id="${escapeHtml(entry.classId)}" data-class-name="${escapeHtml(entry.name)}" data-roster-kind="reclaim" data-condition="${escapeHtml(entry.reclaimReason || '')}">Pin Reclaim Ambition</button>`
                : '';
            const reequipBtnLabel = isReclaimReady ? 'Reclaim &amp; Re-equip' : 'Re-equip';
            const reequipBtnClass = isReclaimReady ? 'rt-cs-btn rt-cs-btn-primary' : 'rt-cs-btn rt-cs-btn-secondary';
            return `<div class="rt-cs-past-item" data-class-id="${escapeHtml(entry.classId)}">
                <div class="rt-cs-past-info">
                    <strong>${escapeHtml(entry.name)}</strong>
                    <span class="rt-cs-count-badge">${Math.round(Number(entry.mastery) || 0)}/100</span>
                    <span class="rt-cs-tier-badge rt-cs-tier-${escapeHtml(tier.id)}">${escapeHtml(tier.label)}</span>
                    ${entry.mastered ? '<span class="rt-cs-mini-badge">Mastered</span>' : ''}
                    ${entry.suppressed ? '<span class="rt-cs-mini-badge rt-cs-badge-warn">Suppressed</span>' : ''}
                    ${sealBadgeHtml}
                    ${gateChipHtml}
                    ${sealReasonHtml}
                </div>
                <div class="rt-cs-roster-actions">
                    ${pinReclaimBtnHtml}
                    <button type="button" class="${reequipBtnClass}" data-cs-action="reequip-class" data-class-id="${escapeHtml(entry.classId)}" data-class-name="${escapeHtml(entry.name)}"${disabledAttr}${titleAttr}>${reequipBtnLabel}</button>
                </div>
            </div>`;
        }).join('')}</div>`
        : `<div class="rt-cs-empty-inline">No past classes recorded yet.</div>`;

    return `<section class="rt-cs-section rt-cs-history-section">
        <div class="rt-cs-section-head"><h3>Mastered Capstones &amp; Past Classes</h3></div>
        <div class="rt-cs-subhead">Permanent Mastered Capstones</div>
        ${capstonesHtml}
        ${suppressedHtml}
        <div class="rt-cs-subhead">Bounded Cumulative Mastery Bonuses</div>
        ${bonusesHtml}
        <div class="rt-cs-subhead">Switchable Past Classes</div>
        ${pastHtml}
    </section>`;
}

function renderCodexLorebooksBar(settings = {}, options = {}) {
    const summary = summarizeClassLorebookSelection(settings);
    const isOpen = options.lorebooksOpen === true;
    const isLoading = options.lorebooksLoading === true;
    const availableBooks = normalizeLorebookFilterList(options.availableLorebooks);
    const selectedBooks = summary.books;
    const selectedSet = new Set(selectedBooks);
    const availableSet = new Set(availableBooks);
    const allDisplayBooks = [
        ...availableBooks,
        ...selectedBooks.filter(book => !availableSet.has(book)),
    ];

    const badgeClass = summary.enabled ? 'rt-cs-status-ready' : 'rt-cs-status-idle';
    const selectedPreview = summary.enabled && summary.count > 1
        ? `<span class="rt-cs-hint">${escapeHtml(summary.books.slice(0, 3).join(', '))}${summary.count > 3 ? ` +${summary.count - 3} more` : ''}</span>`
        : '';

    let pickerHtml = '';
    if (isOpen) {
        let listHtml = '';
        if (summary.enabled) {
            if (isLoading) {
                listHtml = `<div class="rt-cs-empty-inline">Loading available lorebooks…</div>`;
            } else if (!allDisplayBooks.length) {
                listHtml = `<div class="rt-cs-empty-inline">No lorebooks found. Click Refresh after adding lorebooks in SillyTavern.</div>`;
            } else {
                listHtml = `<div class="rt-cs-lorebook-picker-list">${allDisplayBooks.map(bookName => {
                    const checked = selectedSet.has(bookName) ? ' checked' : '';
                    const missingTag = !availableSet.has(bookName)
                        ? ' <span class="rt-cs-lorebook-missing">(not found)</span>'
                        : '';
                    return `<label class="rt-cs-lorebook-option">
                        <input type="checkbox" data-cs-change="toggle-lorebook-book" data-book="${escapeHtml(bookName)}"${checked} />
                        <span>${escapeHtml(bookName)}${missingTag}</span>
                    </label>`;
                }).join('')}</div>`;
            }
        }

        const clearBtn = summary.enabled && summary.count > 0
            ? `<button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="clear-lorebook-filter">Use All</button>`
            : '';

        pickerHtml = `<div class="rt-cs-lorebook-picker-body">
            <div class="rt-cs-lorebook-head-row">
                <label class="rt-cs-lorebook-option">
                    <input type="checkbox" data-cs-change="toggle-inject-lorebooks"${summary.enabled ? ' checked' : ''} />
                    <span><strong>Inject Lorebooks into Class Codex</strong></span>
                </label>
                <div class="rt-cs-head-actions">
                    ${clearBtn}
                    <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="refresh-lorebooks">↻ Refresh</button>
                </div>
            </div>
            <div class="rt-cs-hint">Selected lorebooks feed into Class Card &amp; Ambition compilation. With none checked, all available lorebooks are included.</div>
            ${listHtml}
        </div>`;
    }

    return `<section class="rt-cs-lorebook-bar" data-cs-lorebook-bar="1">
        <div class="rt-cs-lorebook-bar-head">
            <div class="rt-cs-lorebook-bar-summary">
                <strong>📚 Lorebook Injection:</strong>
                <span class="rt-cs-status-badge ${badgeClass}">${escapeHtml(summary.label)}</span>
                ${selectedPreview}
            </div>
            <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="toggle-lorebook-panel">${isOpen ? 'Hide Lorebooks' : 'Select Lorebooks'}</button>
        </div>
        ${pickerHtml}
    </section>`;
}

function getSubjectRosterWithCardSeeds(subject, registry) {
    const baseRoster = subject?.roster && typeof subject.roster === 'object'
        ? subject.roster
        : { promotions: [], hybrids: [], discoverables: [] };
    const promotions = Array.isArray(baseRoster.promotions) ? [...baseRoster.promotions] : [];
    const hybrids = Array.isArray(baseRoster.hybrids) ? [...baseRoster.hybrids] : [];
    const discoverables = Array.isArray(baseRoster.discoverables) ? [...baseRoster.discoverables] : [];

    const activeName = cleanStr(subject?.activeClassName, 80);
    const activeId = subject?.activeClassId || slugifySkill(activeName, '');
    const card = registry && (activeId || activeName)
        ? (findSkillClass(registry, activeId) || findSkillClass(registry, activeName))
        : null;

    if (card && Array.isArray(card.promotionSeeds) && card.promotionSeeds.length) {
        for (const seed of card.promotionSeeds) {
            const seedName = cleanStr(seed?.name, 80);
            if (!seedName) continue;
            const seedId = slugifySkill(seedName, '');
            if (!seedId || seedId === activeId) continue;
            if (subject?.history?.[seedId]?.mastered) continue;
            const exists = [...promotions, ...hybrids, ...discoverables].some(
                item => item && (item.classId === seedId || normalizeSkillKey(item.name) === normalizeSkillKey(seedName)),
            );
            if (exists) continue;
            promotions.push({
                id: seedId,
                name: seedName,
                classId: seedId,
                condition: cleanStr(seed?.condition || `Master ${card.name || activeName} and prove yourself worthy.`, 240),
                parents: [card.name || activeName].filter(Boolean),
                status: 'available',
                reason: '',
                fromClassId: activeId,
            });
        }
    }

    return { promotions, hybrids, discoverables };
}

function renderCharacterSwitcherBar(state, settings = {}, options = {}, selectedCharacterId = '') {
    const companionsMap = state?.companions && typeof state.companions === 'object' ? state.companions : {};
    const companionList = Object.values(companionsMap).filter(c => c && typeof c === 'object' && c.id && c.name);
    const shouldShow = settings?.classSystemTrackCompanions === true || companionList.length > 0;
    if (!shouldShow) return '';

    const pcLabel = cleanStr(options.pcName, 60) || 'You';
    const pcClass = cleanStr(state?.activeClassName, 80) || 'No Class';
    const pcTab = `<button type="button" class="rt-cs-char-tab${!selectedCharacterId ? ' is-active' : ''}" data-cs-action="select-character" data-char-id="">
        <span class="rt-cs-char-tab-name">${escapeHtml(pcLabel)}</span>
        <span class="rt-cs-char-tab-meta">${escapeHtml(pcClass)}</span>
    </button>`;

    const partyComps = companionList
        .filter(c => c.role === 'party')
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    const otherComps = companionList
        .filter(c => c.role !== 'party')
        .sort((a, b) => {
            const aBench = a.role === 'benched' ? 0 : 1;
            const bBench = b.role === 'benched' ? 0 : 1;
            if (aBench !== bBench) return aBench - bBench;
            return String(a.name || '').localeCompare(String(b.name || ''));
        });

    const renderCompTab = (comp) => {
        const isActive = selectedCharacterId === comp.id;
        const compClass = cleanStr(comp.activeClassName, 80) || 'No Class';
        const roleTag = comp.role === 'benched'
            ? '<span class="rt-cs-mini-badge rt-cs-char-role-tag">Benched</span>'
            : (comp.role === 'npc' ? '<span class="rt-cs-mini-badge rt-cs-char-role-tag">NPC</span>' : '');
        const pausedTag = comp.paused === true
            ? '<span class="rt-cs-mini-badge rt-cs-badge-warn">Paused</span>'
            : '';
        return `<button type="button" class="rt-cs-char-tab${isActive ? ' is-active' : ''}${comp.paused ? ' is-paused' : ''}" data-cs-action="select-character" data-char-id="${escapeHtml(comp.id)}">
            <span class="rt-cs-char-tab-name">${escapeHtml(comp.name)}</span>
            <span class="rt-cs-char-tab-meta">${escapeHtml(compClass)}</span>
            ${roleTag}${pausedTag}
        </button>`;
    };

    const partyTabsHtml = partyComps.map(renderCompTab).join('');
    const otherTabsHtml = otherComps.map(renderCompTab).join('');
    const dividerHtml = (partyComps.length > 0 && otherComps.length > 0)
        ? '<span class="rt-cs-char-divider" aria-hidden="true"></span>'
        : '';

    return `<div class="rt-cs-char-switcher" role="tablist" aria-label="Tracked Characters">
        ${pcTab}
        ${partyTabsHtml}
        ${dividerHtml}
        ${otherTabsHtml}
    </div>`;
}

function renderCompanionHeaderBanner(comp) {
    if (!comp || typeof comp !== 'object') return '';
    const roleLabel = comp.role === 'party' ? 'Party' : (comp.role === 'benched' ? 'Benched' : 'NPC');
    const isPaused = comp.paused === true;
    const pausedBadge = isPaused
        ? '<span class="rt-cs-status-badge rt-cs-status-blocked">Paused</span>'
        : '<span class="rt-cs-status-badge rt-cs-status-ready">Tracking</span>';
    return `<div class="rt-cs-companion-bar" data-char-id="${escapeHtml(comp.id)}">
        <div class="rt-cs-companion-info">
            <strong class="rt-cs-companion-name">${escapeHtml(comp.name)}</strong>
            <span class="rt-cs-mini-badge">${escapeHtml(roleLabel)}</span>
            ${pausedBadge}
            ${isPaused ? '<span class="rt-cs-hint">Automatic annotation &amp; combat mastery updates paused</span>' : ''}
        </div>
        <div class="rt-cs-companion-actions">
            <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="toggle-pause-companion" data-char-id="${escapeHtml(comp.id)}">${isPaused ? 'Resume Tracking' : 'Pause Tracking'}</button>
            <button type="button" class="rt-cs-btn rt-cs-btn-danger" data-cs-action="remove-companion" data-char-id="${escapeHtml(comp.id)}">Remove</button>
        </div>
    </div>`;
}

/**
 * Pure, zero-DOM HTML builder for the Dynamic Class Codex modal content.
 *
 * @param {object|null} state
 * @param {object|null} registry
 * @param {Record<string, any>} [settings]
 * @param {{ editingClassId?: string, inspectedClassId?: string, inspectedClassName?: string, selectedCharacterId?: string, pcName?: string, statusMessage?: string, busyMessage?: string, pendingConfirm?: object|null, level?: number, inCombat?: boolean, sandboxBypass?: boolean, lorebooksOpen?: boolean, lorebooksLoading?: boolean, availableLorebooks?: string[] }} [options]
 * @returns {string}
 */
export function buildClassCodexMarkup(state, registry, settings = {}, options = {}) {
    const safeState = state && typeof state === 'object' ? state : null;
    const safeOptions = options && typeof options === 'object' ? options : {};
    const companionsMap = safeState?.companions && typeof safeState.companions === 'object' ? safeState.companions : {};
    const rawSelectedId = cleanStr(safeOptions.selectedCharacterId || '', 80);
    const selectedComp = rawSelectedId
        ? (companionsMap[rawSelectedId] || (typeof findCompanionEntry === 'function' ? findCompanionEntry(safeState, rawSelectedId) : null) || null)
        : null;
    const selectedCharacterId = selectedComp ? selectedComp.id : '';
    const isCompanion = Boolean(selectedComp);
    const activeSubject = selectedComp || safeState;

    const statusBanner = safeOptions.busyMessage
        ? `<div class="rt-cs-status-banner rt-cs-status-busy">${escapeHtml(safeOptions.busyMessage)}</div>`
        : (safeOptions.statusMessage
            ? `<div class="rt-cs-status-banner">${escapeHtml(safeOptions.statusMessage)}</div>`
            : '');
    const isSandboxMode = safeOptions.sandboxBypass === true || settings?.classSystemSandboxBypass === true;
    const sandboxBanner = isSandboxMode
        ? `<div class="rt-cs-banner rt-cs-banner-sandbox">🧪 <strong>Sandbox / Debug Mode</strong> — Codex transition gates are bypassed for testing.</div>`
        : '';
    const disabledBanner = settings && settings.classSystemEnabled === false
        ? `<div class="rt-cs-banner rt-cs-banner-warn">Dynamic Class System is currently disabled in settings. Enable it to track automatic progression.</div>`
        : '';
    const pendingConfirm = safeOptions.pendingConfirm && typeof safeOptions.pendingConfirm === 'object'
        ? safeOptions.pendingConfirm
        : null;
    const confirmBar = pendingConfirm
        ? `<div class="rt-cs-confirm-bar" role="alert">
            <div class="rt-cs-confirm-text">
                <strong>Confirm Transition${pendingConfirm.className ? ` to ${escapeHtml(pendingConfirm.className)}` : ''}:</strong>
                <span>${escapeHtml(pendingConfirm.warning || 'Narrative condition not yet fulfilled. Proceed anyway?')}</span>
            </div>
            <div class="rt-cs-confirm-actions">
                <button type="button" class="rt-cs-btn rt-cs-btn-primary" data-cs-action="confirm-transition" data-class-id="${escapeHtml(pendingConfirm.classId || '')}" data-class-name="${escapeHtml(pendingConfirm.className || '')}">Confirm Transition</button>
                <button type="button" class="rt-cs-btn rt-cs-btn-secondary" data-cs-action="cancel-confirm">Cancel</button>
            </div>
        </div>`
        : '';
    const evalCtx = {
        settings,
        registry,
        level: isCompanion ? undefined : safeOptions.level,
        inCombat: safeOptions.inCombat,
        ...(safeOptions.sandboxBypass !== undefined ? { sandboxBypass: safeOptions.sandboxBypass } : {}),
    };

    const headerSub = isCompanion
        ? `${escapeHtml(selectedComp.name)}${selectedComp.activeClassName ? ` — Active: ${escapeHtml(selectedComp.activeClassName)}` : ' — Companion Class Tracking'}`
        : (safeState?.activeClassName ? `Active: ${escapeHtml(safeState.activeClassName)}` : 'Character Class Progression &amp; Ambitions');

    const switcherBar = renderCharacterSwitcherBar(safeState, settings, safeOptions, selectedCharacterId);
    const companionBar = isCompanion ? renderCompanionHeaderBanner(selectedComp) : '';
    const rosterSubject = isCompanion && activeSubject
        ? { ...activeSubject, roster: getSubjectRosterWithCardSeeds(activeSubject, registry) }
        : activeSubject;

    return `<div class="rt-class-codex-modal" role="dialog" aria-modal="true" aria-label="Dynamic Class Codex">
        <div class="rt-cs-header">
            <div class="rt-cs-header-title">
                <span class="rt-cs-header-icon">🎓</span>
                <div>
                    <h2>Dynamic Class Codex</h2>
                    <div class="rt-cs-header-sub">${headerSub}</div>
                </div>
            </div>
            <button type="button" class="rt-cs-close-btn rt-class-codex-close" data-cs-action="close" aria-label="Close Class Codex">✕</button>
        </div>
        ${sandboxBanner}
        ${disabledBanner}
        ${statusBanner}
        ${confirmBar}
        <div class="rt-cs-body">
            ${switcherBar}
            ${companionBar}
            ${renderCodexLorebooksBar(settings, safeOptions)}
            ${renderActiveClassSection(activeSubject, registry, safeOptions)}
            ${renderInspectedClassSection(activeSubject, registry, safeOptions)}
            ${renderAmbitionSection(activeSubject, evalCtx)}
            ${renderRosterSection(rosterSubject, evalCtx)}
            ${renderMasteredAndHistorySection(activeSubject, registry, evalCtx)}
        </div>
    </div>`;
}

// ── Modal Runtime Helpers ────────────────────────────────────────────────────

function ensureFallbackStyles() {
    if (typeof document === 'undefined' || !document.head) return;
    if (document.getElementById(CODEX_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = CODEX_STYLE_ID;
    style.textContent = `
:where(.rt-class-codex-overlay) {
    position: fixed;
    inset: 0;
    z-index: 10050;
    background: rgba(8, 10, 18, 0.78);
    backdrop-filter: blur(4px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
}
:where(.rt-class-codex-modal) {
    width: min(820px, 96vw);
    max-height: 88vh;
    display: flex;
    flex-direction: column;
    background: var(--SmartThemeBlurTintColor, #161824);
    color: var(--SmartThemeBodyColor, #eceef5);
    border: 1px solid rgba(167, 139, 250, 0.35);
    border-radius: 10px;
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55);
    overflow: hidden;
    font-size: 13px;
}
:where(.rt-cs-header) {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 16px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(120, 80, 220, 0.12);
}
:where(.rt-cs-header-title) { display: flex; align-items: center; gap: 10px; }
:where(.rt-cs-header-title h2) { margin: 0; font-size: 1.08em; }
:where(.rt-cs-header-sub) { font-size: 0.82em; opacity: 0.72; }
:where(.rt-cs-close-btn) {
    background: none; border: 1px solid rgba(255,255,255,0.2); border-radius: 6px;
    color: inherit; cursor: pointer; padding: 4px 9px; font-size: 0.95em;
}
:where(.rt-cs-body) {
    padding: 14px 16px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
}
:where(.rt-cs-section) {
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 8px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
}
:where(.rt-cs-section-head) {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
}
:where(.rt-cs-section-head h3) { margin: 0; font-size: 1em; }
:where(.rt-cs-title-group), :where(.rt-cs-head-actions), :where(.rt-cs-roster-actions) {
    display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
}
:where(.rt-cs-mastery-row) { display: flex; align-items: center; gap: 10px; }
:where(.rt-cs-bar-wrap) {
    flex: 1; height: 12px; border-radius: 999px; background: rgba(255,255,255,0.1); overflow: hidden;
}
:where(.rt-cs-bar-fill) {
    height: 100%; background: linear-gradient(90deg, #7c3aed, #38bdf8); transition: width 0.25s ease;
}
:where(.rt-cs-progression-grid) {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 6px;
}
:where(.rt-cs-stat-chip) {
    background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08);
    border-radius: 6px; padding: 6px 8px; display: flex; flex-direction: column; gap: 2px;
}
:where(.rt-cs-stat-label) { font-size: 0.75em; opacity: 0.65; }
:where(.rt-cs-stat-value) { font-weight: 600; }
:where(.rt-cs-tier-list), :where(.rt-cs-ambition-steps), :where(.rt-cs-roster-list), :where(.rt-cs-capstone-list), :where(.rt-cs-past-list) {
    display: flex; flex-direction: column; gap: 6px;
}
:where(.rt-cs-tier-item), :where(.rt-cs-roster-item), :where(.rt-cs-capstone-item), :where(.rt-cs-past-item) {
    padding: 8px 10px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.08); background: rgba(0,0,0,0.2);
}
:where(.rt-cs-tier-unlocked) { border-color: rgba(56, 189, 248, 0.35); }
:where(.rt-cs-tier-upcoming) { opacity: 0.72; }
:where(.rt-cs-tier-item-head), :where(.rt-cs-roster-item), :where(.rt-cs-past-item), :where(.rt-cs-capstone-head) {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
}
:where(.rt-cs-ambition-step) {
    width: 100%; text-align: left; display: flex; align-items: center; gap: 8px; padding: 7px 10px;
    border-radius: 6px; border: 1px solid rgba(255,255,255,0.1); background: rgba(0,0,0,0.2);
    color: inherit; cursor: pointer;
}
:where(.rt-cs-ambition-step.is-done) { border-color: rgba(46, 204, 113, 0.45); opacity: 0.85; }
:where(.rt-cs-step-body) { flex: 1; display: flex; flex-direction: column; gap: 2px; }
:where(.rt-cs-tier-badge), :where(.rt-cs-status-badge), :where(.rt-cs-count-badge), :where(.rt-cs-mini-badge), :where(.rt-cs-bonus-pill) {
    display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 999px; font-size: 0.78em; font-weight: 600;
    background: rgba(120, 80, 220, 0.22); border: 1px solid rgba(167, 139, 250, 0.4);
}
:where(.rt-cs-status-ready) { background: rgba(46, 204, 113, 0.2); border-color: rgba(46, 204, 113, 0.5); }
:where(.rt-cs-status-blocked), :where(.rt-cs-status-lost) { background: rgba(231, 76, 60, 0.2); border-color: rgba(231, 76, 60, 0.5); }
:where(.rt-cs-banner) {
    display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    padding: 9px 11px; border-radius: 6px; border: 1px solid rgba(241, 196, 15, 0.45); background: rgba(241, 196, 15, 0.12);
}
:where(.rt-cs-banner-forced), :where(.rt-cs-banner-blocked) {
    border-color: rgba(231, 76, 60, 0.5); background: rgba(231, 76, 60, 0.14);
}
:where(.rt-cs-banner-sandbox) {
    border-color: rgba(56, 189, 248, 0.5); background: rgba(56, 189, 248, 0.14);
    margin: 8px 14px 0;
}
:where(.rt-cs-banner-text) { display: flex; flex-direction: column; gap: 2px; flex: 1; }
:where(.rt-cs-gate-chip) {
    display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 999px;
    font-size: 0.78em; font-weight: 600; color: #fca5a5;
    background: rgba(231, 76, 60, 0.16); border: 1px solid rgba(231, 76, 60, 0.42);
    margin-top: 3px;
}
:where(.rt-cs-confirm-bar) {
    display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    padding: 9px 14px; background: rgba(241, 196, 15, 0.14);
    border-bottom: 1px solid rgba(241, 196, 15, 0.45);
}
:where(.rt-cs-confirm-text) { display: flex; flex-direction: column; gap: 2px; flex: 1; }
:where(.rt-cs-confirm-actions) { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
:where(.rt-cs-status-banner) {
    padding: 7px 14px; font-size: 0.85em; background: rgba(56, 189, 248, 0.15); border-bottom: 1px solid rgba(56, 189, 248, 0.3);
}
:where(.rt-cs-btn) {
    padding: 5px 10px; border-radius: 5px; font-size: 0.84em; font-weight: 600; cursor: pointer;
    border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.08); color: inherit;
}
:where(.rt-cs-btn:disabled) { opacity: 0.45; cursor: not-allowed; }
:where(.rt-cs-btn-primary) { background: rgba(124, 58, 237, 0.32); border-color: rgba(167, 139, 250, 0.6); }
:where(.rt-cs-btn-danger) { background: rgba(220, 50, 50, 0.18); border-color: rgba(220, 50, 50, 0.45); }
:where(.rt-cs-custom-ambition) { display: flex; gap: 8px; }
:where(.rt-cs-input) {
    flex: 1; background: rgba(0,0,0,0.3); color: inherit; border: 1px solid rgba(255,255,255,0.18);
    border-radius: 5px; padding: 6px 8px; font-size: 0.9em;
}
:where(.rt-cs-editor) {
    padding: 10px; border-radius: 6px; border: 1px solid rgba(167, 139, 250, 0.4); background: rgba(120, 80, 220, 0.08);
    display: flex; flex-direction: column; gap: 8px;
}
:where(.rt-cs-editor-grid) { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
:where(.rt-cs-field) { display: flex; flex-direction: column; gap: 3px; font-size: 0.85em; }
:where(.rt-cs-field-full) { grid-column: 1 / -1; }
:where(.rt-cs-editor-actions) { display: flex; gap: 8px; }
:where(.rt-cs-subhead) { font-size: 0.82em; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.7; font-weight: 700; }
:where(.rt-cs-empty), :where(.rt-cs-empty-inline), :where(.rt-cs-hint) { font-size: 0.88em; opacity: 0.72; }
:where(.rt-cs-lorebook-bar) {
    background: rgba(56, 189, 248, 0.06); border: 1px solid rgba(56, 189, 248, 0.22);
    border-radius: 8px; padding: 9px 12px; display: flex; flex-direction: column; gap: 8px;
}
:where(.rt-cs-lorebook-bar-head), :where(.rt-cs-lorebook-head-row) {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
}
:where(.rt-cs-lorebook-bar-summary) { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 0.88em; }
:where(.rt-cs-lorebook-picker-body) { display: flex; flex-direction: column; gap: 6px; }
:where(.rt-cs-lorebook-picker-list) {
    max-height: 140px; overflow-y: auto; border: 1px solid rgba(255,255,255,0.12);
    border-radius: 6px; padding: 6px 8px; background: rgba(0,0,0,0.24);
    display: flex; flex-direction: column; gap: 4px;
}
:where(.rt-cs-lorebook-option) { display: flex; align-items: center; gap: 7px; font-size: 0.88em; cursor: pointer; }
:where(.rt-cs-lorebook-missing) { font-size: 0.8em; opacity: 0.65; font-style: italic; }
:where(.rt-cs-char-switcher) {
    display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
    padding: 6px 8px; border-radius: 8px; background: rgba(255,255,255,0.03);
    border: 1px solid rgba(255,255,255,0.08);
}
:where(.rt-cs-char-tab) {
    display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px;
    border-radius: 6px; border: 1px solid rgba(255,255,255,0.14); background: rgba(0,0,0,0.24);
    color: inherit; cursor: pointer; font-size: 0.84em;
}
:where(.rt-cs-char-tab.is-active) {
    background: rgba(124, 58, 237, 0.28); border-color: rgba(167, 139, 250, 0.65);
}
:where(.rt-cs-char-tab.is-paused) { opacity: 0.72; }
:where(.rt-cs-char-tab-name) { font-weight: 700; }
:where(.rt-cs-char-tab-meta) { font-size: 0.86em; opacity: 0.72; }
:where(.rt-cs-char-divider) { width: 1px; height: 20px; background: rgba(255,255,255,0.14); margin: 0 2px; }
:where(.rt-cs-companion-bar) {
    display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    padding: 9px 12px; border-radius: 8px; background: rgba(120, 80, 220, 0.1);
    border: 1px solid rgba(167, 139, 250, 0.32);
}
:where(.rt-cs-companion-info), :where(.rt-cs-companion-actions) {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
}
:where(.rt-cs-hooks-drawer) {
    margin-top: 4px; border: 1px solid rgba(255,255,255,0.09); border-radius: 6px;
    background: rgba(0,0,0,0.18); padding: 6px 9px;
}
:where(.rt-cs-hooks-summary) {
    cursor: pointer; font-size: 0.84em; font-weight: 600; opacity: 0.84; user-select: none;
}
:where(.rt-cs-hook-list) {
    display: flex; flex-direction: column; gap: 6px; margin-top: 8px;
}
:where(.rt-cs-hook-item) {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
    padding: 6px 8px; border-radius: 5px; border: 1px solid rgba(255,255,255,0.08); background: rgba(255,255,255,0.02);
}
:where(.rt-cs-hook-main) { display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 180px; }
:where(.rt-cs-hook-meta) { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
:where(.rt-cs-hook-summary-text) { font-size: 0.88em; }
:where(.rt-cs-hook-reason) { font-size: 0.78em; opacity: 0.7; font-style: italic; }
:where(.rt-cs-hook-actions) { display: flex; align-items: center; gap: 6px; }
:where(.rt-cs-hook-status-active) { background: rgba(56, 189, 248, 0.18); border-color: rgba(56, 189, 248, 0.45); }
:where(.rt-cs-hook-status-resolved) { background: rgba(46, 204, 113, 0.18); border-color: rgba(46, 204, 113, 0.45); }
:where(.rt-cs-hook-status-closed) { background: rgba(255, 255, 255, 0.08); border-color: rgba(255, 255, 255, 0.22); opacity: 0.8; }
`;
    document.head.appendChild(style);
}

function extractOwnerNameFromMemo(memo) {
    return extractPcIdentityFromMemo(memo).pcName || 'Player';
}

function extractLevelFromMemo(memo) {
    const lvl = extractPcIdentityFromMemo(memo).level;
    return Number.isFinite(lvl) && lvl > 0 ? lvl : undefined;
}

function extractClassFromMemo(memo) {
    return extractPcIdentityFromMemo(memo).className || '';
}

function extractPartyClassesFromMemo(memo) {
    const src = String(memo || '');
    const match = src.match(/\[PARTY\]([\s\S]*?)\[\/PARTY\]/i);
    if (!match || !match[1]) return [];
    const out = [];
    const seen = new Set();
    for (const rawLine of match[1].split(/\r?\n/)) {
        const line = rawLine
            .replace(/<[^>]+>/g, '')
            .replace(/\(\([^)]*\)\)/g, '')
            .trim()
            .replace(/^[-*+•]\s*/, '');
        if (!line) continue;
        const m = line.match(/^([^(\n:]{1,60}?)\s*\(\s*([^)\n]{1,90}?)\s*\)\s*(?::|$)/);
        if (!m) continue;
        let className = cleanStr(m[2], 80)
            .replace(/^(?:level|lvl|lv\.?)\s*\d+\s*[-:,·/]?\s*/i, '')
            .replace(/\s*\((?:level|lvl|lv\.?)\s*\d+[^)]*\)\s*$/i, '')
            .replace(/\s*(?:,|·|-|\/)?\s*(?:level|lvl|lv\.?)\s*\d+\s*$/i, '')
            .trim();
        if (className.includes(',')) {
            const parts = className.split(',').map(p => p.trim()).filter(p => p && !/^(?:level|lvl|lv\.?)\s*\d+$/i.test(p));
            if (parts.length) className = parts[parts.length - 1];
        }
        if (/\s*\/\s*/.test(className)) {
            const parts = className.split(/\s*\/\s*/).map(p => p.trim()).filter(Boolean);
            if (parts.length >= 2) className = parts[parts.length - 1];
        }
        if (!className || /^(unknown|none|n\/a|hp|ac)$/i.test(className)) continue;
        const key = normalizeSkillKey(className) || className.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(className);
    }
    return out;
}

function seedPromotionsFromCard(state, classCard) {
    if (!state || !classCard || !Array.isArray(classCard.promotionSeeds) || !classCard.promotionSeeds.length) return;
    if (!state.roster || typeof state.roster !== 'object') {
        state.roster = { promotions: [], hybrids: [], discoverables: [] };
    }
    if (!Array.isArray(state.roster.promotions)) state.roster.promotions = [];
    for (const seed of classCard.promotionSeeds) {
        const name = cleanStr(seed?.name, 80);
        if (!name) continue;
        const seedId = slugifySkill(name, '');
        if (!seedId || seedId === state.activeClassId) continue;
        if (state.history?.[seedId]?.mastered) continue;
        const exists = state.roster.promotions.some(
            item => item.classId === seedId || normalizeSkillKey(item.name) === normalizeSkillKey(name),
        );
        if (exists) continue;
        state.roster.promotions.push({
            id: seedId,
            name,
            classId: seedId,
            condition: cleanStr(seed?.condition || `Master ${classCard.name} and prove yourself worthy.`, 240),
            parents: [classCard.name],
            status: 'available',
            reason: '',
            fromClassId: state.activeClassId || '',
            addedAt: Date.now(),
        });
    }
}

function dispatchClassSystemChanged() {
    try {
        if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
            document.dispatchEvent(new CustomEvent(CLASS_SYSTEM_CHANGED_EVENT));
        }
    } catch (_) { /* non-fatal */ }
}

/**
 * Close and remove the active Dynamic Class Codex modal overlay, cleaning up
 * keyboard listeners cleanly.
 */
export function closeClassCodexModal() {
    if (typeof document !== 'undefined') {
        const overlay = document.getElementById(CODEX_OVERLAY_ID);
        if (_activeModalSession?.overlay) {
            if (_activeModalSession.onClick) _activeModalSession.overlay.removeEventListener('click', _activeModalSession.onClick);
            if (_activeModalSession.onChange) _activeModalSession.overlay.removeEventListener('change', _activeModalSession.onChange);
        }
        if (overlay) overlay.remove();
        if (_activeKeydownHandler) {
            document.removeEventListener('keydown', _activeKeydownHandler);
        }
    }
    _activeKeydownHandler = null;
    _activeModalSession = null;
}

/**
 * Open (or refresh) the interactive Dynamic Class Codex modal overlay.
 *
 * @param {{
 *   getSettings?: () => Record<string, any>,
 *   saveSettings?: () => any,
 *   getChatId?: () => string,
 *   onStateChanged?: (info: object) => any,
 *   getCurrentMemo?: () => string,
 *   setCurrentMemo?: (memo: string) => any,
 *   renderTracker?: () => any,
 *   mirrorSkillRegistryToLorebook?: (settings: object, options?: object) => Promise<any>|any,
 *   getAvailableLorebookNames?: () => Promise<string[]>|string[],
 * }} [deps]
 * @returns {HTMLElement|null}
 */
export function openClassCodexModal(deps = {}) {
    if (typeof document === 'undefined' || !document.body) return null;
    ensureFallbackStyles();

    const safeDeps = deps && typeof deps === 'object' ? deps : {};
    const getSettingsFn = typeof safeDeps.getSettings === 'function' ? safeDeps.getSettings : () => ({});
    const saveSettingsFn = typeof safeDeps.saveSettings === 'function' ? safeDeps.saveSettings : () => {};
    const getChatIdFn = typeof safeDeps.getChatId === 'function' ? safeDeps.getChatId : () => '';
    const onStateChangedFn = typeof safeDeps.onStateChanged === 'function' ? safeDeps.onStateChanged : () => {};
    const renderTrackerFn = typeof safeDeps.renderTracker === 'function' ? safeDeps.renderTracker : () => {};
    const getCurrentMemoFn = typeof safeDeps.getCurrentMemo === 'function'
        ? safeDeps.getCurrentMemo
        : () => String(getSettingsFn()?.currentMemo || '');
    const setCurrentMemoFn = typeof safeDeps.setCurrentMemo === 'function'
        ? safeDeps.setCurrentMemo
        : (memo) => {
            const st = getSettingsFn();
            if (st && typeof st === 'object') st.currentMemo = memo;
        };
    const mirrorLorebookFn = typeof safeDeps.mirrorSkillRegistryToLorebook === 'function'
        ? safeDeps.mirrorSkillRegistryToLorebook
        : null;
    const listLorebooksFn = typeof safeDeps.getAvailableLorebookNames === 'function'
        ? safeDeps.getAvailableLorebookNames
        : () => getAvailableLorebookNames();

    let overlay = document.getElementById(CODEX_OVERLAY_ID);
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = CODEX_OVERLAY_ID;
        overlay.className = 'rt-class-codex-overlay';
        document.body.appendChild(overlay);
    }

    const uiState = {
        editingClassId: '',
        inspectedClassId: '',
        inspectedClassName: '',
        selectedCharacterId: cleanStr(safeDeps.selectedCharacterId || '', 80),
        statusMessage: '',
        busyMessage: '',
        busy: false,
        pendingConfirm: null,
        lorebooksOpen: false,
        lorebooksLoading: false,
        availableLorebooks: [],
    };

    const readWorkingContext = () => {
        const settings = getSettingsFn() || {};
        const registry = ensureSkillRegistry(settings);
        const chatId = String(getChatIdFn() || '').trim() || 'default';
        const memo = String(getCurrentMemoFn() ?? settings.currentMemo ?? '');
        let state = getClassSystemState(settings, chatId);
        if (!state) {
            const inferredClass = extractClassFromMemo(memo);
            state = createEmptyClassSystemState(chatId, inferredClass);
        }
        const level = extractLevelFromMemo(memo);
        const pcName = extractPcIdentityFromMemo(memo).pcName || '';
        const ownerName = pcName || 'Player';
        const inCombat = typeof safeDeps.isInCombat === 'function'
            ? !!safeDeps.isInCombat()
            : (typeof safeDeps.inCombat === 'boolean' ? safeDeps.inCombat : undefined);

        const selectedId = cleanStr(uiState.selectedCharacterId || '', 80);
        const selectedComp = selectedId
            ? (state?.companions?.[selectedId] || (typeof findCompanionEntry === 'function' ? findCompanionEntry(state, selectedId) : null) || null)
            : null;
        if (selectedId && !selectedComp) {
            uiState.selectedCharacterId = '';
        }
        const isCompanion = Boolean(selectedComp);
        const activeSubject = selectedComp || state;

        return { settings, registry, chatId, memo, state, activeSubject, selectedComp, isCompanion, level, ownerName, pcName, inCombat };
    };

    const renderModal = () => {
        const { settings, registry, state, level, pcName, inCombat } = readWorkingContext();
        overlay.innerHTML = buildClassCodexMarkup(state, registry, settings, {
            editingClassId: uiState.editingClassId,
            inspectedClassId: uiState.inspectedClassId,
            inspectedClassName: uiState.inspectedClassName,
            selectedCharacterId: uiState.selectedCharacterId,
            pcName: pcName || 'You',
            statusMessage: uiState.statusMessage,
            busyMessage: uiState.busyMessage,
            pendingConfirm: uiState.pendingConfirm,
            level,
            inCombat,
            lorebooksOpen: uiState.lorebooksOpen,
            lorebooksLoading: uiState.lorebooksLoading,
            availableLorebooks: uiState.availableLorebooks,
        });
    };

    const refreshModalLorebooks = async () => {
        uiState.lorebooksLoading = true;
        renderModal();
        try {
            const names = await listLorebooksFn();
            uiState.availableLorebooks = normalizeLorebookFilterList(names);
        } catch (_) {
            uiState.availableLorebooks = [];
        } finally {
            uiState.lorebooksLoading = false;
            renderModal();
        }
    };

    const persistLorebookSettingChange = (reason) => {
        const settings = getSettingsFn() || {};
        try { saveSettingsFn(); } catch (_) { /* non-fatal */ }
        syncClassSystemSettingsUi(safeDeps);
        try { onStateChangedFn({ settings, reason }); } catch (_) { /* non-fatal */ }
        dispatchClassSystemChanged();
    };

    const commitMutation = (state, settings, chatId, reason, opts = {}) => {
        const registry = ensureSkillRegistry(settings);
        const memo = String(getCurrentMemoFn() ?? settings.currentMemo ?? '');
        const ownerName = extractOwnerNameFromMemo(memo);
        const companion = opts.companion && typeof opts.companion === 'object' ? opts.companion : null;

        let syncRes = null;
        if (!opts.skipRegistrySync) {
            if (companion) {
                syncRes = syncClassLoadoutToRegistry(settings, companion, companion.name);
            } else {
                syncRes = syncClassLoadoutToRegistry(settings, state, ownerName);
            }
        }

        const persisted = setClassSystemState(settings, chatId, state) || state;

        const classBlock = buildClassSystemMemoBlock(persisted, registry);
        let nextMemo = replaceClassSystemBlock(memo, classBlock);
        if (!companion && syncRes && (!settings.modules || settings.modules.abilities !== false)) {
            nextMemo = syncClassSkillsIntoMemo(nextMemo, syncRes.loadout);
        }
        if (companion && opts.syncPartyHeader && typeof syncCompanionClassHeaderInPartyMemo === 'function') {
            nextMemo = syncCompanionClassHeaderInPartyMemo(nextMemo, companion.name, companion.activeClassName);
        }

        setCurrentMemoFn(nextMemo);
        if (settings && typeof settings === 'object' && settings.currentMemo !== nextMemo) {
            settings.currentMemo = nextMemo;
        }

        try { saveSettingsFn(); } catch (_) { /* non-fatal */ }
        if (opts.mirrorLorebook && mirrorLorebookFn) {
            try {
                void Promise.resolve(mirrorLorebookFn(settings, { chatId })).catch(() => {});
            } catch (_) { /* non-fatal */ }
        }
        try { onStateChangedFn({ state: persisted, settings, chatId, reason }); } catch (_) { /* non-fatal */ }
        try { renderTrackerFn(); } catch (_) { /* non-fatal */ }
        dispatchClassSystemChanged();
    };

    const parseParentsAttr = (raw) => String(raw || '')
        .split('|')
        .map(p => cleanStr(p, 80))
        .filter(Boolean);

    const handleAction = async (actionEl) => {
        if (uiState.busy) return;
        const action = actionEl.dataset.csAction || '';
        if (!action) return;

        if (action === 'close') {
            closeClassCodexModal();
            return;
        }

        if (action === 'select-character') {
            uiState.selectedCharacterId = cleanStr(actionEl.dataset.charId || '', 80);
            uiState.editingClassId = '';
            uiState.inspectedClassId = '';
            uiState.inspectedClassName = '';
            uiState.pendingConfirm = null;
            uiState.statusMessage = '';
            renderModal();
            return;
        }

        if (action === 'toggle-lorebook-panel') {
            uiState.lorebooksOpen = !uiState.lorebooksOpen;
            if (uiState.lorebooksOpen) {
                await refreshModalLorebooks();
            } else {
                renderModal();
            }
            return;
        }

        if (action === 'refresh-lorebooks') {
            await refreshModalLorebooks();
            return;
        }

        if (action === 'clear-lorebook-filter') {
            const settings = getSettingsFn();
            if (settings && typeof settings === 'object') {
                settings.classSystemLorebookFilter = [];
                persistLorebookSettingChange('clear_lorebook_filter');
            }
            renderModal();
            return;
        }

        if (action === 'cancel-confirm') {
            uiState.pendingConfirm = null;
            uiState.statusMessage = '';
            renderModal();
            return;
        }

        if (action === 'cancel-edit') {
            uiState.editingClassId = '';
            uiState.statusMessage = '';
            renderModal();
            return;
        }

        if (action === 'close-inspect') {
            uiState.inspectedClassId = '';
            uiState.inspectedClassName = '';
            uiState.editingClassId = '';
            renderModal();
            return;
        }

        if (action === 'edit-card') {
            const targetId = slugifySkill(actionEl.dataset.classId || actionEl.dataset.className || '', '');
            if (!targetId) return;
            uiState.editingClassId = uiState.editingClassId === targetId ? '' : targetId;
            uiState.statusMessage = '';
            renderModal();
            return;
        }

        const ctx = readWorkingContext();
        const { settings, registry, chatId, memo, state, activeSubject, selectedComp, isCompanion, level, inCombat } = ctx;
        const subjectLevel = isCompanion ? undefined : level;

        if (action === 'toggle-pause-companion') {
            const charId = cleanStr(actionEl.dataset.charId || uiState.selectedCharacterId || '', 80);
            const comp = (charId && state?.companions?.[charId])
                || (charId && typeof findCompanionEntry === 'function' ? findCompanionEntry(state, charId) : null);
            if (!comp) return;
            comp.paused = !(comp.paused === true);
            comp.updatedAt = Date.now();
            state.updatedAt = comp.updatedAt;
            uiState.statusMessage = comp.paused
                ? `Paused class tracking for ${comp.name}.`
                : `Resumed class tracking for ${comp.name}.`;
            commitMutation(state, settings, chatId, 'toggle_pause_companion', { companion: comp });
            renderModal();
            return;
        }

        if (action === 'remove-companion') {
            const charId = cleanStr(actionEl.dataset.charId || uiState.selectedCharacterId || '', 80);
            const comp = (charId && state?.companions?.[charId])
                || (charId && typeof findCompanionEntry === 'function' ? findCompanionEntry(state, charId) : null);
            if (!comp) return;
            const removedName = comp.name;
            if (state.companions && typeof state.companions === 'object') {
                delete state.companions[comp.id || charId];
            }
            if (uiState.selectedCharacterId === charId || uiState.selectedCharacterId === comp.id) {
                uiState.selectedCharacterId = '';
                uiState.editingClassId = '';
                uiState.inspectedClassId = '';
                uiState.inspectedClassName = '';
                uiState.pendingConfirm = null;
            }
            state.updatedAt = Date.now();
            uiState.statusMessage = `Removed ${removedName} from companion class tracking.`;
            commitMutation(state, settings, chatId, 'remove_companion', { skipRegistrySync: true });
            renderModal();
            return;
        }

        if (action === 'close-hook') {
            const hookId = cleanStr(actionEl.dataset.hookId || '', 80);
            const stepId = cleanStr(actionEl.dataset.stepId || '', 80);
            if (!hookId && !stepId) return;
            if (typeof closeAmbitionHook === 'function') {
                closeAmbitionHook(activeSubject, hookId, {
                    stepId,
                    reason: 'Closed manually in Class Codex',
                });
            }
            uiState.statusMessage = 'Closed planted ambition hook.';
            commitMutation(state, settings, chatId, 'close_ambition_hook', { companion: selectedComp });
            renderModal();
            return;
        }

        if (action === 'remove-hook') {
            const hookId = cleanStr(actionEl.dataset.hookId || '', 80);
            const stepId = cleanStr(actionEl.dataset.stepId || '', 80);
            if (!hookId && !stepId) return;
            if (typeof removeAmbitionHook === 'function') {
                removeAmbitionHook(activeSubject, hookId, { stepId });
            }
            uiState.statusMessage = 'Removed planted ambition hook.';
            commitMutation(state, settings, chatId, 'remove_ambition_hook', { companion: selectedComp });
            renderModal();
            return;
        }

        if (action === 'discover-classes') {
            uiState.busy = true;
            uiState.busyMessage = 'Scanning story & lorebooks for classes…';
            renderModal();
            try {
                const context = {
                    recentNarrative: typeof safeDeps.getRecentChatText === 'function' ? safeDeps.getRecentChatText() : '',
                    partyClasses: extractPartyClassesFromMemo(memo),
                };
                const res = await discoverClassOptionsWithAgent(activeSubject, context, settings);
                if (!activeSubject.roster || typeof activeSubject.roster !== 'object') {
                    activeSubject.roster = { promotions: [], hybrids: [], discoverables: [] };
                }
                if (!Array.isArray(activeSubject.roster.discoverables)) activeSubject.roster.discoverables = [];
                if (!Array.isArray(activeSubject.roster.hybrids)) activeSubject.roster.hybrids = [];

                const activeId = slugifySkill(activeSubject.activeClassId || activeSubject.activeClassName || '', '');
                const activeKey = normalizeSkillKey(activeSubject.activeClassName || '');
                const existingIds = new Set();
                const existingKeys = new Set();
                const existingNames = [];
                if (activeSubject.activeClassName) existingNames.push(activeSubject.activeClassName);
                for (const bucketName of ['promotions', 'hybrids', 'discoverables']) {
                    const list = Array.isArray(activeSubject.roster[bucketName]) ? activeSubject.roster[bucketName] : [];
                    for (const item of list) {
                        const id = slugifySkill(item?.classId || item?.id || item?.name, '');
                        const key = normalizeSkillKey(item?.name || '');
                        if (id) existingIds.add(id);
                        if (key) existingKeys.add(key);
                        if (item?.name) existingNames.push(item.name);
                    }
                }
                for (const hist of Object.values(activeSubject.history || {})) {
                    if (hist?.reclaimLocked === true && hist.name) {
                        existingNames.push(hist.name);
                        if (hist.classId) existingIds.add(hist.classId);
                    }
                }

                let addedCount = 0;
                const mergeCandidates = (candidates, targetList, isHybrid) => {
                    for (const cand of (Array.isArray(candidates) ? candidates : [])) {
                        const name = sanitizeClassDisplayName(cand?.name, 80) || cleanStr(cand?.name, 80);
                        if (!name) continue;
                        const classId = slugifySkill(name, '');
                        const nameKey = normalizeSkillKey(name);
                        if (!classId || !nameKey) continue;
                        if ((activeId && classId === activeId) || (activeKey && nameKey === activeKey)) continue;
                        if (existingIds.has(classId) || existingKeys.has(nameKey)) continue;
                        if (existingNames.some(existing => areClassNamesEquivalent(existing, name))) continue;
                        existingIds.add(classId);
                        existingKeys.add(nameKey);
                        existingNames.push(name);
                        const parents = isHybrid && Array.isArray(cand?.parents)
                            ? [...new Set(cand.parents.map(p => sanitizeClassDisplayName(p, 80) || cleanStr(p, 80)).filter(Boolean))].slice(0, 6)
                            : [];
                        targetList.push({
                            id: classId,
                            name,
                            classId,
                            condition: cleanStr(cand?.condition || cand?.brief || '', 240),
                            parents,
                            status: 'available',
                            gmReady: false,
                            reason: '',
                            fromClassId: activeSubject.activeClassId || '',
                            addedAt: Date.now(),
                        });
                        addedCount += 1;
                    }
                };

                mergeCandidates(res?.discoverables, activeSubject.roster.discoverables, false);
                mergeCandidates(res?.hybrids, activeSubject.roster.hybrids, true);

                const loreNote = Array.isArray(res?.lorebookBooksUsed) && res.lorebookBooksUsed.length
                    ? ` (lorebooks: ${res.lorebookBooksUsed.join(', ')})`
                    : '';
                if (addedCount > 0) {
                    const fallbackNote = res?.fallback ? ' using local fallback' : '';
                    uiState.statusMessage = `Discovered ${addedCount} new class option${addedCount === 1 ? '' : 's'}${fallbackNote}${loreNote}.`;
                    commitMutation(state, settings, chatId, 'discover_classes', { companion: selectedComp });
                } else {
                    uiState.statusMessage = `No new class options found right now${loreNote}.`;
                }
            } catch (_) {
                uiState.statusMessage = 'Could not scan for class options right now.';
            } finally {
                uiState.busy = false;
                uiState.busyMessage = '';
                renderModal();
            }
            return;
        }

        if (action === 'complete-capstone') {
            completeCapstoneTrial(activeSubject, 'Capstone trial completed via Class Codex', {
                requireCapstone: isCompanion ? false : settings.classSystemRequireCapstone === true,
                registry,
                level: subjectLevel,
            });
            uiState.statusMessage = `${activeSubject.activeClassName} mastered (100/100)!`;
            commitMutation(state, settings, chatId, 'complete_capstone', { mirrorLorebook: true, companion: selectedComp });
            renderModal();
            return;
        }

        if (action === 'clear-ambition') {
            clearClassAmbition(activeSubject);
            uiState.statusMessage = 'Pinned ambition cleared.';
            commitMutation(state, settings, chatId, 'clear_ambition', { companion: selectedComp });
            renderModal();
            return;
        }

        if (action === 'toggle-step') {
            const stepId = actionEl.dataset.stepId || '';
            const steps = Array.isArray(activeSubject.ambition?.steps) ? activeSubject.ambition.steps : [];
            const step = steps.find(s => s.id === stepId);
            if (!step) return;

            const wantedDone = !step.done;
            if (wantedDone) {
                advanceAmbitionStep(activeSubject, '', stepId, { level: subjectLevel, registry });
            } else {
                step.done = false;
                step.completedNote = '';
                activeSubject.ambition.updatedAt = Date.now();
                evaluateAmbitionStatus(activeSubject, { level: subjectLevel, registry });
            }

            if (step.type === 'mechanical' && step.done !== wantedDone) {
                uiState.statusMessage = 'Mechanical checklist steps update automatically from mastery and level.';
            } else {
                uiState.statusMessage = step.done
                    ? `Completed milestone: ${step.label}`
                    : `Reopened milestone: ${step.label}`;
            }

            commitMutation(state, settings, chatId, 'toggle_ambition_step', { companion: selectedComp });
            renderModal();
            return;
        }

        if (action === 'save-card') {
            const editor = overlay.querySelector('[data-cs-editor="1"]');
            if (!editor) return;
            const targetId = slugifySkill(
                actionEl.dataset.classId || editor.dataset.classId || actionEl.dataset.className || '',
                '',
            );
            const targetName = cleanStr(
                actionEl.dataset.className || editor.dataset.className || targetId,
                80,
            );
            if (!targetId || !targetName) return;

            const briefVal = cleanStr(editor.querySelector('[data-cs-field="brief"]')?.value, 400);
            const combatTierVal = cleanStr(editor.querySelector('[data-cs-field="combatTier"]')?.value, 16) || 'medium';
            const hitDieVal = cleanStr(editor.querySelector('[data-cs-field="hitDie"]')?.value, 12) || 'd8';
            const preferredRowVal = cleanStr(editor.querySelector('[data-cs-field="preferredRow"]')?.value, 12) || 'front';
            const capstoneTrialVal = cleanStr(editor.querySelector('[data-cs-field="capstoneTrial"]')?.value, 300);

            const existing = findSkillClass(registry, targetId) || findSkillClass(registry, targetName);
            const baseCard = existing
                ? JSON.parse(JSON.stringify(existing))
                : buildFallbackClassCard(targetName, {
                    allowLewdClasses: settings.classSystemAllowLewdClasses === true,
                });

            baseCard.id = existing?.id || targetId;
            baseCard.name = existing?.name || targetName;
            if (briefVal) baseCard.brief = briefVal;
            baseCard.progression = {
                ...(baseCard.progression || {}),
                combatTier: combatTierVal,
                hitDie: hitDieVal,
                preferredRow: preferredRowVal,
            };
            baseCard.unlocks = baseCard.unlocks && typeof baseCard.unlocks === 'object' ? baseCard.unlocks : {};
            baseCard.unlocks.mastered = {
                ...(baseCard.unlocks.mastered || {}),
                capstoneTrial: capstoneTrialVal,
            };
            baseCard.compiled = true;
            baseCard.source = 'manual';
            baseCard.updatedAt = Date.now();

            upsertSkillClass(settings, baseCard, { force: true });
            uiState.editingClassId = '';
            uiState.statusMessage = `Saved Class Card for ${baseCard.name}.`;
            commitMutation(state, settings, chatId, 'save_class_card', { mirrorLorebook: true, companion: selectedComp });
            renderModal();
            return;
        }

        if (action === 'compile-class') {
            const targetName = cleanStr(actionEl.dataset.className || activeSubject.activeClassName, 80);
            if (!targetName) return;
            const targetId = slugifySkill(actionEl.dataset.classId || targetName, 'class');
            const existing = findSkillClass(registry, targetId) || findSkillClass(registry, targetName);

            uiState.busy = true;
            uiState.busyMessage = `Compiling Class Card for ${targetName}…`;
            renderModal();
            try {
                const res = await compileClassCardWithAgent(
                    targetName,
                    {
                        kind: existing?.kind || 'base',
                        parents: existing?.parents || [],
                        existingClasses: Object.values(registry.classes || {}).map(c => c.name).filter(Boolean),
                    },
                    settings,
                    { force: true },
                );
                if (res.ok && res.classCard) {
                    if (slugifySkill(res.classCard.id || res.classCard.name, '') === activeSubject.activeClassId) {
                        seedPromotionsFromCard(activeSubject, res.classCard);
                    }
                    const loreNote = res.lorebookBooksUsed?.length
                        ? ` (lorebooks: ${res.lorebookBooksUsed.join(', ')})`
                        : '';
                    uiState.statusMessage = res.fallback
                        ? `Compiled ${targetName} using local fallback.`
                        : `Compiled Class Card for ${targetName}${loreNote}.`;
                    commitMutation(state, settings, chatId, 'compile_class_card', { mirrorLorebook: true, companion: selectedComp });
                } else {
                    uiState.statusMessage = `Could not compile Class Card for ${targetName}.`;
                }
            } catch (_) {
                uiState.statusMessage = `Class compilation failed for ${targetName}.`;
            } finally {
                uiState.busy = false;
                uiState.busyMessage = '';
                renderModal();
            }
            return;
        }

        if (action === 'inspect-class') {
            const targetName = cleanStr(actionEl.dataset.className || '', 80);
            const targetId = slugifySkill(actionEl.dataset.classId || targetName, '');
            if (!targetId) return;
            const kind = cleanStr(actionEl.dataset.rosterKind || 'base', 24);
            const parents = parseParentsAttr(actionEl.dataset.parents);

            uiState.inspectedClassId = targetId;
            uiState.inspectedClassName = targetName || targetId;
            uiState.editingClassId = '';

            const existing = findSkillClass(registry, targetId) || findSkillClass(registry, targetName);
            if (existing?.compiled) {
                uiState.statusMessage = '';
                renderModal();
                return;
            }

            uiState.busy = true;
            uiState.busyMessage = `Compiling ${targetName || targetId}…`;
            renderModal();
            try {
                const res = await compileClassCardWithAgent(
                    targetName || targetId,
                    {
                        kind,
                        parents,
                        existingClasses: Object.values(registry.classes || {}).map(c => c.name).filter(Boolean),
                    },
                    settings,
                    { force: false },
                );
                if (res.ok && res.classCard) {
                    const loreNote = res.lorebookBooksUsed?.length
                        ? ` (lorebooks: ${res.lorebookBooksUsed.join(', ')})`
                        : '';
                    uiState.statusMessage = res.fallback
                        ? `Compiled ${res.classCard.name} (local fallback).`
                        : `Compiled Class Card for ${res.classCard.name}${loreNote}.`;
                    try { saveSettingsFn(); } catch (_) { /* non-fatal */ }
                    if (mirrorLorebookFn) {
                        try {
                            void Promise.resolve(mirrorLorebookFn(settings, { chatId })).catch(() => {});
                        } catch (_) { /* non-fatal */ }
                    }
                }
            } catch (_) {
                uiState.statusMessage = `Could not compile ${targetName || targetId}.`;
            } finally {
                uiState.busy = false;
                uiState.busyMessage = '';
                renderModal();
            }
            return;
        }

        if (action === 'pin-ambition' || action === 'pin-custom-ambition') {
            let targetName = '';
            let kind = 'custom';
            let condition = '';
            let parents = [];

            if (action === 'pin-custom-ambition') {
                const input = overlay.querySelector('[data-cs-input="custom-ambition"]');
                targetName = cleanStr(input?.value || '', 80);
                if (!targetName) {
                    uiState.statusMessage = 'Enter a target class or custom ambition name first.';
                    renderModal();
                    return;
                }
            } else {
                targetName = cleanStr(actionEl.dataset.className || '', 80);
                kind = cleanStr(actionEl.dataset.rosterKind || 'promotion', 24);
                condition = cleanStr(actionEl.dataset.condition || '', 240);
                parents = parseParentsAttr(actionEl.dataset.parents);
            }
            if (!targetName) return;

            uiState.busy = true;
            uiState.busyMessage = `Compiling Ambition checklist for ${targetName}…`;
            renderModal();
            try {
                const ambRes = await compileAmbitionChecklistWithAgent(
                    { name: targetName, kind, condition, parents },
                    {
                        currentClass: activeSubject.activeClassName,
                        history: activeSubject.history,
                        level: subjectLevel,
                        condition,
                        kind,
                    },
                    settings,
                );
                if (!findSkillClass(registry, targetName)?.compiled) {
                    await compileClassCardWithAgent(
                        targetName,
                        { kind: kind === 'custom' ? 'base' : kind, parents },
                        settings,
                        { force: false },
                    ).catch(() => {});
                }
                setClassAmbition(activeSubject, targetName, {
                    kind,
                    steps: ambRes?.ok && Array.isArray(ambRes.steps) ? ambRes.steps : undefined,
                    registry,
                    level: subjectLevel,
                });
                uiState.statusMessage = `Pinned Ambition: ${targetName}.`;
                commitMutation(state, settings, chatId, 'pin_ambition', { mirrorLorebook: true, companion: selectedComp });
            } catch (_) {
                setClassAmbition(activeSubject, targetName, { kind, registry, level: subjectLevel });
                uiState.statusMessage = `Pinned Ambition: ${targetName} (default checklist).`;
                commitMutation(state, settings, chatId, 'pin_ambition', { companion: selectedComp });
            } finally {
                uiState.busy = false;
                uiState.busyMessage = '';
                renderModal();
            }
            return;
        }

        if (action === 'transition-class' || action === 'confirm-transition' || action === 'reequip-class') {
            const isConfirm = action === 'confirm-transition';
            const isReequip = action === 'reequip-class';
            let targetName = '';
            let targetId = '';
            let transitionType = 'change';
            let rosterKind = '';
            let parents = [];

            if (isConfirm) {
                const pending = uiState.pendingConfirm;
                uiState.pendingConfirm = null;
                if (!pending) {
                    renderModal();
                    return;
                }
                targetName = cleanStr(pending.className || '', 80);
                targetId = slugifySkill(pending.classId || targetName, '');
                transitionType = cleanStr(pending.transitionType || 'change', 20) || 'change';
                rosterKind = cleanStr(pending.rosterKind || '', 24);
                parents = Array.isArray(pending.parents) ? pending.parents.filter(Boolean) : [];
            } else {
                uiState.pendingConfirm = null;
                targetName = cleanStr(actionEl.dataset.className || '', 80);
                targetId = slugifySkill(actionEl.dataset.classId || targetName, '');
                transitionType = isReequip
                    ? 'change'
                    : (cleanStr(actionEl.dataset.transitionType || 'change', 20) || 'change');
                rosterKind = isReequip
                    ? 'reequip'
                    : cleanStr(actionEl.dataset.rosterKind || '', 24);
                parents = parseParentsAttr(actionEl.dataset.parents);
            }

            if (!targetName || !targetId) {
                renderModal();
                return;
            }

            const effectiveRosterSubject = isCompanion
                ? { ...activeSubject, roster: getSubjectRosterWithCardSeeds(activeSubject, registry) }
                : activeSubject;
            const isReclaimAction = rosterKind === 'reclaim' || eligTargetWasSealed(activeSubject, targetId, targetName);
            const rosterHit = (isReequip || rosterKind === 'reclaim')
                ? null
                : findRosterItemForEvaluation(effectiveRosterSubject, targetId, targetName, rosterKind);
            const effectiveKind = isReequip
                ? 'reequip'
                : (rosterKind === 'reclaim'
                    ? 'reclaim'
                    : (rosterHit?.kind || rosterKind || (transitionType === 'promotion' ? 'promotion' : (transitionType === 'hybrid' ? 'hybrid' : 'change'))));
            const effectiveParents = parents.length
                ? parents
                : (Array.isArray(rosterHit?.item?.parents) ? rosterHit.item.parents.filter(Boolean) : []);
            const evalTarget = {
                kind: effectiveKind,
                classId: targetId,
                className: targetName,
                status: rosterHit?.item?.status || (activeSubject.ambition?.targetClassId === targetId ? activeSubject.ambition.status : 'available'),
                condition: rosterHit?.item?.condition || '',
                parents: effectiveParents,
                reason: rosterHit?.item?.reason || '',
            };
            const evalCtx = { settings, registry, level: subjectLevel, inCombat };
            const elig = evaluateClassTransitionEligibility(activeSubject, evalTarget, evalCtx) || {
                allowed: true,
                locked: false,
                bypassActive: false,
                softWarning: '',
                reasons: [],
                missingSummary: '',
            };

            if (elig.locked) {
                uiState.pendingConfirm = null;
                uiState.statusMessage = (Array.isArray(elig.reasons) && elig.reasons[0]) || 'Transition requirements not met.';
                renderModal();
                return;
            }

            if (action === 'transition-class' && elig.softWarning) {
                uiState.pendingConfirm = {
                    classId: targetId,
                    className: targetName,
                    transitionType,
                    rosterKind: effectiveKind,
                    parents: effectiveParents,
                    warning: elig.softWarning,
                };
                uiState.statusMessage = '';
                renderModal();
                return;
            }

            uiState.busy = true;
            uiState.busyMessage = `Transitioning to ${targetName}…`;
            renderModal();
            try {
                if (!findSkillClass(registry, targetId)?.compiled && !findSkillClass(registry, targetName)?.compiled) {
                    await compileClassCardWithAgent(
                        targetName,
                        {
                            kind: transitionType === 'change' ? 'base' : transitionType,
                            parents: effectiveParents,
                        },
                        settings,
                        { force: false },
                    ).catch(() => {});
                }
                const recheckElig = evaluateClassTransitionEligibility(activeSubject, evalTarget, evalCtx);
                if (recheckElig?.locked) {
                    uiState.statusMessage = (Array.isArray(recheckElig.reasons) && recheckElig.reasons[0]) || 'Transition requirements not met.';
                    return;
                }
                const res = transitionClass(
                    activeSubject,
                    {
                        type: transitionType,
                        toClassId: targetId,
                        toClassName: targetName,
                        parents: effectiveParents,
                        reason: isReclaimAction
                            ? 'Reclaimed sealed class at safe zone'
                            : (isReequip
                                ? 'Re-equipped past class at safe zone'
                                : 'Safe-zone transition via Class Codex'),
                    },
                    registry,
                    {
                        requireCapstone: isCompanion ? false : settings.classSystemRequireCapstone === true,
                        level: subjectLevel,
                        sandboxBypass: settings.classSystemSandboxBypass === true,
                    },
                );
                if (res.ok) {
                    uiState.pendingConfirm = null;
                    uiState.inspectedClassId = '';
                    uiState.editingClassId = '';
                    uiState.statusMessage = isReclaimAction
                        ? `Reclaimed ${targetName} (restored ${res.restoredMastery}/100 mastery).`
                        : (isReequip
                            ? `Re-equipped ${targetName} (restored ${res.restoredMastery}/100 mastery).`
                            : `Transitioned to ${targetName}.`);
                    commitMutation(state, settings, chatId, (isReequip || isReclaimAction) ? 'reequip_class' : 'transition_class', {
                        mirrorLorebook: true,
                        companion: selectedComp,
                        syncPartyHeader: isCompanion,
                    });
                }
            } finally {
                uiState.busy = false;
                uiState.busyMessage = '';
                renderModal();
            }
        }
    };

    // Replace previous listeners cleanly when reusing an existing overlay.
    if (_activeModalSession?.overlay === overlay) {
        if (_activeModalSession.onClick) overlay.removeEventListener('click', _activeModalSession.onClick);
        if (_activeModalSession.onChange) overlay.removeEventListener('change', _activeModalSession.onChange);
    }
    if (_activeKeydownHandler) {
        document.removeEventListener('keydown', _activeKeydownHandler);
    }

    const onClick = (event) => {
        if (event.target === overlay) {
            closeClassCodexModal();
            return;
        }
        const actionEl = event.target?.closest?.('[data-cs-action]');
        if (!actionEl || !overlay.contains(actionEl)) return;
        event.preventDefault();
        event.stopPropagation();
        void handleAction(actionEl);
    };

    const onChange = (event) => {
        const changeEl = event.target?.closest?.('[data-cs-change]');
        if (!changeEl || !overlay.contains(changeEl)) return;
        const kind = changeEl.dataset.csChange || '';
        const settings = getSettingsFn();
        if (!settings || typeof settings !== 'object') return;

        if (kind === 'toggle-inject-lorebooks') {
            settings.classSystemInjectLorebooks = !!changeEl.checked;
            persistLorebookSettingChange('toggle_inject_lorebooks');
            if (settings.classSystemInjectLorebooks && !uiState.availableLorebooks.length) {
                void refreshModalLorebooks();
            } else {
                renderModal();
            }
            return;
        }

        if (kind === 'toggle-lorebook-book') {
            const book = String(changeEl.dataset.book || '').trim();
            if (!book) return;
            const current = normalizeLorebookFilterList(settings.classSystemLorebookFilter);
            if (changeEl.checked) {
                if (!current.includes(book)) current.push(book);
                settings.classSystemLorebookFilter = current;
            } else {
                settings.classSystemLorebookFilter = current.filter(name => name !== book);
            }
            persistLorebookSettingChange('toggle_lorebook_filter');
            renderModal();
        }
    };

    const onKeydown = (event) => {
        if (event.key === 'Escape') {
            closeClassCodexModal();
        }
    };

    overlay.addEventListener('click', onClick);
    overlay.addEventListener('change', onChange);
    document.addEventListener('keydown', onKeydown);
    _activeKeydownHandler = onKeydown;
    _activeModalSession = { overlay, onClick, onChange, renderModal };

    renderModal();
    return overlay;
}

// ── Settings Panel Binding & Sync ────────────────────────────────────────────

function resolveSettingsFromArg(depsOrSettings) {
    if (!depsOrSettings || typeof depsOrSettings !== 'object') return null;
    if (typeof depsOrSettings.getSettings === 'function') return depsOrSettings.getSettings();
    return depsOrSettings;
}

/**
 * Populate the multi-select Class Codex lorebook checklist inside Settings,
 * matching the State Tracker's `#rpg_tracker_lorebook_list` UX.
 *
 * @param {object} [deps]
 * @returns {Promise<string[]>}
 */
export async function refreshClassSystemLorebookList(deps = {}) {
    if (typeof document === 'undefined') return [];
    const listEl = document.getElementById('rpg_class_system_lorebook_list');
    if (!listEl) return [];

    const safeDeps = deps && typeof deps === 'object' ? deps : {};
    const getSettingsFn = typeof safeDeps.getSettings === 'function'
        ? safeDeps.getSettings
        : () => resolveSettingsFromArg(safeDeps);
    const saveSettingsFn = typeof safeDeps.saveSettings === 'function' ? safeDeps.saveSettings : () => {};
    const onStateChangedFn = typeof safeDeps.onStateChanged === 'function' ? safeDeps.onStateChanged : () => {};
    const listLorebooksFn = typeof safeDeps.getAvailableLorebookNames === 'function'
        ? safeDeps.getAvailableLorebookNames
        : () => getAvailableLorebookNames();

    const settings = getSettingsFn() || {};
    const selectedBooks = normalizeLorebookFilterList(settings.classSystemLorebookFilter);
    const selectedSet = new Set(selectedBooks);

    let worldNames = [];
    try {
        worldNames = normalizeLorebookFilterList(await listLorebooksFn());
    } catch (_) {
        worldNames = [];
    }

    const availableSet = new Set(worldNames);
    const allDisplayBooks = [
        ...worldNames,
        ...selectedBooks.filter(book => !availableSet.has(book)),
    ];

    listEl.innerHTML = '';

    if (!allDisplayBooks.length) {
        listEl.innerHTML = '<i style="opacity:0.6;">No lorebooks found.</i>';
        return [];
    }

    for (const bookName of allDisplayBooks) {
        const label = document.createElement('label');
        label.className = 'checkbox_label';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.dataset.book = bookName;
        input.checked = selectedSet.has(bookName);

        const span = document.createElement('span');
        span.textContent = !availableSet.has(bookName) ? `${bookName} (not found)` : bookName;

        input.addEventListener('change', () => {
            const liveSettings = getSettingsFn();
            if (!liveSettings || typeof liveSettings !== 'object') return;
            const current = normalizeLorebookFilterList(liveSettings.classSystemLorebookFilter);
            if (input.checked) {
                if (!current.includes(bookName)) current.push(bookName);
                liveSettings.classSystemLorebookFilter = current;
            } else {
                liveSettings.classSystemLorebookFilter = current.filter(name => name !== bookName);
            }
            try { saveSettingsFn(); } catch (_) { /* non-fatal */ }
            try { onStateChangedFn({ settings: liveSettings, reason: 'toggle_lorebook_filter' }); } catch (_) { /* non-fatal */ }
            dispatchClassSystemChanged();
        });

        label.appendChild(input);
        label.appendChild(span);
        listEl.appendChild(label);
    }

    return worldNames;
}

// ── Standalone Draggable Floating Class Mini-Widget ──────────────────────────

function readWidgetStorageItem(key) {
    try {
        if (typeof localStorage === 'undefined') return null;
        return localStorage.getItem(key);
    } catch (_) {
        return null;
    }
}

function writeWidgetStorageItem(key, value) {
    try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(key, String(value));
    } catch (_) { /* non-fatal */ }
}

function readWidgetStorageJson(key) {
    const raw = readWidgetStorageItem(key);
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return null;
    }
}

function writeWidgetStorageJson(key, value) {
    try {
        writeWidgetStorageItem(key, JSON.stringify(value));
    } catch (_) { /* non-fatal */ }
}

function resolveActiveClassStateForWidget(deps = {}, settings = null) {
    const liveSettings = settings || resolveSettingsFromArg(deps) || {};
    if (deps && typeof deps === 'object' && deps.state && typeof deps.state === 'object') {
        return deps.state;
    }
    const chatId = typeof deps?.getChatId === 'function'
        ? String(deps.getChatId() || '').trim()
        : String(deps?.chatId || liveSettings.activeChatId || liveSettings.currentChatId || '').trim();
    const resolvedChatId = chatId || 'default';
    let state = getClassSystemState(liveSettings, resolvedChatId);
    if (!state && resolvedChatId === 'default' && liveSettings.classSystemByChat && typeof liveSettings.classSystemByChat === 'object') {
        const firstKey = Object.keys(liveSettings.classSystemByChat)[0];
        if (firstKey) state = getClassSystemState(liveSettings, firstKey);
    }
    if (!state) {
        const memo = typeof deps?.getCurrentMemo === 'function'
            ? String(deps.getCurrentMemo() ?? '')
            : String(liveSettings.currentMemo || '');
        const inferredClass = extractClassFromMemo(memo);
        state = createEmptyClassSystemState(resolvedChatId, inferredClass);
    }
    return state;
}

function clampWidgetPosition(x, y, el) {
    const winW = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
        ? window.innerWidth
        : 1280;
    const winH = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
        ? window.innerHeight
        : 720;
    const width = el?.offsetWidth > 0 ? el.offsetWidth : 235;
    const height = el?.offsetHeight > 0 ? el.offsetHeight : 120;
    const maxX = Math.max(8, winW - width - 8);
    const maxY = Math.max(8, winH - height - 8);
    return {
        x: Math.max(8, Math.min(maxX, Math.round(x))),
        y: Math.max(8, Math.min(maxY, Math.round(y))),
    };
}

function getDefaultWidgetPosition(el) {
    const winW = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
        ? window.innerWidth
        : 1280;
    const winH = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
        ? window.innerHeight
        : 720;
    const width = el?.offsetWidth > 0 ? el.offsetWidth : 235;
    const height = el?.offsetHeight > 0 ? el.offsetHeight : 130;
    return clampWidgetPosition(winW - width - 24, winH - height - 96, el);
}

function buildFloatingClassWidgetInnerMarkup(state, settings = {}, options = {}) {
    const safeState = state && typeof state === 'object' ? state : {};
    const collapsed = options?.collapsed === true;
    const rawClassName = cleanStr(safeState.activeClassName, 80);
    const hasActiveClass = Boolean(rawClassName);
    const activeName = rawClassName || 'No Class';
    const mastery = hasActiveClass ? Math.max(0, Math.min(100, Math.round(Number(safeState.mastery) || 0))) : 0;
    const tier = getMasteryTier(mastery);
    const tierLabel = hasActiveClass ? tier.label : 'Unassigned';
    const tierClass = hasActiveClass ? `rt-cs-tier-${escapeHtml(tier.id)}` : 'rt-cs-tier-none';
    const isReady = Boolean(safeState.capstonePending === true || safeState.ambition?.status === 'ready');

    const readyDotHtml = isReady
        ? '<span class="rt-cfw-ready-dot" title="Capstone or Ambition Ready!"></span>'
        : '';

    const capstoneHtml = safeState.capstonePending === true
        ? '<div class="rt-cfw-capstone-note">✨ Capstone Trial Ready!</div>'
        : '';

    const ambition = safeState.ambition && safeState.ambition.targetName ? safeState.ambition : null;
    let ambitionHtml = '';
    if (ambition) {
        const steps = Array.isArray(ambition.steps) ? ambition.steps : [];
        const doneCount = steps.filter(s => s && s.done).length;
        const totalCount = steps.length;
        const ambStatus = ambition.status === 'ready' ? 'ready' : (ambition.status === 'blocked' ? 'blocked' : 'active');
        const readyBadge = ambStatus === 'ready'
            ? '<span class="rt-cfw-ambition-ready">Ready!</span>'
            : '';
        ambitionHtml = `<div class="rt-cfw-ambition rt-cfw-ambition-${escapeHtml(ambStatus)}">
            <span class="rt-cfw-ambition-target" title="${escapeHtml(ambition.targetName)}">${escapeHtml(ambition.targetName)} (${doneCount}/${totalCount})</span>
            ${readyBadge}
        </div>`;
    }

    return `<div class="rt-cfw-header" data-cs-widget-drag="1">
            <span class="rt-cfw-icon" aria-hidden="true">🎓</span>
            <span class="rt-cfw-class-name" title="${escapeHtml(activeName)}">${escapeHtml(activeName)}</span>
            <span class="rt-cfw-tier-badge ${tierClass}">${escapeHtml(tierLabel)}</span>
            ${readyDotHtml}
            <div class="rt-cfw-header-actions">
                <button type="button" class="rt-cfw-icon-btn" data-cs-widget-action="toggle-collapse" title="${collapsed ? 'Expand Class Widget' : 'Collapse Class Widget'}" aria-label="${collapsed ? 'Expand Class Widget' : 'Collapse Class Widget'}" aria-expanded="${collapsed ? 'false' : 'true'}">${collapsed ? '▾' : '▴'}</button>
                <button type="button" class="rt-cfw-icon-btn" data-cs-widget-action="close-widget" title="Hide Floating Class Widget" aria-label="Hide Floating Class Widget">✕</button>
            </div>
        </div>
        <div class="rt-cfw-body">
            <div class="rt-cfw-mastery-row">
                <div class="rt-cfw-bar-wrap" role="progressbar" aria-valuenow="${mastery}" aria-valuemin="0" aria-valuemax="100">
                    <div class="rt-cfw-bar-fill" style="width:${mastery}%;"></div>
                </div>
                <span class="rt-cfw-mastery-count">${mastery}/100</span>
            </div>
            ${capstoneHtml}
            ${ambitionHtml}
            <div class="rt-cfw-footer">
                <button type="button" class="rt-cfw-codex-btn" data-cs-widget-action="open-codex">📜 Codex</button>
            </div>
        </div>`;
}

/**
 * Pure, zero-DOM HTML builder for the standalone Floating Class Mini-Widget.
 *
 * @param {object|null} state
 * @param {Record<string, any>} [settings]
 * @param {{ collapsed?: boolean }} [options]
 * @returns {string}
 */
export function buildFloatingClassWidgetMarkup(state, settings = {}, options = {}) {
    const collapsed = options?.collapsed === true;
    const inner = buildFloatingClassWidgetInnerMarkup(state, settings, { collapsed });
    return `<div id="${FLOATING_WIDGET_ID}" class="rt-class-floating-widget${collapsed ? ' is-collapsed' : ''}" role="region" aria-label="Floating Class Widget">${inner}</div>`;
}

/**
 * Sync the tracker header Floating Class Widget toggle button (`#rt-class-widget-btn`)
 * visibility, active highlight, and ready indicator dot.
 *
 * @param {object} [deps]
 * @returns {HTMLElement|null}
 */
export function syncClassWidgetHeaderButton(deps = {}) {
    if (typeof document === 'undefined') return null;
    const btn = document.getElementById('rt-class-widget-btn');
    if (!btn) return null;

    const settings = resolveSettingsFromArg(deps) || {};
    const enabled = settings.classSystemEnabled === true;
    btn.style.display = enabled ? '' : 'none';
    btn.classList.toggle('is-active', enabled && settings.classSystemFloatingWidget === true);

    let hasReady = false;
    if (enabled) {
        const state = resolveActiveClassStateForWidget(deps, settings);
        hasReady = Boolean(state && (state.capstonePending === true || state.ambition?.status === 'ready'));
    }
    btn.classList.toggle('has-ready', hasReady);
    return btn;
}

/**
 * Remove `#rt-class-floating-widget` and clean up active drag/resize/state listeners.
 */
export function destroyFloatingClassWidget() {
    if (_widgetDragCleanup) {
        try { _widgetDragCleanup(); } catch (_) { /* non-fatal */ }
        _widgetDragCleanup = null;
    }
    if (typeof document !== 'undefined') {
        const el = document.getElementById(FLOATING_WIDGET_ID);
        if (el) el.remove();
        if (_widgetChangeListener) {
            document.removeEventListener(CLASS_SYSTEM_CHANGED_EVENT, _widgetChangeListener);
            _widgetChangeListener = null;
        }
    }
    if (typeof window !== 'undefined' && _widgetResizeListener) {
        window.removeEventListener('resize', _widgetResizeListener);
        _widgetResizeListener = null;
    }
}

/**
 * Create, update, or destroy `#rt-class-floating-widget` according to current
 * Dynamic Class System settings and chat state.
 *
 * @param {object} [deps]
 * @returns {HTMLElement|null}
 */
export function syncFloatingClassWidget(deps = {}) {
    syncClassWidgetHeaderButton(deps);
    if (typeof document === 'undefined' || !document.body) return null;

    const safeDeps = deps && typeof deps === 'object' ? deps : {};
    const settings = resolveSettingsFromArg(safeDeps) || {};
    if (settings.classSystemEnabled !== true || settings.classSystemFloatingWidget !== true) {
        destroyFloatingClassWidget();
        return null;
    }

    _widgetDeps = safeDeps;
    const state = resolveActiveClassStateForWidget(safeDeps, settings);
    const collapsed = readWidgetStorageItem(WIDGET_COLLAPSED_STORAGE_KEY) === 'true';

    let el = document.getElementById(FLOATING_WIDGET_ID);
    if (!el) {
        el = document.createElement('div');
        el.id = FLOATING_WIDGET_ID;
        document.body.appendChild(el);
    }
    el.className = `rt-class-floating-widget${collapsed ? ' is-collapsed' : ''}`;
    el.setAttribute('role', 'region');
    el.setAttribute('aria-label', 'Floating Class Widget');
    el.innerHTML = buildFloatingClassWidgetInnerMarkup(state, settings, { collapsed });

    const savedPos = readWidgetStorageJson(WIDGET_POS_STORAGE_KEY);
    const pos = savedPos && Number.isFinite(Number(savedPos.x)) && Number.isFinite(Number(savedPos.y))
        ? clampWidgetPosition(Number(savedPos.x), Number(savedPos.y), el)
        : getDefaultWidgetPosition(el);
    el.style.left = `${pos.x}px`;
    el.style.top = `${pos.y}px`;
    el.style.right = 'auto';
    el.style.bottom = 'auto';

    if (!el._cfwBound) {
        el._cfwBound = true;
        let isDragging = false;

        const startDrag = (event) => {
            if (isDragging) return;
            if (event.button !== undefined && event.button !== 0) return;
            if (event.target?.closest?.('[data-cs-widget-action]')) return;
            const dragHandle = event.target?.closest?.('[data-cs-widget-drag="1"]');
            if (!dragHandle || !el.contains(dragHandle)) return;

            isDragging = true;
            event.preventDefault();
            const usePointer = event.type === 'pointerdown';
            const startX = Number(event.clientX) || 0;
            const startY = Number(event.clientY) || 0;
            const rect = typeof el.getBoundingClientRect === 'function'
                ? el.getBoundingClientRect()
                : { left: 0, top: 0 };
            const parsedLeft = parseFloat(el.style.left);
            const parsedTop = parseFloat(el.style.top);
            const origLeft = Number.isFinite(parsedLeft) ? parsedLeft : rect.left;
            const origTop = Number.isFinite(parsedTop) ? parsedTop : rect.top;
            let currentPos = clampWidgetPosition(origLeft, origTop, el);

            const onMove = (moveEvent) => {
                const dx = (Number(moveEvent.clientX) || 0) - startX;
                const dy = (Number(moveEvent.clientY) || 0) - startY;
                currentPos = clampWidgetPosition(origLeft + dx, origTop + dy, el);
                el.style.left = `${currentPos.x}px`;
                el.style.top = `${currentPos.y}px`;
            };

            const cleanup = () => {
                isDragging = false;
                if (usePointer) {
                    document.removeEventListener('pointermove', onMove);
                    document.removeEventListener('pointerup', onUp);
                    document.removeEventListener('pointercancel', onUp);
                } else {
                    document.removeEventListener('mousemove', onMove);
                    document.removeEventListener('mouseup', onUp);
                }
                if (_widgetDragCleanup === cleanup) _widgetDragCleanup = null;
            };

            const onUp = () => {
                cleanup();
                writeWidgetStorageJson(WIDGET_POS_STORAGE_KEY, currentPos);
            };

            _widgetDragCleanup = cleanup;
            if (usePointer) {
                document.addEventListener('pointermove', onMove);
                document.addEventListener('pointerup', onUp);
                document.addEventListener('pointercancel', onUp);
            } else {
                document.addEventListener('mousemove', onMove);
                document.addEventListener('mouseup', onUp);
            }
        };

        el.addEventListener('pointerdown', startDrag);
        el.addEventListener('mousedown', startDrag);

        el.addEventListener('click', (event) => {
            const actionEl = event.target?.closest?.('[data-cs-widget-action]');
            if (!actionEl || !el.contains(actionEl)) return;
            event.preventDefault();
            event.stopPropagation();
            const action = actionEl.dataset.csWidgetAction || '';

            if (action === 'open-codex') {
                openClassCodexModal(_widgetDeps);
                return;
            }

            if (action === 'toggle-collapse') {
                const nextCollapsed = !(readWidgetStorageItem(WIDGET_COLLAPSED_STORAGE_KEY) === 'true');
                writeWidgetStorageItem(WIDGET_COLLAPSED_STORAGE_KEY, nextCollapsed ? 'true' : 'false');
                syncFloatingClassWidget(_widgetDeps);
                return;
            }

            if (action === 'close-widget') {
                const liveSettings = resolveSettingsFromArg(_widgetDeps);
                if (liveSettings && typeof liveSettings === 'object') {
                    liveSettings.classSystemFloatingWidget = false;
                    if (typeof _widgetDeps?.saveSettings === 'function') {
                        try { _widgetDeps.saveSettings(); } catch (_) { /* non-fatal */ }
                    }
                    if (typeof _widgetDeps?.onStateChanged === 'function') {
                        try { _widgetDeps.onStateChanged({ settings: liveSettings, reason: 'toggle_floating_widget' }); } catch (_) { /* non-fatal */ }
                    }
                }
                syncClassSystemSettingsUi(_widgetDeps);
                syncClassWidgetHeaderButton(_widgetDeps);
                destroyFloatingClassWidget();
            }
        });
    }

    if (!_widgetChangeListener) {
        _widgetChangeListener = () => {
            syncFloatingClassWidget(_widgetDeps);
        };
        document.addEventListener(CLASS_SYSTEM_CHANGED_EVENT, _widgetChangeListener);
    }

    if (!_widgetResizeListener && typeof window !== 'undefined') {
        _widgetResizeListener = () => {
            const widget = document.getElementById(FLOATING_WIDGET_ID);
            if (!widget) return;
            const rawLeft = parseFloat(widget.style.left);
            const rawTop = parseFloat(widget.style.top);
            if (Number.isFinite(rawLeft) && Number.isFinite(rawTop)) {
                const clamped = clampWidgetPosition(rawLeft, rawTop, widget);
                widget.style.left = `${clamped.x}px`;
                widget.style.top = `${clamped.y}px`;
            }
        };
        window.addEventListener('resize', _widgetResizeListener);
    }

    return el;
}

/**
 * Toggle `settings.classSystemFloatingWidget` on or off, persist settings,
 * sync Settings UI and Floating Class Widget, and return the new boolean state.
 *
 * @param {object} [deps]
 * @returns {boolean}
 */
export function toggleFloatingClassWidget(deps = {}) {
    const safeDeps = deps && typeof deps === 'object' ? deps : {};
    const settings = resolveSettingsFromArg(safeDeps);
    if (!settings || typeof settings !== 'object') return false;

    const next = !(settings.classSystemFloatingWidget === true);
    settings.classSystemFloatingWidget = next;

    if (typeof safeDeps.saveSettings === 'function') {
        try { safeDeps.saveSettings(); } catch (_) { /* non-fatal */ }
    }
    syncClassSystemSettingsUi(safeDeps);
    syncFloatingClassWidget(safeDeps);
    if (typeof safeDeps.onStateChanged === 'function') {
        try { safeDeps.onStateChanged({ settings, reason: 'toggle_floating_widget' }); } catch (_) { /* non-fatal */ }
    }
    return next;
}

/**
 * Sync Dynamic Class System settings controls in the settings drawer from
 * persisted settings. Completely independent of any other combat module toggle.
 *
 * @param {object} deps
 */
export function syncClassSystemSettingsUi(deps = {}) {
    if (typeof document === 'undefined') return;
    const settings = resolveSettingsFromArg(deps);
    if (!settings) return;

    const enabledEl = document.getElementById('rpg_class_system_enabled');
    if (enabledEl) enabledEl.checked = settings.classSystemEnabled === true;

    const optionsWrap = document.getElementById('rpg_class_system_options');
    if (optionsWrap) optionsWrap.style.display = settings.classSystemEnabled === true ? '' : 'none';

    const capstoneEl = document.getElementById('rpg_class_system_require_capstone');
    if (capstoneEl) capstoneEl.checked = settings.classSystemRequireCapstone === true;

    const trackCompanionsEl = document.getElementById('rpg_class_system_track_companions');
    if (trackCompanionsEl) trackCompanionsEl.checked = settings.classSystemTrackCompanions === true;

    const allowLewdEl = document.getElementById('rpg_class_system_allow_lewd_classes');
    if (allowLewdEl) allowLewdEl.checked = settings.classSystemAllowLewdClasses === true;

    const sandboxEl = document.getElementById('rpg_class_system_sandbox_bypass');
    if (sandboxEl) sandboxEl.checked = settings.classSystemSandboxBypass === true;

    const floatingWidgetEl = document.getElementById('rpg_class_system_floating_widget');
    if (floatingWidgetEl) floatingWidgetEl.checked = settings.classSystemFloatingWidget === true;

    const injectLoreEl = document.getElementById('rpg_class_system_inject_lorebooks');
    if (injectLoreEl) injectLoreEl.checked = settings.classSystemInjectLorebooks === true;

    const loreGroupEl = document.getElementById('rpg_class_system_lorebook_filter_group');
    if (loreGroupEl) {
        loreGroupEl.style.display = settings.classSystemInjectLorebooks === true ? '' : 'none';
    }
    if (settings.classSystemInjectLorebooks === true) {
        const listEl = document.getElementById('rpg_class_system_lorebook_list');
        if (listEl) {
            const existingInputs = listEl.querySelectorAll('input[type="checkbox"][data-book]');
            if (existingInputs.length > 0) {
                const selectedSet = new Set(normalizeLorebookFilterList(settings.classSystemLorebookFilter));
                existingInputs.forEach(inp => {
                    inp.checked = selectedSet.has(String(inp.dataset.book || ''));
                });
            } else {
                void refreshClassSystemLorebookList(deps);
            }
        }
    }

    const promptEl = document.getElementById('rpg_class_system_gm_prompt');
    if (promptEl) {
        if ('placeholder' in promptEl) {
            promptEl.placeholder = DEFAULT_CLASS_SYSTEM_GM_PROMPT;
        }
        if (document.activeElement !== promptEl) {
            promptEl.value = String(settings.classSystemGmPrompt || '') || DEFAULT_CLASS_SYSTEM_GM_PROMPT;
        }
    }

    syncClassWidgetHeaderButton(deps);
}

/**
 * Bind Dynamic Class System controls in Extension Settings. Safe to call
 * multiple times (tracks per-element binding markers) and completely
 * independent of any other combat module setting.
 *
 * @param {{
 *   getSettings?: () => Record<string, any>,
 *   saveSettings?: () => any,
 *   getChatId?: () => string,
 *   onStateChanged?: (info: object) => any,
 *   getCurrentMemo?: () => string,
 *   setCurrentMemo?: (memo: string) => any,
 *   renderTracker?: () => any,
 *   mirrorSkillRegistryToLorebook?: (settings: object, options?: object) => Promise<any>|any,
 *   getAvailableLorebookNames?: () => Promise<string[]>|string[],
 *   getRecentChatText?: () => string,
 * }} [deps]
 */
export function bindClassSystemSettings(deps = {}) {
    if (typeof document === 'undefined') return;
    const safeDeps = deps && typeof deps === 'object' ? deps : {};
    const getSettingsFn = typeof safeDeps.getSettings === 'function'
        ? safeDeps.getSettings
        : () => resolveSettingsFromArg(safeDeps);
    const saveSettingsFn = typeof safeDeps.saveSettings === 'function' ? safeDeps.saveSettings : () => {};
    const onStateChangedFn = typeof safeDeps.onStateChanged === 'function' ? safeDeps.onStateChanged : () => {};

    const notify = (reason) => {
        const settings = getSettingsFn();
        try { saveSettingsFn(); } catch (_) { /* non-fatal */ }
        syncClassSystemSettingsUi(safeDeps);
        try { onStateChangedFn({ settings, reason }); } catch (_) { /* non-fatal */ }
        dispatchClassSystemChanged();
    };

    const enabledEl = document.getElementById('rpg_class_system_enabled');
    if (enabledEl && !enabledEl._csBound) {
        enabledEl._csBound = true;
        enabledEl.addEventListener('change', () => {
            const settings = getSettingsFn();
            if (!settings) return;
            settings.classSystemEnabled = !!enabledEl.checked;
            syncFloatingClassWidget(safeDeps);
            notify('toggle_enabled');
        });
    }

    const capstoneEl = document.getElementById('rpg_class_system_require_capstone');
    if (capstoneEl && !capstoneEl._csBound) {
        capstoneEl._csBound = true;
        capstoneEl.addEventListener('change', () => {
            const settings = getSettingsFn();
            if (!settings) return;
            settings.classSystemRequireCapstone = !!capstoneEl.checked;
            notify('toggle_require_capstone');
        });
    }

    const trackCompanionsEl = document.getElementById('rpg_class_system_track_companions');
    if (trackCompanionsEl && !trackCompanionsEl._csBound) {
        trackCompanionsEl._csBound = true;
        trackCompanionsEl.addEventListener('change', () => {
            const settings = getSettingsFn();
            if (!settings) return;
            settings.classSystemTrackCompanions = !!trackCompanionsEl.checked;
            notify('toggle_track_companions');
            if (typeof _activeModalSession?.renderModal === 'function') {
                try { _activeModalSession.renderModal(); } catch (_) { /* non-fatal */ }
            }
        });
    }

    const allowLewdEl = document.getElementById('rpg_class_system_allow_lewd_classes');
    if (allowLewdEl && !allowLewdEl._csBound) {
        allowLewdEl._csBound = true;
        allowLewdEl.addEventListener('change', () => {
            const settings = getSettingsFn();
            if (!settings) return;
            settings.classSystemAllowLewdClasses = !!allowLewdEl.checked;
            notify('toggle_allow_lewd_classes');
        });
    }

    const sandboxEl = document.getElementById('rpg_class_system_sandbox_bypass');
    if (sandboxEl && !sandboxEl._csBound) {
        sandboxEl._csBound = true;
        sandboxEl.addEventListener('change', () => {
            const settings = getSettingsFn();
            if (!settings) return;
            settings.classSystemSandboxBypass = !!sandboxEl.checked;
            notify('toggle_sandbox_bypass');
        });
    }

    const floatingWidgetEl = document.getElementById('rpg_class_system_floating_widget');
    if (floatingWidgetEl && !floatingWidgetEl._csBound) {
        floatingWidgetEl._csBound = true;
        floatingWidgetEl.addEventListener('change', () => {
            const settings = getSettingsFn();
            if (!settings) return;
            settings.classSystemFloatingWidget = !!floatingWidgetEl.checked;
            syncFloatingClassWidget(safeDeps);
            notify('toggle_floating_widget');
        });
    }

    const injectLoreEl = document.getElementById('rpg_class_system_inject_lorebooks');
    if (injectLoreEl && !injectLoreEl._csBound) {
        injectLoreEl._csBound = true;
        injectLoreEl.addEventListener('change', async () => {
            const settings = getSettingsFn();
            if (!settings) return;
            settings.classSystemInjectLorebooks = !!injectLoreEl.checked;
            const loreGroupEl = document.getElementById('rpg_class_system_lorebook_filter_group');
            if (loreGroupEl) loreGroupEl.style.display = settings.classSystemInjectLorebooks ? '' : 'none';
            if (settings.classSystemInjectLorebooks) {
                await refreshClassSystemLorebookList(safeDeps);
            }
            notify('toggle_inject_lorebooks');
        });
    }

    const refreshLoreBtn = document.getElementById('rpg_class_system_lorebook_refresh');
    if (refreshLoreBtn && !refreshLoreBtn._csBound) {
        refreshLoreBtn._csBound = true;
        refreshLoreBtn.addEventListener('click', async (event) => {
            event.preventDefault();
            await refreshClassSystemLorebookList(safeDeps);
        });
    }

    const promptEl = document.getElementById('rpg_class_system_gm_prompt');
    if (promptEl && !promptEl._csBound) {
        promptEl._csBound = true;
        const onPromptChange = () => {
            const settings = getSettingsFn();
            if (!settings) return;
            const raw = String(promptEl.value || '');
            settings.classSystemGmPrompt = raw.trim() === DEFAULT_CLASS_SYSTEM_GM_PROMPT.trim() ? '' : raw;
            try { saveSettingsFn(); } catch (_) { /* non-fatal */ }
            try { onStateChangedFn({ settings, reason: 'gm_prompt' }); } catch (_) { /* non-fatal */ }
        };
        promptEl.addEventListener('input', onPromptChange);
        promptEl.addEventListener('change', onPromptChange);
    }

    const resetPromptBtn = document.getElementById('rpg_class_system_reset_prompt');
    if (resetPromptBtn && !resetPromptBtn._csBound) {
        resetPromptBtn._csBound = true;
        resetPromptBtn.addEventListener('click', (event) => {
            event.preventDefault();
            const settings = getSettingsFn();
            if (!settings) return;
            settings.classSystemGmPrompt = '';
            notify('reset_gm_prompt');
        });
    }

    const openCodexBtn = document.getElementById('rpg_class_system_open_codex');
    if (openCodexBtn && !openCodexBtn._csBound) {
        openCodexBtn._csBound = true;
        openCodexBtn.addEventListener('click', (event) => {
            event.preventDefault();
            openClassCodexModal(safeDeps);
        });
    }

    syncClassSystemSettingsUi(safeDeps);
}
