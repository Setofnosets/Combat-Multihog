/**
 * class-system-memo.js — deterministic `[CLASS_SYSTEM]` State Memo block
 * renderer and `[ABILITIES]` skill synchronizer.
 *
 * Code owns `[CLASS_SYSTEM]` serialization completely so the State Tracker LLM
 * never has to do mastery or ambition arithmetic. All formatting uses native
 * renderer.js custom markers (`((BADGE))`, `((XPBAR))`, `((PROGRESS))`,
 * `((OBJ))`, `((INFO))`).
 */

import { getMasteryTier } from './class-system-constants.js';
import { computeActiveClassLoadout } from './class-system-engine.js';
import { normalizeSkillKey } from '../skill-registry/skill-registry.js';

const CLASS_SYSTEM_BLOCK_RX = /\[CLASS_SYSTEM\][\s\S]*?\[\/CLASS_SYSTEM\]/i;
const CLASS_SYSTEM_BLOCK_RX_GLOBAL = /\[CLASS_SYSTEM\][\s\S]*?\[\/CLASS_SYSTEM\]/gi;
const ABILITIES_BLOCK_RX = /\[ABILITIES\]([\s\S]*?)\[\/ABILITIES\]/i;

function cleanText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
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

/**
 * Deterministically serialize the current Dynamic Class System state into a
 * `[CLASS_SYSTEM]...[/CLASS_SYSTEM]` State Memo block.
 *
 * @param {object} state
 * @param {object|null} [registry]
 * @returns {string}
 */
export function buildClassSystemMemoBlock(state, registry = null) {
    if (!state || typeof state !== 'object' || !state.activeClassName) return '';

    const tier = getMasteryTier(state.mastery);
    const mastery = Math.max(0, Math.min(100, Math.round(Number(state.mastery) || 0)));
    const loadout = computeActiveClassLoadout(state, registry);
    const lines = ['[CLASS_SYSTEM]'];

    // Active class + tier badge
    lines.push(`Active Class: ((BADGE)) ${state.activeClassName} (${tier.label})`);

    // Mastery progress bar
    const masterySuffix = state.capstonePending
        ? ' (Capstone Ready)'
        : (mastery >= 100 ? ' (Mastered)' : '');
    lines.push(`Mastery: ((XPBAR)) ${mastery}/100${masterySuffix}`);

    // Forced class arc banner if active
    if (state.forcedArc?.className) {
        const traitNote = state.forcedArc.suppressPriorTraits
            ? 'Prior class traits suppressed'
            : 'Prior class traits active';
        const causePart = state.forcedArc.cause ? `${state.forcedArc.cause} · ` : '';
        lines.push(`Forced Arc: ((INFO)) ${causePart}${traitNote}`);
    }

    // Ambition progress + checklist
    if (state.ambition?.targetName) {
        const steps = Array.isArray(state.ambition.steps) ? state.ambition.steps : [];
        const doneCount = steps.filter(step => step.done).length;
        const totalCount = steps.length;
        const statusLabel = formatAmbitionStatusLabel(state.ambition.status);
        lines.push(`Ambition: ${state.ambition.targetName} — Progress: ((PROGRESS)) ${doneCount}/${totalCount} (${statusLabel})`);
        for (const step of steps) {
            const mark = step.done ? '✓' : '○';
            lines.push(`((OBJ)) ${mark} ${step.label}`);
        }
        if (state.ambition.status === 'blocked') {
            lines.push(`Ambition Note: ((INFO)) Blocked — ${state.ambition.blockedReason || 'Needs an alternate path'}`);
        }
    }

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

