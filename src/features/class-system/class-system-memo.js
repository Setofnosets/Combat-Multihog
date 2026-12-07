/**
 * class-system-memo.js — deterministic `[CLASS_SYSTEM]` State Memo block
 * renderer and `[ABILITIES]` skill synchronizer.
 *
 * Code owns `[CLASS_SYSTEM]` serialization completely so the State Tracker LLM
 * never has to do mastery or ambition arithmetic. All formatting uses native
 * renderer.js custom markers (`((BADGE))`, `((XPBAR))`, `((PROGRESS))`,
 * `((OBJ))`, `((INFO))`).
 */

import { areClassNamesEquivalent, getMasteryTier } from './class-system-constants.js';
import { computeActiveClassLoadout } from './class-system-engine.js';
import { normalizeSkillKey } from '../skill-registry/skill-registry.js';

const CLASS_SYSTEM_BLOCK_RX = /\[CLASS_SYSTEM\][\s\S]*?\[\/CLASS_SYSTEM\]/i;
const CLASS_SYSTEM_BLOCK_RX_GLOBAL = /\[CLASS_SYSTEM\][\s\S]*?\[\/CLASS_SYSTEM\]/gi;
const ABILITIES_BLOCK_RX = /\[ABILITIES\]([\s\S]*?)\[\/ABILITIES\]/i;
const CHARACTER_BLOCK_RX = /(\[CHARACTER\])([\s\S]*?)(\[\/CHARACTER\])/i;
const PARTY_BLOCK_RX = /(\[PARTY\])([\s\S]*?)(\[\/PARTY\])/i;
const NON_CHARACTER_HEADER_RX = /^(?:character|unknown|user|name|willpower|combat|gear|attr|attributes|saves|skills|traits|abilities|hd|status|hp|ac|stats|notes|party|species|race|class|level)$/i;
const LEVEL_SEGMENT_RX = /^(?:level|lvl|lv\.?)\s*[:.]?\s*\d+$/i;
const TRAILING_LEVEL_RX = /^(.+?)\s+((?:level|lvl|lv\.?)\s*[:.]?\s*\d+)$/i;
const LEADING_LEVEL_RX = /^((?:level|lvl|lv\.?)\s*[:.]?\s*\d+\s*[-:,·/]?\s*)(.+)$/i;

function cleanText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function stripHiddenHookComments(value) {
    return cleanText(String(value ?? '').replace(/<!--[\s\S]*?-->/g, ' '));
}

function formatAmbitionStatusLabel(status) {
    if (status === 'ready') return 'Ready';
    if (status === 'blocked') return 'Blocked';
    return 'Active';
}

function formatBonusesSummary(bonuses) {
    if (!bonuses || typeof bonuses !== 'object') return '';
    const parts = [];
    const saveEntries = Object.entries(bonuses.saves || {})
        .filter(([, value]) => Number(value) > 0)
        .map(([save, value]) => `+${value} ${save.toUpperCase()}`);
    if (saveEntries.length) parts.push(`Saves ${saveEntries.join(', ')}`);

    const skillEntries = Object.entries(bonuses.skills || {})
        .filter(([, value]) => Number(value) > 0)
        .map(([skill, value]) => `+${value} ${skill}`);
    if (skillEntries.length) parts.push(`Skills ${skillEntries.join(', ')}`);

    return parts.join(' | ');
}

function formatRosterOption(item, includeParents = false) {
    const statusTag = item.status === 'ready' ? ' [Ready]' : '';
    const parentStr = includeParents && Array.isArray(item.parents) && item.parents.length
        ? `${item.parents.join(' + ')}`
        : '';
    const detailBits = [parentStr, item.condition].filter(Boolean);
    const detail = detailBits.length ? ` (${detailBits.join(': ')})` : '';
    return `${item.name}${statusTag}${detail}`;
}

function formatEvolutionMemoOption(item) {
    const name = stripHiddenHookComments(item.name);
    const statusTag = (item.status === 'ready' || item.gmReady === true) ? ' [Ready]' : '';
    const cond = stripHiddenHookComments(item.condition);
    const detail = cond ? ` (${cond})` : '';
    return `${name}${statusTag}${detail}`;
}

function formatTransformationMemoOption(item, state) {
    const name = stripHiddenHookComments(item.name);
    const isActive = Boolean(
        state?.activeFormName
        && ((state.activeFormId && item.formId === state.activeFormId)
            || areClassNamesEquivalent(name, state.activeFormName)),
    );
    let statusTag = '';
    if (isActive) statusTag = ' [Active]';
    else if (item.status === 'unlocked') statusTag = ' [Unlocked]';
    else if (item.status === 'ready' || item.gmReady === true) statusTag = ' [Ready]';
    const cond = stripHiddenHookComments(item.condition);
    const detail = cond ? ` (${cond})` : '';
    return `${name}${statusTag}${detail}`;
}

function formatCompanionMemoSummary(comp, options = {}) {
    if (!comp || typeof comp !== 'object') return '';
    if (comp.paused === true || comp.role !== 'party') return '';
    const includeRaces = options?.includeRaces !== false;
    const name = cleanText(comp.name);
    const activeClassName = cleanText(comp.activeClassName);
    if (!name || !activeClassName) return '';

    const raceName = includeRaces ? stripHiddenHookComments(comp.raceName) : '';
    const classDisplay = raceName ? `${raceName} · ${activeClassName}` : activeClassName;

    const mastery = Math.max(0, Math.min(100, Math.round(Number(comp.mastery) || 0)));
    const tier = getMasteryTier(mastery);
    const details = [tier.label, `${mastery}/100`];

    const forcedClass = cleanText(comp.forcedArc?.className);
    if (forcedClass) {
        if (areClassNamesEquivalent(forcedClass, activeClassName)) {
            details.push('Forced');
        } else {
            details.push(`Forced: ${forcedClass}`);
        }
    } else if (comp.forcedArc?.active === true) {
        details.push('Forced');
    }

    if (includeRaces) {
        const forcedRace = stripHiddenHookComments(comp.forcedRaceArc?.raceName);
        if (forcedRace) {
            details.push(`Forced Race: ${forcedRace}`);
        }
        const activeForm = stripHiddenHookComments(comp.activeFormName);
        if (activeForm) {
            details.push(`Form: ${activeForm}`);
        }
    }

    const ambitionTarget = stripHiddenHookComments(comp.ambition?.targetName);
    if (ambitionTarget) {
        details.push(`Ambition: ${ambitionTarget}`);
    }

    if (includeRaces) {
        const lineageTarget = stripHiddenHookComments(comp.raceAmbition?.targetName);
        if (lineageTarget) {
            details.push(`Lineage: ${lineageTarget}`);
        }
    }

    return `${name} — ${classDisplay} (${details.join(', ')})`;
}

/**
 * Deterministically serialize the current Dynamic Class System state into a
 * `[CLASS_SYSTEM]...[/CLASS_SYSTEM]` State Memo block.
 *
 * Hidden ambition and lineage hooks (`ambition.hooks`, `raceAmbition.hooks`,
 * `step.hooks`, and companion hooks) are intentionally excluded so `[CLASS_SYSTEM]`
 * never leaks GM lead notes.
 *
 * @param {object} state
 * @param {object|null} [registry]
 * @param {{ includeCompanions?: boolean, includeRaces?: boolean, includeEvolutions?: boolean, includeTransformations?: boolean }} [options]
 * @returns {string}
 */
export function buildClassSystemMemoBlock(state, registry = null, options = {}) {
    if (!state || typeof state !== 'object') return '';

    const includeRaces = options?.includeRaces !== false;
    const includeEvolutions = includeRaces && options?.includeEvolutions !== false;
    const includeTransformations = includeRaces && options?.includeTransformations !== false;

    const hasClass = Boolean(state.activeClassName);
    const hasRaceInfo = includeRaces && Boolean(
        state.raceName
        || state.forcedRaceArc?.raceName
        || state.activeFormName
        || state.raceAmbition?.targetName,
    );
    if (!hasClass && !hasRaceInfo) return '';

    const lines = ['[CLASS_SYSTEM]'];

    if (hasClass) {
        const tier = getMasteryTier(state.mastery);
        const mastery = Math.max(0, Math.min(100, Math.round(Number(state.mastery) || 0)));

        // Active class + tier badge
        lines.push(`Active Class: ((BADGE)) ${state.activeClassName} (${tier.label})`);

        // Mastery progress bar
        const masterySuffix = state.capstonePending
            ? ' (Capstone Ready)'
            : (mastery >= 100 ? ' (Mastered)' : '');
        lines.push(`Mastery: ((XPBAR)) ${mastery}/100${masterySuffix}`);
    }

    // Race, forced species arc, and active transformation form
    if (includeRaces) {
        const raceLabel = stripHiddenHookComments(state.raceName);
        if (raceLabel) {
            lines.push(`Race: ((BADGE)) ${raceLabel}${state.bloodlineAwakened ? ' (Awakened)' : ''}`);
        }
        const forcedRaceLabel = stripHiddenHookComments(state.forcedRaceArc?.raceName);
        if (forcedRaceLabel) {
            const causePart = stripHiddenHookComments(state.forcedRaceArc?.cause);
            lines.push(`Forced Race Arc: ((INFO)) ${forcedRaceLabel}${causePart ? ` · ${causePart}` : ''}`);
        }
        const activeFormLabel = stripHiddenHookComments(state.activeFormName);
        if (activeFormLabel) {
            lines.push(`Active Form: ((BADGE)) ${activeFormLabel}`);
        }
    }

    // Forced class arc banner if active
    if (state.forcedArc?.className) {
        const traitNote = state.forcedArc.suppressPriorTraits
            ? 'Prior class traits suppressed'
            : 'Prior class traits active';
        const causePart = state.forcedArc.cause ? `${state.forcedArc.cause} · ` : '';
        lines.push(`Forced Arc: ((INFO)) ${causePart}${traitNote}`);
    }

    // Ambition progress + checklist (never includes hidden `hooks`)
    if (state.ambition?.targetName) {
        const steps = Array.isArray(state.ambition.steps) ? state.ambition.steps : [];
        const doneCount = steps.filter(step => step.done).length;
        const totalCount = steps.length;
        const statusLabel = formatAmbitionStatusLabel(state.ambition.status);
        const ambitionTarget = stripHiddenHookComments(state.ambition.targetName);
        if (ambitionTarget) {
            lines.push(`Ambition: ${ambitionTarget} — Progress: ((PROGRESS)) ${doneCount}/${totalCount} (${statusLabel})`);
            for (const step of steps) {
                const mark = step.done ? '✓' : '○';
                const stepLabel = stripHiddenHookComments(step.label);
                if (stepLabel) {
                    lines.push(`((OBJ)) ${mark} ${stepLabel}`);
                }
            }
            if (state.ambition.status === 'blocked') {
                const blockedReason = stripHiddenHookComments(state.ambition.blockedReason) || 'Needs an alternate path';
                lines.push(`Ambition Note: ((INFO)) Blocked — ${blockedReason}`);
            }
        }
    }

    // Lineage Goal progress + checklist (never includes hidden `hooks`)
    if (includeRaces && state.raceAmbition?.targetName) {
        const raceSteps = Array.isArray(state.raceAmbition.steps) ? state.raceAmbition.steps : [];
        const doneCount = raceSteps.filter(step => step.done).length;
        const totalCount = raceSteps.length;
        const statusLabel = formatAmbitionStatusLabel(state.raceAmbition.status);
        const lineageTarget = stripHiddenHookComments(state.raceAmbition.targetName);
        if (lineageTarget) {
            lines.push(`Lineage Goal: ${lineageTarget} — Progress: ((PROGRESS)) ${doneCount}/${totalCount} (${statusLabel})`);
            for (const step of raceSteps) {
                const mark = step.done ? '✓' : '○';
                const stepLabel = stripHiddenHookComments(step.label);
                if (stepLabel) {
                    lines.push(`((OBJ)) ${mark} ${stepLabel}`);
                }
            }
            if (state.raceAmbition.status === 'blocked') {
                const blockedReason = stripHiddenHookComments(state.raceAmbition.blockedReason) || 'Needs an alternate path';
                lines.push(`Lineage Goal Note: ((INFO)) Blocked — ${blockedReason}`);
            }
        }
    }

    if (hasClass) {
        const loadout = computeActiveClassLoadout(state, registry);

        // Permanent Mastered Capstones & bounded cumulative bonuses
        if (loadout.masteredClasses.length) {
            const capText = loadout.masteredClasses
                .map(entry => (entry.capstoneName ? `${entry.name}: ${entry.capstoneName}` : entry.name))
                .join('; ');
            lines.push(`Mastered Capstones: ((INFO)) ${capText}`);
        }
        const bonusText = formatBonusesSummary(loadout.bonuses);
        if (bonusText) {
            lines.push(`Mastery Bonuses: ((INFO)) ${bonusText}`);
        }
    }

    // Living Roster: Promotions, Hybrids, Discoverables
    const promotions = (state.roster?.promotions || []).filter(item => item && item.status !== 'lost');
    if (promotions.length) {
        lines.push(`Promotion Paths: ${promotions.map(item => formatRosterOption(item, false)).join('; ')}`);
    }

    const hybrids = (state.roster?.hybrids || []).filter(item => item && item.status !== 'lost');
    if (hybrids.length) {
        lines.push(`Hybrid Classes: ${hybrids.map(item => formatRosterOption(item, true)).join('; ')}`);
    }

    const discoverables = (state.roster?.discoverables || []).filter(item => item && item.status !== 'lost');
    if (discoverables.length) {
        lines.push(`Discoverable Classes: ${discoverables.map(item => formatRosterOption(item, false)).join('; ')}`);
    }

    // Living Race Roster: Evolutions & Transformations
    if (includeEvolutions) {
        const evolutions = (state.raceRoster?.evolutions || []).filter(item => item && item.status !== 'lost');
        if (evolutions.length) {
            lines.push(`Evolutions: ${evolutions.map(formatEvolutionMemoOption).join('; ')}`);
        }
    }

    if (includeTransformations) {
        const transformations = (state.raceRoster?.transformations || []).filter(item => item && item.status !== 'lost');
        if (transformations.length) {
            lines.push(`Transformations: ${transformations.map(item => formatTransformationMemoOption(item, state)).join('; ')}`);
        }
    }

    // Switchable Past Classes (all history entries except active)
    const pastClasses = Object.values(state.history || {})
        .filter(entry => entry && entry.classId && entry.classId !== state.activeClassId)
        .sort((a, b) => (Number(b.lastActiveAt) || 0) - (Number(a.lastActiveAt) || 0));
    if (pastClasses.length) {
        const formattedPast = pastClasses.map(entry => {
            const flags = [`${entry.mastery}/100`];
            if (entry.mastered) flags.push('Mastered');
            if (entry.suppressed) flags.push('Suppressed');
            if (entry.reclaimLocked) flags.push(entry.reclaimUnlocked ? 'Reclaim Ready' : 'Sealed');
            return `${entry.name} (${flags.join(', ')})`;
        });
        lines.push(`Past Classes: ${formattedPast.join(', ')}`);
    }

    // Optional compact 1-line summary for active non-paused party companions
    if (options?.includeCompanions !== false && state.companions) {
        const rawCompanions = Array.isArray(state.companions)
            ? state.companions
            : (typeof state.companions === 'object' ? Object.values(state.companions) : []);
        const companionSummaries = rawCompanions
            .map(comp => formatCompanionMemoSummary(comp, { includeRaces }))
            .filter(Boolean);
        if (companionSummaries.length) {
            lines.push(`Companions: ${companionSummaries.join('; ')}`);
        }
    }

    lines.push('[/CLASS_SYSTEM]');
    return lines.join('\n');
}

/**
 * Strip any `[CLASS_SYSTEM]...[/CLASS_SYSTEM]` blocks from a State Memo.
 * @param {string} memo
 * @returns {string}
 */
export function stripClassSystemBlock(memo) {
    const source = String(memo || '');
    if (!CLASS_SYSTEM_BLOCK_RX.test(source)) return source;
    return source
        .replace(CLASS_SYSTEM_BLOCK_RX_GLOBAL, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Replace an existing `[CLASS_SYSTEM]` block in `memo`, or append it when absent.
 * Passing an empty `block` removes any existing `[CLASS_SYSTEM]` block.
 *
 * @param {string} memo
 * @param {string} block
 * @returns {string}
 */
export function replaceClassSystemBlock(memo, block) {
    const source = String(memo || '');
    const next = String(block || '').trim();
    if (!next) return stripClassSystemBlock(source);
    if (CLASS_SYSTEM_BLOCK_RX.test(source)) {
        return source
            .replace(CLASS_SYSTEM_BLOCK_RX_GLOBAL, () => next)
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }
    return `${source.trimEnd()}${source.trim() ? '\n\n' : ''}${next}`.trim();
}

function extractAbilityNameFromLine(rawLine) {
    const stripped = cleanText(rawLine).replace(/^[-*+•]\s*/, '');
    if (!stripped) return '';
    // Match "Name (description)" or "Name: description"
    const parenIdx = stripped.indexOf('(');
    const colonIdx = stripped.indexOf(':');
    let cut = -1;
    if (parenIdx > 0 && (colonIdx < 0 || parenIdx < colonIdx)) cut = parenIdx;
    else if (colonIdx > 0) cut = colonIdx;
    return cleanText(cut > 0 ? stripped.slice(0, cut) : stripped);
}

function formatClassSkillAbilityLine(skill) {
    const name = cleanText(skill?.name);
    if (!name) return '';
    const mech = skill?.mechanics || {};
    let desc = cleanText(skill?.brief || skill?.description || skill?.effectSummary || '');

    if (mech.passive === true && !/^\s*passive\b/i.test(desc)) {
        desc = desc ? `Passive: ${desc}` : 'Passive: class trait';
    } else if (mech.noncombat === true && !/^\s*non-?combat\b/i.test(desc)) {
        desc = desc ? `Noncombat: ${desc}` : 'Noncombat: class ability';
    } else if (mech.utility === true && !/^\s*utility\b/i.test(desc)) {
        desc = desc ? `Utility: ${desc}` : 'Utility: class ability';
    }

    if ((mech.resource === 'willpower' || mech.resource === 'both') && !/\bwillpower\b/i.test(desc)) {
        const dmg = mech.willpowerDamage || mech.damage || '1d6';
        const outcome = mech.willpowerOutcome && mech.willpowerOutcome !== 'defeat'
            ? `, on break: ${mech.willpowerOutcome}`
            : '';
        desc = `${desc ? `${desc}; ` : ''}Willpower ${dmg}${outcome}`;
    }

    if (!mech.passive && !mech.unlimited && Number(mech.maxUses) > 0 && !/\b\d+\s*\/\s*\d+\b/.test(desc)) {
        const uses = Math.round(Number(mech.maxUses));
        desc = `${desc ? `${desc}, ` : ''}${uses}/${uses} per rest`;
    }

    if (skill?.isCapstone && !/\[capstone\]/i.test(desc)) {
        desc = `${desc ? `${desc} ` : ''}[Capstone]`;
    }

    return desc ? `${name} (${desc})` : name;
}

/**
 * Synchronize unlocked active class skills and permanent Mastered Capstones
 * into the State Memo's `[ABILITIES]` block, cleanly removing shelved
 * unmastered skills from prior classes without touching non-class abilities.
 *
 * @param {string} memo
 * @param {{ allSkills?: object[], shelvedSkills?: string[] }} loadout
 * @returns {string}
 */
export function syncClassSkillsIntoMemo(memo, loadout) {
    const source = String(memo || '');
    if (!loadout || typeof loadout !== 'object') return source;

    const activeSkills = Array.isArray(loadout.allSkills) ? loadout.allSkills : [];
    const activeNameSet = new Set(activeSkills.map(skill => normalizeSkillKey(skill?.name)).filter(Boolean));
    const shelvedSet = new Set(
        (Array.isArray(loadout.shelvedSkills) ? loadout.shelvedSkills : [])
            .map(name => normalizeSkillKey(name))
            .filter(key => key && !activeNameSet.has(key)),
    );

    const match = source.match(ABILITIES_BLOCK_RX);
    if (!match) {
        if (!activeSkills.length) return source;
        const lines = activeSkills.map(formatClassSkillAbilityLine).filter(Boolean);
        if (!lines.length) return source;
        const newBlock = `[ABILITIES]\n${lines.join('\n')}\n[/ABILITIES]`;
        return `${source.trimEnd()}${source.trim() ? '\n\n' : ''}${newBlock}`.trim();
    }

    const existingLines = String(match[1] || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);

    const keptLines = [];
    const presentKeys = new Set();
    for (const line of existingLines) {
        const abilityName = extractAbilityNameFromLine(line);
        const key = normalizeSkillKey(abilityName);
        if (key && shelvedSet.has(key)) continue;
        keptLines.push(line);
        if (key) presentKeys.add(key);
    }

    for (const skill of activeSkills) {
        const key = normalizeSkillKey(skill?.name);
        if (!key || presentKeys.has(key)) continue;
        const formatted = formatClassSkillAbilityLine(skill);
        if (formatted) {
            keptLines.push(formatted);
            presentKeys.add(key);
        }
    }

    const rebuilt = keptLines.length
        ? `[ABILITIES]\n${keptLines.join('\n')}\n[/ABILITIES]`
        : `[ABILITIES]\n[/ABILITIES]`;

    return source.replace(ABILITIES_BLOCK_RX, () => rebuilt);
}

/**
 * Extract the player character's name, class name, and level from a State Memo.
 * Handles both standard Multihog `[CHARACTER]` headers (`Aria (Paladin): 24/24 HP`,
 * `Korgath Iron-Hide (Dwarven Warrior, Level 3): 32/32 HP`) and key-value lines
 * (`Name: Aria` / `Class: Paladin (Level 3)`), plus `[XP]` level fallback.
 *
 * @param {string} memo
 * @returns {{ pcName: string, className: string, level: number }}
 */
export function extractPcIdentityFromMemo(memo) {
    const src = String(memo || '');
    const charMatch = src.match(/\[CHARACTER\]([\s\S]*?)\[\/CHARACTER\]/i);
    const rawBody = charMatch ? charMatch[1] : '';
    const body = rawBody
        .replace(/<[^>]+>/g, '')
        .replace(/\(\([^)]*\)\)/g, '')
        .trim();

    const cleanClassCandidate = (raw) => {
        let cleaned = cleanText(raw);
        // Strip leading or trailing Level decorations
        cleaned = cleaned
            .replace(/^(?:level|lvl|lv\.?)\s*\d+\s*[-:,·/]?\s*/i, '')
            .replace(/\s*\((?:level|lvl|lv\.?)\s*\d+[^)]*\)\s*$/i, '')
            .replace(/\s*(?:,|·|-|\/)?\s*(?:level|lvl|lv\.?)\s*\d+\s*$/i, '')
            .trim();
        // If comma-separated (e.g. "Human, Paladin" or "Paladin, Level 4"), prefer the last non-level segment or whole phrase if concise
        if (cleaned.includes(',')) {
            const parts = cleaned.split(',').map(p => p.trim()).filter(p => p && !/^(?:level|lvl|lv\.?)\s*\d+$/i.test(p));
            if (parts.length) cleaned = parts[parts.length - 1];
        }
        // If slash-separated like "Elf / Wizard" or "Human / Battle Mage", take the class side (last non-empty segment)
        if (/\s*\/\s*/.test(cleaned)) {
            const parts = cleaned.split(/\s*\/\s*/).map(p => p.trim()).filter(Boolean);
            if (parts.length >= 2) cleaned = parts[parts.length - 1];
        }
        if (!cleaned || /^(unknown|none|n\/a|hp|ac|pc|player|character)$/i.test(cleaned)) return '';
        return cleaned.slice(0, 80);
    };

    let pcName = '';
    let className = '';

    if (body) {
        const nameLine = body.match(/(?:^|\n)\s*(?:[-*+•]\s*)?Name\s*:\s*([^\n|]+)/i);
        if (nameLine && nameLine[1]) {
            const cand = cleanText(nameLine[1]);
            if (cand && !/^(character|unknown|user|name)$/i.test(cand)) pcName = cand.slice(0, 60);
        }

        const classLine = body.match(/(?:^|\n)\s*(?:[-*+•]\s*)?Class\s*[:|]\s*([^\n|]+)/i);
        if (classLine && classLine[1]) {
            className = cleanClassCandidate(classLine[1]);
        }

        // Standard Multihog format on first non-empty line:
        // "Aria (Paladin): 24/24 HP" or "Korgath Iron-Hide (Dwarven Warrior): 32/32 HP"
        const firstLine = body.split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
        const headerMatch = firstLine.match(/^(?:[-*+•]\s*)?([^(\n:]{1,60}?)\s*\(\s*([^)\n]{2,90}?)\s*\)\s*(?::|$)/);
        if (headerMatch) {
            const headerName = cleanText(headerMatch[1]);
            if (!pcName && headerName && !/^(character|unknown|user|name|willpower|combat|gear|attr|saves|skills|traits|abilities|hd|status)$/i.test(headerName)) {
                pcName = headerName.slice(0, 60);
            }
            if (!className) {
                className = cleanClassCandidate(headerMatch[2]);
            }
        } else if (!pcName) {
            const plainHeader = firstLine.match(/^(?:[-*+•]\s*)?([^(:\[\n]{2,50}?)\s*:\s*\d+\s*\/\s*\d+\s*HP\b/i);
            if (plainHeader && plainHeader[1]) {
                const headerName = cleanText(plainHeader[1]);
                if (headerName && !/^(character|unknown|user|name)$/i.test(headerName)) {
                    pcName = headerName.slice(0, 60);
                }
            }
        }
    }

    const xpMatch = src.match(/\[XP\]([\s\S]*?)\[\/XP\]/i);
    const levelArea = `${body}\n${xpMatch ? xpMatch[1] : ''}`;
    const levelMatch = levelArea.match(/\b(?:Level|Lvl|Lv\.?)\s*[:.]?\s*(\d+)\b/i);
    const level = levelMatch ? Math.max(1, parseInt(levelMatch[1], 10) || 1) : 1;

    return {
        pcName: pcName || 'Player',
        className,
        level,
    };
}

function stripHeaderLineDecorations(rawPrefix) {
    let text = String(rawPrefix || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\(\([^)]*\)\)/g, ' ')
        .replace(/^\s*[-*+•]\s*/, '');
    text = cleanText(text);
    let prev = '';
    while (text && text !== prev) {
        prev = text;
        text = text
            .replace(/^(\*\*|__|\*|_)+/, '')
            .replace(/(\*\*|__|\*|_)+$/, '')
            .trim();
    }
    return text;
}

function findFirstSingleParenGroup(line) {
    const src = String(line || '');
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (ch === '<') {
            const closeTag = src.indexOf('>', i + 1);
            if (closeTag !== -1) {
                i = closeTag + 1;
                continue;
            }
        }
        if (ch === '(' && src[i + 1] === '(') {
            const closeMarker = src.indexOf('))', i + 2);
            if (closeMarker !== -1) {
                i = closeMarker + 2;
                continue;
            }
        }
        if (ch === '(') {
            let depth = 1;
            let j = i + 1;
            while (j < src.length && depth > 0) {
                if (src[j] === '(') depth += 1;
                else if (src[j] === ')') depth -= 1;
                j += 1;
            }
            if (depth === 0) {
                return { openIdx: i, closeIdx: j - 1 };
            }
            return null;
        }
        i += 1;
    }
    return null;
}

function replaceClassSegmentText(segment, nextClass) {
    const trimmed = String(segment || '').trim();
    if (!trimmed) return nextClass;
    if (LEVEL_SEGMENT_RX.test(trimmed)) return trimmed;

    const trailingLevel = trimmed.match(TRAILING_LEVEL_RX);
    if (trailingLevel && !LEVEL_SEGMENT_RX.test(trailingLevel[1].trim())) {
        return `${nextClass} ${trailingLevel[2].trim()}`;
    }

    const leadingLevel = trimmed.match(LEADING_LEVEL_RX);
    if (leadingLevel && !LEVEL_SEGMENT_RX.test(leadingLevel[2].trim())) {
        return `${leadingLevel[1]}${nextClass}`;
    }

    return nextClass;
}

function replaceClassInSlashSegment(segment, nextClass) {
    const raw = String(segment || '');
    if (!raw.includes('/')) {
        return replaceClassSegmentText(raw, nextClass);
    }
    const tokens = raw.split(/(\s*\/\s*)/);
    let targetIdx = -1;
    for (let i = 0; i < tokens.length; i += 2) {
        const part = tokens[i].trim();
        if (part && !LEVEL_SEGMENT_RX.test(part)) {
            targetIdx = i;
        }
    }
    if (targetIdx === -1) {
        return `${nextClass} / ${raw.trim()}`;
    }
    tokens[targetIdx] = replaceClassSegmentText(tokens[targetIdx], nextClass);
    return tokens.join('');
}

function replaceClassInHeaderParen(insideParen, nextClass) {
    const raw = String(insideParen || '').trim();
    if (!raw) return nextClass;

    if (!raw.includes(',')) {
        if (LEVEL_SEGMENT_RX.test(raw)) {
            return `${nextClass}, ${raw}`;
        }
        return replaceClassInSlashSegment(raw, nextClass);
    }

    const parts = raw.split(',').map(part => part.trim());
    let targetIdx = -1;
    for (let i = 0; i < parts.length; i += 1) {
        if (parts[i] && !LEVEL_SEGMENT_RX.test(parts[i])) {
            targetIdx = i;
        }
    }
    if (targetIdx === -1) {
        return [nextClass, ...parts.filter(Boolean)].join(', ');
    }
    parts[targetIdx] = replaceClassInSlashSegment(parts[targetIdx], nextClass);
    return parts.filter(Boolean).join(', ');
}

/**
 * Deterministically update the `(Class)` header for `companionName` inside a
 * `[PARTY]...[/PARTY]` State Memo block without touching any other lines or stats.
 *
 * Preserves level/race suffixes (`(OldClass, Lv 3)`, `(High Elf, Cleric, Level 4)`,
 * `(Race / OldClass)`), leading bullets, and optional HTML/`((MARKER))` wrappers.
 * Returns `memo` unchanged if `[PARTY]` is absent, `companionName` is not found,
 * or `newClassName` is empty.
 *
 * @param {string} memo
 * @param {string} companionName
 * @param {string} newClassName
 * @returns {string}
 */
export function syncCompanionClassHeaderInPartyMemo(memo, companionName, newClassName) {
    const targetName = cleanText(companionName);
    const nextClass = cleanText(newClassName);
    if (!targetName || !nextClass || typeof memo !== 'string' || !memo) {
        return memo;
    }

    const partyMatch = memo.match(PARTY_BLOCK_RX);
    if (!partyMatch) return memo;

    const targetLower = targetName.toLowerCase();
    const body = partyMatch[2];
    const parts = body.split(/(\r?\n)/);
    let changed = false;

    for (let idx = 0; idx < parts.length; idx += 2) {
        const line = parts[idx];
        if (!line || !line.trim()) continue;

        const bounds = findFirstSingleParenGroup(line);
        if (!bounds) continue;

        const beforeParen = line.slice(0, bounds.openIdx);
        const insideParen = line.slice(bounds.openIdx + 1, bounds.closeIdx);
        const afterParen = line.slice(bounds.closeIdx + 1);

        const candidateName = stripHeaderLineDecorations(beforeParen);
        if (!candidateName || candidateName.toLowerCase() !== targetLower) continue;
        if (!/^\s*(?::|,|$|\(\(|<\/?[a-z][^>]*>|—|\||[-–]\s)/i.test(afterParen)) continue;

        const updatedInside = replaceClassInHeaderParen(insideParen, nextClass);
        if (updatedInside === insideParen) continue;

        parts[idx] = `${line.slice(0, bounds.openIdx + 1)}${updatedInside}${line.slice(bounds.closeIdx)}`;
        changed = true;
    }

    if (!changed) return memo;

    const rebuiltBody = parts.join('');
    return memo.replace(PARTY_BLOCK_RX, (_, openTag, _oldBody, closeTag) => `${openTag}${rebuiltBody}${closeTag}`);
}

const EXPLICIT_SPECIES_LINE_RX = /^(\s*(?:[-*+•]\s*)?(?:\*\*|__)?(?:Species|Race)(?:\*\*|__)?\s*[:|=]\s*(?:\(\([^)]*\)\)\s*)?)([^|\r\n;]*?)(\s*(?:[|;].*)?)$/i;
const INLINE_SPECIES_SEGMENT_RX = /((?:\||;)\s*(?:\*\*|__)?(?:Species|Race)(?:\*\*|__)?\s*[:|=]\s*(?:\(\([^)]*\)\)\s*)?)([^|\r\n;]*?)(\s*(?:[|;].*)?)$/i;
const PREFIXED_INLINE_SPECIES_RX = /^(\s*(?:[-*+•]\s*)?[^:\n(|]{1,60}?\s*(?::|\||—)\s*(?:\*\*|__)?(?:Species|Race)(?:\*\*|__)?\s*[:|=]\s*(?:\(\([^)]*\)\)\s*)?)([^|\r\n;]*?)(\s*(?:[|;].*)?)$/i;
const PLAIN_HP_HEADER_RX = /^(?:[-*+•]\s*)?([^(:\[\n]{2,60}?)\s*:\s*\d+\s*\/\s*\d+\s*HP\b/i;

function replaceSpeciesInExplicitLine(line, nextRace) {
    if (!line || !line.trim()) return { matched: false, line };

    let match = line.match(EXPLICIT_SPECIES_LINE_RX);
    if (match) {
        const updated = `${match[1]}${nextRace}${match[3]}`;
        return { matched: true, line: updated };
    }

    match = line.match(INLINE_SPECIES_SEGMENT_RX);
    if (match) {
        const updated = line.slice(0, match.index) + `${match[1]}${nextRace}${match[3]}`;
        return { matched: true, line: updated };
    }

    match = line.match(PREFIXED_INLINE_SPECIES_RX);
    if (match) {
        const updated = `${match[1]}${nextRace}${match[3]}`;
        return { matched: true, line: updated };
    }

    return { matched: false, line };
}

function replaceRaceInHeaderParen(insideParen, nextRace) {
    const raw = String(insideParen || '').trim();
    if (!raw) return insideParen;

    const commaParts = raw.split(',').map(part => part.trim());
    const tokenizedParts = commaParts.map(part => part.split(/(\s*\/\s*)/));

    const nonLevelLeaves = [];
    for (let cIdx = 0; cIdx < tokenizedParts.length; cIdx += 1) {
        const tokens = tokenizedParts[cIdx];
        for (let tIdx = 0; tIdx < tokens.length; tIdx += 2) {
            const seg = tokens[tIdx].trim();
            if (!seg || LEVEL_SEGMENT_RX.test(seg)) continue;
            nonLevelLeaves.push({ cIdx, tIdx, text: seg });
        }
    }

    // Require >= 2 non-level segments (e.g. "OldRace, Class" or "OldRace / Class");
    // never alter class-only single-segment headers such as "Paladin" or "Paladin, Level 3".
    if (nonLevelLeaves.length < 2) {
        return insideParen;
    }

    const firstLeaf = nonLevelLeaves[0];
    tokenizedParts[firstLeaf.cIdx][firstLeaf.tIdx] = replaceClassSegmentText(firstLeaf.text, nextRace);
    return tokenizedParts.map(tokens => tokens.join('')).filter(Boolean).join(', ');
}

/**
 * Deterministically synchronize a character's species/race in a State Memo:
 * - When `isPc === true`, updates `Species: <Old>` / `Race: <Old>` inside `[CHARACTER]`,
 *   or falls back to a multi-part header `Name (OldRace, Class):` / `Name (OldRace / Class):`
 *   while preserving Class and Level. Never alters single-segment class headers like `Aria (Paladin):`.
 * - When `isPc === false`, updates `Species: <Old>` / `Race: <Old>` under `characterName`'s entry
 *   inside `[PARTY]`, or falls back to `characterName`'s multi-part `(OldRace, Class)` header.
 *
 * @param {string} memo
 * @param {string} characterName
 * @param {string} newRaceName
 * @param {boolean} [isPc=true]
 * @returns {string}
 */
export function syncSpeciesInMemo(memo, characterName, newRaceName, isPc = true) {
    const nextRace = cleanText(newRaceName);
    if (!nextRace || typeof memo !== 'string' || !memo) {
        return memo;
    }

    const pcFlag = typeof isPc === 'object' && isPc !== null
        ? isPc.isPc === true
        : isPc === true;

    if (pcFlag) {
        const charMatch = memo.match(CHARACTER_BLOCK_RX);
        if (!charMatch) return memo;

        const body = charMatch[2];
        const parts = body.split(/(\r?\n)/);
        let explicitMatched = false;
        let changed = false;

        for (let idx = 0; idx < parts.length; idx += 2) {
            const res = replaceSpeciesInExplicitLine(parts[idx], nextRace);
            if (res.matched) {
                explicitMatched = true;
                if (res.line !== parts[idx]) {
                    parts[idx] = res.line;
                    changed = true;
                }
                break;
            }
        }

        if (!explicitMatched) {
            for (let idx = 0; idx < parts.length; idx += 2) {
                const line = parts[idx];
                if (!line || !line.trim()) continue;
                const bounds = findFirstSingleParenGroup(line);
                if (bounds) {
                    const beforeParen = stripHeaderLineDecorations(line.slice(0, bounds.openIdx));
                    const insideParen = line.slice(bounds.openIdx + 1, bounds.closeIdx);
                    const afterParen = line.slice(bounds.closeIdx + 1);
                    if (beforeParen
                        && !NON_CHARACTER_HEADER_RX.test(beforeParen)
                        && /^\s*(?::|,|$|\(\(|<\/?[a-z][^>]*>|—|\||[-–]\s)/i.test(afterParen)) {
                        const updatedInside = replaceRaceInHeaderParen(insideParen, nextRace);
                        if (updatedInside !== insideParen) {
                            parts[idx] = `${line.slice(0, bounds.openIdx + 1)}${updatedInside}${line.slice(bounds.closeIdx)}`;
                            changed = true;
                        }
                    }
                }
                break;
            }
        }

        if (!changed) return memo;
        const rebuiltBody = parts.join('');
        return memo.replace(CHARACTER_BLOCK_RX, (_, openTag, _oldBody, closeTag) => `${openTag}${rebuiltBody}${closeTag}`);
    }

    const targetName = cleanText(characterName);
    if (!targetName) return memo;

    const partyMatch = memo.match(PARTY_BLOCK_RX);
    if (!partyMatch) return memo;

    const targetLower = targetName.toLowerCase();
    const targetKey = normalizeSkillKey(targetName);
    const matchesTarget = (rawCandidate) => {
        const cleaned = stripHeaderLineDecorations(rawCandidate);
        if (!cleaned || NON_CHARACTER_HEADER_RX.test(cleaned)) return false;
        if (cleaned.toLowerCase() === targetLower) return true;
        return Boolean(targetKey && normalizeSkillKey(cleaned) === targetKey);
    };

    const body = partyMatch[2];
    const parts = body.split(/(\r?\n)/);
    let inTargetEntry = false;
    let explicitMatched = false;
    let targetParenIdx = -1;
    let targetParenBounds = null;
    let changed = false;

    for (let idx = 0; idx < parts.length; idx += 2) {
        const line = parts[idx];
        if (!line || !line.trim()) {
            inTargetEntry = false;
            continue;
        }

        const nameLineMatch = line.match(/^(?:[-*+•]\s*)?Name\s*:\s*([^\n|]+)/i);
        if (nameLineMatch && nameLineMatch[1]) {
            inTargetEntry = matchesTarget(nameLineMatch[1]);
            if (inTargetEntry) {
                const res = replaceSpeciesInExplicitLine(line, nextRace);
                if (res.matched) {
                    explicitMatched = true;
                    if (res.line !== line) {
                        parts[idx] = res.line;
                        changed = true;
                    }
                    break;
                }
            }
            continue;
        }

        const bounds = findFirstSingleParenGroup(line);
        if (bounds) {
            const beforeParen = stripHeaderLineDecorations(line.slice(0, bounds.openIdx));
            const afterParen = line.slice(bounds.closeIdx + 1);
            if (beforeParen
                && !NON_CHARACTER_HEADER_RX.test(beforeParen)
                && /^\s*(?::|,|$|\(\(|<\/?[a-z][^>]*>|—|\||[-–]\s)/i.test(afterParen)) {
                inTargetEntry = matchesTarget(beforeParen);
                if (inTargetEntry) {
                    if (targetParenIdx === -1) {
                        targetParenIdx = idx;
                        targetParenBounds = bounds;
                    }
                    const res = replaceSpeciesInExplicitLine(line, nextRace);
                    if (res.matched) {
                        explicitMatched = true;
                        if (res.line !== line) {
                            parts[idx] = res.line;
                            changed = true;
                        }
                        break;
                    }
                }
                continue;
            }
        }

        const prefixedMatch = line.match(PREFIXED_INLINE_SPECIES_RX);
        if (prefixedMatch) {
            const headName = stripHeaderLineDecorations(line.split(/[:|—]/)[0]);
            if (headName && !NON_CHARACTER_HEADER_RX.test(headName)) {
                inTargetEntry = matchesTarget(headName);
                if (inTargetEntry) {
                    const res = replaceSpeciesInExplicitLine(line, nextRace);
                    if (res.matched) {
                        explicitMatched = true;
                        if (res.line !== line) {
                            parts[idx] = res.line;
                            changed = true;
                        }
                        break;
                    }
                }
                continue;
            }
        }

        const plainHpMatch = line.match(PLAIN_HP_HEADER_RX);
        if (plainHpMatch && plainHpMatch[1] && !NON_CHARACTER_HEADER_RX.test(stripHeaderLineDecorations(plainHpMatch[1]))) {
            inTargetEntry = matchesTarget(plainHpMatch[1]);
            continue;
        }

        if (inTargetEntry) {
            const res = replaceSpeciesInExplicitLine(line, nextRace);
            if (res.matched) {
                explicitMatched = true;
                if (res.line !== line) {
                    parts[idx] = res.line;
                    changed = true;
                }
                break;
            }
        }
    }

    if (!explicitMatched && targetParenIdx !== -1 && targetParenBounds) {
        const line = parts[targetParenIdx];
        const insideParen = line.slice(targetParenBounds.openIdx + 1, targetParenBounds.closeIdx);
        const updatedInside = replaceRaceInHeaderParen(insideParen, nextRace);
        if (updatedInside !== insideParen) {
            parts[targetParenIdx] = `${line.slice(0, targetParenBounds.openIdx + 1)}${updatedInside}${line.slice(targetParenBounds.closeIdx)}`;
            changed = true;
        }
    }

    if (!changed) return memo;

    const rebuiltBody = parts.join('');
    return memo.replace(PARTY_BLOCK_RX, (_, openTag, _oldBody, closeTag) => `${openTag}${rebuiltBody}${closeTag}`);
}

