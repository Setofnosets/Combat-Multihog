/**
 * skill-registry.js — per-campaign catalogue of skills, spells, abilities,
 * items, classes, and reusable transformation/summon forms.
 *
 * The registry is deliberately pure: callers own settings/chat persistence and
 * lorebook mirroring. It compiles special resolutions into reusable engine
 * recipes so the same named ability behaves consistently across uses and
 * encounters.
 */

import { normalizeArea } from '../tactical-combat/tactical-combat-constants.js';
import {
    extractSpellNamesFromMemo,
    inferSpellDefinition,
    normalizeSkillCompendium,
} from '../tactical-combat/tactical-combat-spell-compendium.js';
import {
    classifySkillIntent,
    normalizeClassifierConfig,
    normalizeSkillIntent,
} from '../tactical-combat/tactical-combat-classifiers.js';
import {
    normalizeEffectCheck,
    sanitizeEffectTemplate,
    summarizeEffectTemplate,
} from '../tactical-combat/tactical-combat-effect-template.js';
import {
    describePassiveTrigger,
    normalizePassiveTrigger,
} from '../tactical-combat/tactical-combat-passives.js';
import {
    normalizeCombatCondition,
    normalizeCombatScale,
} from '../tactical-combat/tactical-combat-variables.js';

export const SKILL_REGISTRY_VERSION = 2;
export const MAX_REGISTRY_SKILLS = 400;
export const MAX_REGISTRY_FORMS = 120;
export const MAX_REGISTRY_CLASSES = 80;
export const MAX_REGISTRY_RACES = 80;

const SKILL_TYPES = new Set(['spell', 'ability', 'item', 'trait', 'technique', 'class-feature']);
const SKILL_KINDS = new Set(['attack', 'heal', 'buff', 'special']);
const STATUS_RANK = { inferred: 0, confirmed: 1, resolved: 2, conflict: 3 };
const SOURCE_RANK = { inferred: 0, memo: 1, global: 2, architect: 3, lorebook: 3, compiler: 4, resolver: 4, fallback: 2, manual: 5 };
const CLASS_KINDS = new Set(['base', 'promotion', 'hybrid', 'discoverable', 'forced']);
const RACE_KINDS = new Set(['base', 'evolution', 'forced', 'hybrid']);
const CLASS_COMBAT_TIERS = new Set(['low', 'medium', 'high']);
const CLASS_HIT_DICE = new Set(['d6', 'd8', 'd10', 'd12']);
const CLASS_SAVES = new Set(['fort', 'ref', 'will']);
const CLASS_UNLOCK_TIERS = ['novice', 'apprentice', 'adept', 'expert', 'mastered'];

function cloneJson(value) {
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
}

function clampInt(value, min, max, fallback = null) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function stringValue(value, max = 400) {
    return String(value == null ? '' : value).slice(0, max);
}

export function normalizeSkillKey(value) {
    return String(value || '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .replace(/[’']/g, "'");
}

export function slugifySkill(value, fallback = 'skill') {
    return String(value || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || fallback;
}

function normalizeAliases(raw, name = '') {
    const list = Array.isArray(raw) ? raw : [];
    const seen = new Set();
    const aliases = [];
    for (const alias of list) {
        const value = stringValue(alias, 80).trim();
        const key = normalizeSkillKey(value);
        if (!key || key === normalizeSkillKey(name) || seen.has(key)) continue;
        seen.add(key);
        aliases.push(value);
        if (aliases.length >= 16) break;
    }
    return aliases;
}

function normalizeTags(raw) {
    return (Array.isArray(raw) ? raw : [])
        .map(tag => stringValue(tag, 40).trim())
        .filter(Boolean)
        .slice(0, 24);
}

function normalizeOwners(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const seen = new Set();
    const owners = [];
    for (const owner of list) {
        const obj = typeof owner === 'string'
            ? { type: 'character', name: owner }
            : (owner && typeof owner === 'object' ? owner : null);
        if (!obj) continue;
        const name = stringValue(obj.name, 80).trim();
        if (!name) continue;
        const type = ['character', 'class', 'race', 'form', 'system', 'enemy'].includes(String(obj.type || '').toLowerCase())
            ? String(obj.type).toLowerCase()
            : 'character';
        const key = `${type}:${normalizeSkillKey(name)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        owners.push({ type, name });
        if (owners.length >= 32) break;
    }
    return owners;
}

function mergeOwners(...lists) {
    return normalizeOwners(lists.flat());
}

function normalizeMechanics(raw = {}) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const intent = normalizeSkillIntent(source.intent);
    const passive = source.passive === true || intent === 'passive';
    const utility = source.utility === true || intent === 'utility';
    const noncombat = source.noncombat === true || intent === 'noncombat';
    const kindRaw = stringValue(source.kind, 20).toLowerCase();
    const effectTemplate = sanitizeEffectTemplate(source.effectTemplate ?? source.effects ?? source.template, { max: 16 });
    let kind;
    if (SKILL_KINDS.has(kindRaw)) kind = kindRaw;
    else if (passive || utility || noncombat || effectTemplate.length) kind = 'special';
    else if (source.damage || source.willpowerDamage || source.willDamage) kind = 'attack';
    else if (source.heal) kind = 'heal';
    else if (source.acBonus || source.attackBonus) kind = 'buff';
    else kind = 'special';
    if (passive || noncombat || utility) kind = 'special';
    const resourceRaw = stringValue(source.resource, 12).toLowerCase();
    const targetRaw = stringValue(source.target, 12).toLowerCase();
    const saveRaw = stringValue(source.save, 12).toLowerCase();
    const unlimited = passive || source.unlimited === true;
    return {
        kind,
        resource: ['hp', 'willpower', 'both'].includes(resourceRaw) ? resourceRaw : 'hp',
        target: ['enemy', 'ally', 'self', 'any'].includes(targetRaw)
            ? targetRaw
            : (kind === 'attack' ? 'enemy' : kind === 'special' ? 'any' : 'ally'),
        range: source.range == null ? null : clampInt(source.range, 0, 24, 0),
        area: normalizeArea(source.area ?? source.aoe),
        damage: passive || noncombat || utility ? '' : stringValue(source.damage, 40),
        willpowerDamage: passive || noncombat || utility ? '' : stringValue(source.willpowerDamage ?? source.willDamage, 40),
        willpowerOutcome: stringValue(source.willpowerOutcome ?? source.willOutcome ?? 'defeat', 20).toLowerCase(),
        heal: passive || noncombat || utility ? '' : stringValue(source.heal, 40),
        acBonus: clampInt(source.acBonus, -10, 20, 0),
        attackBonus: clampInt(source.attackBonus, -10, 20, 0),
        damageBonus: clampInt(source.damageBonus, -100, 100, 0),
        damageReduction: clampInt(source.damageReduction, 0, 100, 0),
        scale: normalizeCombatScale(source.scale),
        condition: normalizeCombatCondition(source.condition),
        rounds: clampInt(source.rounds, 1, 10, 2),
        bonusAction: source.bonusAction === true,
        save: ['str', 'dex', 'con', 'int', 'wis', 'will', 'cha'].includes(saveRaw) ? saveRaw : '',
        utility,
        noncombat,
        maxUses: unlimited ? 0 : (source.maxUses == null ? null : clampInt(source.maxUses, 0, 99, 0)),
        unlimited,
        passive,
        trigger: passive ? normalizePassiveTrigger(source.trigger) : null,
        effectTemplate,
    };
}

function normalizeStatus(raw, mechanics) {
    const value = stringValue(raw, 20).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(STATUS_RANK, value)) return value;
    return mechanics.effectTemplate.length ? 'resolved' : 'confirmed';
}

function normalizeCheck(raw, mechanics, type) {
    if (raw && typeof raw === 'object') {
        const check = normalizeEffectCheck(raw);
        if (!check.save && mechanics.save) check.save = mechanics.save;
        if (mechanics.save && check.type === 'attack' && raw.type == null) check.type = 'save';
        return check;
    }
    return normalizeEffectCheck({
        type: mechanics.save ? 'save' : (type === 'spell' || mechanics.kind === 'special' ? 'none' : 'attack'),
        save: mechanics.save,
    });
}

function titleFromKey(key) {
    return String(key || '')
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, char => char.toUpperCase())
        .trim();
}

/**
 * @returns {{version:number, skills:Record<string,object>, forms:Record<string,object>, classes:Record<string,object>, races:Record<string,object>, updatedAt:number}}
 */
export function createEmptySkillRegistry() {
    return {
        version: SKILL_REGISTRY_VERSION,
        skills: {},
        forms: {},
        classes: {},
        races: {},
        updatedAt: 0,
    };
}

/**
 * @param {any} raw
 * @param {string} [fallbackKey]
 * @returns {object|null}
 */
export function normalizeSkillRegistryEntry(raw, fallbackKey = '') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const name = stringValue(raw.name || raw.label || titleFromKey(fallbackKey), 80).trim();
    if (!name) return null;
    const typeRaw = stringValue(raw.type || raw.category || (raw.spell === true ? 'spell' : ''), 20).toLowerCase();
    const type = SKILL_TYPES.has(typeRaw)
        ? typeRaw
        : (raw.spell === true ? 'spell' : 'ability');
    const brief = stringValue(raw.brief || raw.description || '', 400).trim();
    const explicitIntent = normalizeSkillIntent(raw.intent);
    const passiveHint = raw.passive === true
        || raw.mechanics?.passive === true
        || explicitIntent === 'passive'
        || /^\s*passive\b/i.test(brief)
        || ((type === 'trait' || type === 'class-feature') && raw.active !== true);
    const utilityHint = raw.utility === true || raw.mechanics?.utility === true || explicitIntent === 'utility';
    const noncombatHint = raw.noncombat === true || raw.mechanics?.noncombat === true || explicitIntent === 'noncombat';
    const mechanics = normalizeMechanics({
        ...(raw.mechanics && typeof raw.mechanics === 'object' ? raw.mechanics : raw),
        intent: explicitIntent || raw.mechanics?.intent,
        passive: passiveHint,
        utility: utilityHint,
        noncombat: noncombatHint,
    });
    const aliases = normalizeAliases(raw.aliases, name);
    const status = normalizeStatus(raw.status, mechanics);
    const storedIntent = explicitIntent
        || (mechanics.noncombat ? 'noncombat'
            : mechanics.passive ? 'passive'
                : mechanics.utility ? 'utility'
                    : mechanics.kind);
    const entry = {
        id: slugifySkill(raw.id || name, 'skill'),
        name,
        aliases,
        type,
        brief,
        tags: normalizeTags(raw.tags),
        source: stringValue(raw.source || 'manual', 20).toLowerCase(),
        status,
        intent: storedIntent,
        intentSource: stringValue(raw.intentSource || (explicitIntent ? 'explicit' : ''), 20).toLowerCase(),
        noncombat: mechanics.noncombat === true,
        locked: raw.locked === true,
        owners: normalizeOwners(raw.owners),
        check: normalizeCheck(raw.check, mechanics, type),
        mechanics,
        effectSummary: (mechanics.passive || mechanics.utility || mechanics.noncombat || mechanics.effectTemplate.length)
            ? (summarizeEffectTemplate(mechanics.effectTemplate) || summarizeMechanics(mechanics))
            : (stringValue(raw.effectSummary, 300)
                || summarizeEffectTemplate(mechanics.effectTemplate)
                || summarizeMechanics(mechanics)),
        resolutionCount: clampInt(raw.resolutionCount, 0, 999999, 0),
        resolvedAt: clampInt(raw.resolvedAt, 0, Number.MAX_SAFE_INTEGER, 0),
        firstSeenAt: clampInt(raw.firstSeenAt, 0, Number.MAX_SAFE_INTEGER, 0),
        lastSeenAt: clampInt(raw.lastSeenAt, 0, Number.MAX_SAFE_INTEGER, 0),
        conflicts: Array.isArray(raw.conflicts) ? raw.conflicts.slice(-10) : [],
    };
    return entry;
}

function summarizeMechanics(mechanics) {
    if (!mechanics) return '';
    const bits = [];
    if (mechanics.passive) bits.push(`Passive ${describePassiveTrigger(mechanics.trigger)}`);
    if (mechanics.noncombat) {
        bits.push('non-combat');
    } else if (mechanics.utility) {
        bits.push('utility');
    } else if (mechanics.kind === 'attack') {
        bits.push(mechanics.damage ? `${mechanics.damage} damage` : 'attack');
    } else if (mechanics.kind === 'heal') {
        bits.push(mechanics.heal ? `heal ${mechanics.heal}` : 'healing');
    } else if (mechanics.kind === 'buff') {
        const bonuses = [];
        if (mechanics.acBonus) bonuses.push(`+${mechanics.acBonus} AC`);
        if (mechanics.attackBonus) bonuses.push(`+${mechanics.attackBonus} attack`);
        bits.push(bonuses.length ? `buff ${bonuses.join(', ')}` : 'buff');
    } else if (!mechanics.passive) {
        bits.push('special');
    }
    if (mechanics.resource && mechanics.resource !== 'hp') bits.push(mechanics.resource);
    if (mechanics.range != null) bits.push(`range ${mechanics.range}`);
    if (mechanics.area) bits.push(`${mechanics.area.origin === 'self' ? 'aura' : 'burst'} ${mechanics.area.radius}`);
    if (mechanics.save) bits.push(`${mechanics.save.toUpperCase()} save`);
    if (!mechanics.passive && mechanics.maxUses != null && !mechanics.unlimited) bits.push(`${mechanics.maxUses} use(s)`);
    return bits.join(' · ').slice(0, 300);
}

/**
 * @param {any} raw
 * @param {string} [fallbackKey]
 * @returns {object|null}
 */
export function normalizeSkillForm(raw, fallbackKey = '') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const name = stringValue(raw.name || titleFromKey(fallbackKey), 80).trim();
    if (!name) return null;
    const skills = Array.isArray(raw.skills)
        ? raw.skills.filter(entry => entry && typeof entry === 'object').slice(0, 16).map(entry => cloneJson(entry))
        : null;
    const replaceSkills = raw.replaceSkills == null ? Array.isArray(skills) : raw.replaceSkills === true;
    const durationSource = raw.duration && typeof raw.duration === 'object' ? raw.duration : raw;
    const compiled = raw.compiled === true || (raw.compiled !== false && stringValue(raw.source, 20).toLowerCase() === 'compiler');
    const form = {
        id: slugifySkill(raw.id || fallbackKey || name, 'form'),
        name,
        aliases: normalizeAliases(raw.aliases, name),
        brief: stringValue(raw.brief || raw.description, 400).trim(),
        condition: stringValue(raw.condition, 240).trim(),
        lewdCompatible: raw.lewdCompatible === true,
        compiled,
        tags: normalizeTags(raw.tags),
        statNotes: stringValue(raw.statNotes, 200).trim(),
        classLabel: stringValue(raw.classLabel, 80),
        maxHp: clampInt(raw.maxHp, 1, 999, null),
        hp: clampInt(raw.hp, 0, 999, null),
        maxWillpower: clampInt(raw.maxWillpower, 0, 99, null),
        willpower: clampInt(raw.willpower, 0, 99, null),
        ac: clampInt(raw.ac, 1, 40, null),
        attackBonus: clampInt(raw.attackBonus, -10, 30, null),
        spellAttackBonus: clampInt(raw.spellAttackBonus, -10, 30, null),
        spellSaveDC: clampInt(raw.spellSaveDC, 1, 40, null),
        attackRange: clampInt(raw.attackRange, 1, 24, null),
        damage: stringValue(raw.damage, 40),
        damageType: stringValue(raw.damageType, 20),
        speed: clampInt(raw.speed, 1, 30, null),
        level: clampInt(raw.level, 1, 30, null),
        notes: stringValue(raw.notes, 500),
        glyph: stringValue(raw.glyph, 3),
        color: stringValue(raw.color, 30),
        attackResource: stringValue(raw.attackResource, 12).toLowerCase(),
        willpowerDamage: stringValue(raw.willpowerDamage, 40),
        attackWillpowerOutcome: stringValue(raw.attackWillpowerOutcome, 20).toLowerCase(),
        replaceSkills,
        skills: skills || [],
        items: Array.isArray(raw.items) ? raw.items.slice(0, 8).map(item => cloneJson(item)) : [],
        inventory: Array.isArray(raw.inventory) ? raw.inventory.slice(0, 24).map(item => cloneJson(item)) : [],
        duration: {
            rounds: clampInt(durationSource.rounds, 0, 99, 0),
            permanent: durationSource.permanent === true,
        },
        source: stringValue(raw.source || 'resolver', 20).toLowerCase(),
        status: stringValue(raw.status || (replaceSkills || skills ? 'resolved' : 'confirmed'), 20).toLowerCase(),
        incomplete: raw.incomplete === true,
        owners: normalizeOwners(raw.owners),
        updatedAt: clampInt(raw.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
    return form;
}

function normalizeClassSave(raw) {
    const token = stringValue(raw, 20).trim().toLowerCase();
    if (token === 'fort' || token === 'fortitude' || token === 'con') return 'fort';
    if (token === 'ref' || token === 'reflex' || token === 'dex') return 'ref';
    if (token === 'will' || token === 'willpower' || token === 'wis') return 'will';
    return CLASS_SAVES.has(token) ? token : '';
}

function normalizeClassHitDie(raw) {
    const token = stringValue(raw, 12).trim().toLowerCase().replace(/^1/, '');
    if (token === '6' || token === 'd6') return 'd6';
    if (token === '8' || token === 'd8') return 'd8';
    if (token === '10' || token === 'd10') return 'd10';
    if (token === '12' || token === 'd12') return 'd12';
    return CLASS_HIT_DICE.has(token) ? token : 'd8';
}

function normalizeClassCombatTier(raw) {
    const token = stringValue(raw, 16).trim().toLowerCase();
    if (token === 'med') return 'medium';
    return CLASS_COMBAT_TIERS.has(token) ? token : 'medium';
}

function normalizeClassParents(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const seen = new Set();
    const parents = [];
    for (const item of list) {
        const value = stringValue(item, 80).trim();
        const key = normalizeSkillKey(value);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        parents.push(value);
        if (parents.length >= 6) break;
    }
    return parents;
}

function normalizeClassProgression(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rawSaves = Array.isArray(raw.favoredSaves) ? raw.favoredSaves : [];
    const favoredSaves = [];
    for (const item of rawSaves) {
        const save = normalizeClassSave(item);
        if (save && !favoredSaves.includes(save)) favoredSaves.push(save);
        if (favoredSaves.length >= 3) break;
    }
    const rawStats = Array.isArray(raw.primaryStats) ? raw.primaryStats : [];
    const primaryStats = [];
    const seenStats = new Set();
    for (const item of rawStats) {
        const stat = stringValue(item, 16).trim().toUpperCase();
        if (!stat || seenStats.has(stat)) continue;
        seenStats.add(stat);
        primaryStats.push(stat);
        if (primaryStats.length >= 4) break;
    }
    const rowRaw = stringValue(raw.preferredRow, 12).trim().toLowerCase();
    return {
        combatTier: normalizeClassCombatTier(raw.combatTier),
        hitDie: normalizeClassHitDie(raw.hitDie),
        favoredSaves,
        preferredRow: rowRaw === 'back' ? 'back' : 'front',
        primaryStats,
    };
}

function normalizeClassBonus(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const typeRaw = stringValue(raw.type, 20).trim().toLowerCase();
    const type = (typeRaw === 'save' || typeRaw === 'saving_throw' || typeRaw === 'saving throw')
        ? 'save'
        : (typeRaw === 'skill' ? 'skill' : '');
    if (!type) return null;
    const target = type === 'save'
        ? normalizeClassSave(raw.target)
        : stringValue(raw.target, 60).trim();
    if (!target) return null;
    return {
        type,
        target,
        value: clampInt(raw.value, 1, 2, 1),
    };
}

function normalizeClassUnlockSkill(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const mech = raw.mechanics && typeof raw.mechanics === 'object' ? raw.mechanics : raw;
    const explicitPassive = raw.passive === true || mech.passive === true || String(raw.intent || mech.intent || '').toLowerCase() === 'passive';
    const hasActiveEffect = !!(
        mech.damage
        || mech.heal
        || mech.willpowerDamage
        || mech.willDamage
        || ['attack', 'heal', 'buff'].includes(String(mech.kind || '').toLowerCase())
        || (mech.maxUses != null && Number(mech.maxUses) > 0)
    );
    const prepared = {
        ...raw,
        active: raw.active === true || (!explicitPassive && hasActiveEffect),
    };
    return normalizeSkillRegistryEntry(prepared);
}

function normalizeClassUnlocks(raw) {
    const unlocks = {
        novice: null,
        apprentice: null,
        adept: null,
        expert: null,
        mastered: null,
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return unlocks;
    for (const tier of CLASS_UNLOCK_TIERS) {
        const tierRaw = raw[tier];
        if (!tierRaw || typeof tierRaw !== 'object' || Array.isArray(tierRaw)) continue;
        const skill = normalizeClassUnlockSkill(tierRaw.skill);
        const bonus = normalizeClassBonus(tierRaw.bonus);
        const capstoneTrial = stringValue(tierRaw.capstoneTrial, 300).trim();
        if (!skill && !bonus && !capstoneTrial) continue;
        const entry = {};
        if (skill) entry.skill = skill;
        if (bonus) entry.bonus = bonus;
        if (capstoneTrial) entry.capstoneTrial = capstoneTrial;
        unlocks[tier] = entry;
    }
    return unlocks;
}

function normalizePromotionSeeds(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const seeds = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const name = stringValue(item.name, 80).trim();
        const key = normalizeSkillKey(name);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        seeds.push({
            name,
            condition: stringValue(item.condition, 240).trim(),
            brief: stringValue(item.brief || item.description, 240).trim(),
        });
        if (seeds.length >= 4) break;
    }
    return seeds;
}

/**
 * @param {any} raw
 * @param {string} [fallbackKey]
 * @returns {object|null}
 */
export function normalizeSkillClass(raw, fallbackKey = '') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const name = stringValue(raw.name || titleFromKey(fallbackKey), 80).trim();
    if (!name) return null;
    const kindRaw = stringValue(raw.kind, 20).trim().toLowerCase();
    const kind = CLASS_KINDS.has(kindRaw) ? kindRaw : 'base';
    const progression = normalizeClassProgression(raw.progression);
    const unlocks = normalizeClassUnlocks(raw.unlocks);
    const promotionSeeds = normalizePromotionSeeds(raw.promotionSeeds);
    const compiled = raw.compiled === true || (raw.compiled !== false && stringValue(raw.source, 20).toLowerCase() === 'compiler');
    const explicitSkillIds = Array.isArray(raw.skillIds)
        ? raw.skillIds.map(id => stringValue(id, 80).trim()).filter(Boolean)
        : [];
    const unlockSkillNames = CLASS_UNLOCK_TIERS
        .map(tier => unlocks[tier]?.skill?.name || '')
        .filter(Boolean);
    const skillIds = [...new Set([...explicitSkillIds, ...unlockSkillNames])].slice(0, 80);
    return {
        id: slugifySkill(raw.id || fallbackKey || name, 'class'),
        name,
        brief: stringValue(raw.brief || raw.description, 400).trim(),
        kind,
        parents: normalizeClassParents(raw.parents),
        lewdCompatible: raw.lewdCompatible === true,
        progression,
        unlocks,
        promotionSeeds,
        compiled,
        tags: normalizeTags(raw.tags),
        skillIds,
        source: stringValue(raw.source || 'memo', 20).toLowerCase(),
        owners: normalizeOwners(raw.owners),
        updatedAt: clampInt(raw.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

/**
 * @param {any} raw
 * @param {string} [fallbackKey]
 * @returns {object|null}
 */
export function normalizeSkillRace(raw, fallbackKey = '') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const name = stringValue(raw.name || titleFromKey(fallbackKey), 80).trim();
    if (!name) return null;
    const kindRaw = stringValue(raw.kind, 20).trim().toLowerCase();
    const innateSkills = (Array.isArray(raw.innateSkills) ? raw.innateSkills : [])
        .map(normalizeClassUnlockSkill)
        .filter(Boolean)
        .slice(0, 6);
    const innateSkillNames = innateSkills.map(skill => skill?.name || '').filter(Boolean);
    const awakenedSkill = raw.awakened && typeof raw.awakened === 'object'
        ? normalizeClassUnlockSkill(raw.awakened.skill)
        : null;
    const awakened = awakenedSkill
        ? {
            minLevel: clampInt(raw.awakened.minLevel, 1, 20, 5),
            skill: awakenedSkill,
            awakeningTrigger: stringValue(raw.awakened.awakeningTrigger || raw.awakened.trigger, 240).trim(),
        }
        : null;
    const awakenedSkillName = awakened?.skill?.name || '';
    const explicitSkillIds = Array.isArray(raw.skillIds)
        ? raw.skillIds.map(id => stringValue(id, 80).trim()).filter(Boolean)
        : [];
    return {
        id: slugifySkill(raw.id || fallbackKey || name, 'race'),
        name,
        brief: stringValue(raw.brief || raw.description, 400).trim(),
        kind: RACE_KINDS.has(kindRaw) ? kindRaw : 'base',
        parents: normalizeClassParents(raw.parents),
        lewdCompatible: raw.lewdCompatible === true,
        traits: {
            summary: stringValue(raw.traits?.summary || raw.traitSummary, 240).trim(),
            affinities: normalizeTags(raw.traits?.affinities || raw.affinities),
            weaknesses: normalizeTags(raw.traits?.weaknesses || raw.weaknesses),
        },
        innateSkills,
        bonus: normalizeClassBonus(raw.bonus),
        awakened,
        evolutionSeeds: normalizePromotionSeeds(raw.evolutionSeeds),
        compiled: raw.compiled === true || (raw.compiled !== false && stringValue(raw.source, 20).toLowerCase() === 'compiler'),
        tags: normalizeTags(raw.tags),
        skillIds: [...new Set([...explicitSkillIds, ...innateSkillNames, ...(awakenedSkillName ? [awakenedSkillName] : [])])].slice(0, 80),
        source: stringValue(raw.source || 'memo', 20).toLowerCase(),
        owners: normalizeOwners(raw.owners),
        updatedAt: clampInt(raw.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0),
    };
}

function isNormalizedRegistry(value) {
    return !!value
        && typeof value === 'object'
        && value.version === SKILL_REGISTRY_VERSION
        && value.skills && typeof value.skills === 'object' && !Array.isArray(value.skills)
        && value.forms && typeof value.forms === 'object' && !Array.isArray(value.forms)
        && value.classes && typeof value.classes === 'object' && !Array.isArray(value.classes)
        && value.races && typeof value.races === 'object' && !Array.isArray(value.races);
}

/**
 * @param {any} raw
 * @returns {{ ok:boolean, registry:object, error:string }}
 */
export function normalizeSkillRegistry(raw) {
    const empty = createEmptySkillRegistry();
    if (raw == null || String(raw).trim() === '') return { ok: true, registry: empty, error: '' };
    let value = raw;
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch (error) {
            return { ok: false, registry: empty, error: `Invalid JSON: ${error.message}` };
        }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, registry: empty, error: 'Skill registry must be a JSON object.' };
    }
    const registry = createEmptySkillRegistry();
    registry.updatedAt = clampInt(value.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0);
    const rawSkills = value.skills && typeof value.skills === 'object' && !Array.isArray(value.skills)
        ? value.skills
        : {};
    for (const [key, entry] of Object.entries(rawSkills)) {
        const normalized = normalizeSkillRegistryEntry(entry, key);
        if (normalized) registry.skills[normalizeSkillKey(normalized.name)] = normalized;
    }
    const rawForms = value.forms && typeof value.forms === 'object' && !Array.isArray(value.forms)
        ? value.forms
        : {};
    for (const [key, form] of Object.entries(rawForms)) {
        const normalized = normalizeSkillForm(form, key);
        if (normalized) registry.forms[slugifySkill(normalized.id || key, 'form')] = normalized;
    }
    const rawClasses = value.classes && typeof value.classes === 'object' && !Array.isArray(value.classes)
        ? value.classes
        : {};
    for (const [key, cls] of Object.entries(rawClasses)) {
        const normalized = normalizeSkillClass(cls, key);
        if (normalized) registry.classes[slugifySkill(normalized.id || key, 'class')] = normalized;
    }
    const rawRaces = value.races && typeof value.races === 'object' && !Array.isArray(value.races)
        ? value.races
        : {};
    for (const [key, race] of Object.entries(rawRaces)) {
        const normalized = normalizeSkillRace(race, key);
        if (normalized) registry.races[slugifySkill(normalized.id || key, 'race')] = normalized;
    }
    return { ok: true, registry, error: '' };
}

/** @param {Record<string, any>} settings */
export function ensureSkillRegistry(settings) {
    if (!settings || typeof settings !== 'object') return createEmptySkillRegistry();
    if (isNormalizedRegistry(settings.skillRegistry)) return settings.skillRegistry;
    settings.skillRegistry = normalizeSkillRegistry(settings.skillRegistry).registry;
    return settings.skillRegistry;
}

/** @param {Record<string, any>} settings */
export function getSkillRegistry(settings) {
    return ensureSkillRegistry(settings);
}

function registryFrom(input) {
    if (!input || typeof input !== 'object') return createEmptySkillRegistry();
    if (isNormalizedRegistry(input)) return input;
    if (input.skillRegistry && typeof input.skillRegistry === 'object') return ensureSkillRegistry(input);
    if (input.skills && typeof input.skills === 'object' && !Array.isArray(input.skills)) {
        return normalizeSkillRegistry(input).registry;
    }
    return ensureSkillRegistry(input);
}

/**
 * Merge a saved/backup registry into a live one without allowing an older
 * snapshot to downgrade or erase a resolved recipe. The primary argument is
 * authoritative; the secondary fills gaps and adds missing entries.
 * @param {object} primary
 * @param {object} secondary
 * @returns {object} a new normalized registry
 */
export function mergeSkillRegistries(primary, secondary) {
    const out = normalizeSkillRegistry(registryFrom(primary)).registry;
    const incoming = registryFrom(secondary);
    for (const entry of Object.values(incoming.skills || {})) {
        if (!entry?.name) continue;
        const existing = findSkillRegistryEntry(out, entry.name);
        if (!existing) {
            const normalized = normalizeSkillRegistryEntry(entry, entry.id || entry.name);
            if (normalized) out.skills[normalizeSkillKey(normalized.name)] = normalized;
            continue;
        }
        // Upsert merges aliases/owners/gaps and only promotes status or source
        // when the incoming copy is stronger.
        upsertSkillRegistryEntry(out, entry, { force: false });
    }
    for (const [key, rawForm] of Object.entries(incoming.forms || {})) {
        const form = normalizeSkillForm(rawForm, key);
        if (!form) continue;
        const formKey = slugifySkill(form.id || key, 'form');
        const existing = out.forms[formKey];
        if (!existing) {
            out.forms[formKey] = form;
        } else {
            mergeFormData(existing, form, { force: false });
        }
    }
    for (const [key, rawClass] of Object.entries(incoming.classes || {})) {
        const cls = normalizeSkillClass(rawClass, key);
        if (!cls) continue;
        const classKey = slugifySkill(cls.id || key, 'class');
        const existing = out.classes[classKey];
        if (!existing) {
            out.classes[classKey] = cls;
            continue;
        }
        mergeClassCardData(existing, cls, { force: false });
    }
    for (const [key, rawRace] of Object.entries(incoming.races || {})) {
        const race = normalizeSkillRace(rawRace, key);
        if (!race) continue;
        const raceKey = slugifySkill(race.id || key, 'race');
        const existing = out.races[raceKey];
        if (!existing) {
            out.races[raceKey] = race;
            continue;
        }
        mergeRaceCardData(existing, race, { force: false });
    }
    out.updatedAt = Math.max(Number(out.updatedAt) || 0, Number(incoming.updatedAt) || 0, Date.now());
    return out;
}

function mergeClassCardData(existing, incoming, options = {}) {
    const force = options.force === true;
    const upgradeFromUncompiled = !existing.compiled && incoming.compiled === true;
    const downgradeBlocked = existing.compiled === true && !incoming.compiled && !force;

    existing.aliases = existing.aliases || [];
    existing.skillIds = [...new Set([...(existing.skillIds || []), ...(incoming.skillIds || [])])].slice(0, 80);
    existing.owners = mergeOwners(existing.owners, incoming.owners);
    existing.tags = [...new Set([...(existing.tags || []), ...(incoming.tags || [])])].slice(0, 24);
    existing.parents = normalizeClassParents([...(existing.parents || []), ...(incoming.parents || [])]);

    if (force) {
        if (incoming.name) existing.name = incoming.name;
        if (incoming.brief) existing.brief = incoming.brief;
        existing.kind = incoming.kind || existing.kind || 'base';
        existing.parents = normalizeClassParents(incoming.parents);
        existing.lewdCompatible = incoming.lewdCompatible === true;
        existing.progression = incoming.progression ? cloneJson(incoming.progression) : null;
        existing.unlocks = cloneJson(incoming.unlocks || normalizeClassUnlocks(null));
        existing.promotionSeeds = cloneJson(incoming.promotionSeeds || []);
        existing.compiled = incoming.compiled === true;
        existing.source = incoming.source || existing.source;
    } else if (upgradeFromUncompiled) {
        if (incoming.brief) existing.brief = incoming.brief;
        existing.kind = incoming.kind || existing.kind || 'base';
        existing.lewdCompatible = existing.lewdCompatible === true || incoming.lewdCompatible === true;
        if (incoming.progression) existing.progression = cloneJson(incoming.progression);
        existing.unlocks = cloneJson(incoming.unlocks || normalizeClassUnlocks(null));
        if (incoming.promotionSeeds?.length) existing.promotionSeeds = cloneJson(incoming.promotionSeeds);
        existing.compiled = true;
        if ((SOURCE_RANK[incoming.source] || 0) >= (SOURCE_RANK[existing.source] || 0)) {
            existing.source = incoming.source;
        }
    } else if (!downgradeBlocked) {
        if (!existing.brief && incoming.brief) existing.brief = incoming.brief;
        if (existing.kind === 'base' && incoming.kind && incoming.kind !== 'base') existing.kind = incoming.kind;
        if (!existing.lewdCompatible && incoming.lewdCompatible === true) existing.lewdCompatible = true;
        if (!existing.progression && incoming.progression) existing.progression = cloneJson(incoming.progression);
        existing.unlocks = existing.unlocks || normalizeClassUnlocks(null);
        for (const tier of CLASS_UNLOCK_TIERS) {
            if (!existing.unlocks[tier] && incoming.unlocks?.[tier]) {
                existing.unlocks[tier] = cloneJson(incoming.unlocks[tier]);
            }
        }
        if (!(existing.promotionSeeds?.length) && incoming.promotionSeeds?.length) {
            existing.promotionSeeds = cloneJson(incoming.promotionSeeds);
        }
        if ((SOURCE_RANK[incoming.source] || 0) > (SOURCE_RANK[existing.source] || 0)) {
            existing.source = incoming.source;
        }
    } else {
        // Never downgrade a compiled Class Card with an uncompiled skeleton.
        if (!existing.brief && incoming.brief) existing.brief = incoming.brief;
    }

    const unlockSkillNames = CLASS_UNLOCK_TIERS
        .map(tier => existing.unlocks?.[tier]?.skill?.name || '')
        .filter(Boolean);
    existing.skillIds = [...new Set([...(existing.skillIds || []), ...unlockSkillNames])].slice(0, 80);
    existing.updatedAt = Math.max(Number(existing.updatedAt) || 0, Number(incoming.updatedAt) || 0);
    return existing;
}

function mergeRaceCardData(existing, incoming, options = {}) {
    const force = options.force === true;
    const upgradeFromUncompiled = !existing.compiled && incoming.compiled === true;
    const downgradeBlocked = existing.compiled === true && !incoming.compiled && !force;

    existing.skillIds = [...new Set([...(existing.skillIds || []), ...(incoming.skillIds || [])])].slice(0, 80);
    existing.owners = mergeOwners(existing.owners, incoming.owners);
    existing.tags = [...new Set([...(existing.tags || []), ...(incoming.tags || [])])].slice(0, 24);
    existing.parents = normalizeClassParents([...(existing.parents || []), ...(incoming.parents || [])]);

    if (force) {
        if (incoming.name) existing.name = incoming.name;
        if (incoming.brief) existing.brief = incoming.brief;
        existing.kind = incoming.kind || existing.kind || 'base';
        existing.parents = normalizeClassParents(incoming.parents);
        existing.lewdCompatible = incoming.lewdCompatible === true;
        existing.traits = cloneJson(incoming.traits || { summary: '', affinities: [], weaknesses: [] });
        existing.innateSkills = cloneJson(incoming.innateSkills || []);
        existing.bonus = incoming.bonus ? cloneJson(incoming.bonus) : null;
        existing.awakened = incoming.awakened ? cloneJson(incoming.awakened) : null;
        existing.evolutionSeeds = cloneJson(incoming.evolutionSeeds || []);
        existing.compiled = incoming.compiled === true;
        existing.source = incoming.source || existing.source;
    } else if (upgradeFromUncompiled) {
        if (incoming.brief) existing.brief = incoming.brief;
        existing.kind = incoming.kind || existing.kind || 'base';
        existing.lewdCompatible = existing.lewdCompatible === true || incoming.lewdCompatible === true;
        existing.traits = {
            summary: incoming.traits?.summary || existing.traits?.summary || '',
            affinities: incoming.traits?.affinities?.length
                ? cloneJson(incoming.traits.affinities)
                : cloneJson(existing.traits?.affinities || []),
            weaknesses: incoming.traits?.weaknesses?.length
                ? cloneJson(incoming.traits.weaknesses)
                : cloneJson(existing.traits?.weaknesses || []),
        };
        if (incoming.innateSkills?.length) existing.innateSkills = cloneJson(incoming.innateSkills);
        if (incoming.bonus) existing.bonus = cloneJson(incoming.bonus);
        if (incoming.awakened) existing.awakened = cloneJson(incoming.awakened);
        if (incoming.evolutionSeeds?.length) existing.evolutionSeeds = cloneJson(incoming.evolutionSeeds);
        existing.compiled = true;
        if ((SOURCE_RANK[incoming.source] || 0) >= (SOURCE_RANK[existing.source] || 0)) {
            existing.source = incoming.source;
        }
    } else if (!downgradeBlocked) {
        if (!existing.brief && incoming.brief) existing.brief = incoming.brief;
        if (existing.kind === 'base' && incoming.kind && incoming.kind !== 'base') existing.kind = incoming.kind;
        if (!existing.lewdCompatible && incoming.lewdCompatible === true) existing.lewdCompatible = true;
        existing.traits = existing.traits || { summary: '', affinities: [], weaknesses: [] };
        if (!existing.traits.summary && incoming.traits?.summary) existing.traits.summary = incoming.traits.summary;
        if (!(existing.traits.affinities?.length) && incoming.traits?.affinities?.length) {
            existing.traits.affinities = cloneJson(incoming.traits.affinities);
        }
        if (!(existing.traits.weaknesses?.length) && incoming.traits?.weaknesses?.length) {
            existing.traits.weaknesses = cloneJson(incoming.traits.weaknesses);
        }
        if (!(existing.innateSkills?.length) && incoming.innateSkills?.length) {
            existing.innateSkills = cloneJson(incoming.innateSkills);
        }
        if (!existing.bonus && incoming.bonus) existing.bonus = cloneJson(incoming.bonus);
        if (!existing.awakened && incoming.awakened) existing.awakened = cloneJson(incoming.awakened);
        if (!(existing.evolutionSeeds?.length) && incoming.evolutionSeeds?.length) {
            existing.evolutionSeeds = cloneJson(incoming.evolutionSeeds);
        }
        if ((SOURCE_RANK[incoming.source] || 0) > (SOURCE_RANK[existing.source] || 0)) {
            existing.source = incoming.source;
        }
    } else {
        // Never downgrade a compiled Race Card with an uncompiled skeleton.
        if (!existing.brief && incoming.brief) existing.brief = incoming.brief;
    }

    const raceSkillNames = [
        ...(existing.innateSkills || []).map(skill => skill?.name || ''),
        existing.awakened?.skill?.name || '',
    ].filter(Boolean);
    existing.skillIds = [...new Set([...(existing.skillIds || []), ...raceSkillNames])].slice(0, 80);
    existing.updatedAt = Math.max(Number(existing.updatedAt) || 0, Number(incoming.updatedAt) || 0);
    return existing;
}

/**
 * Find a class entry (minimal skeleton or compiled Class Card) by name or id.
 * @param {Record<string, any>|object} settingsOrRegistry
 * @param {string} nameOrId
 * @returns {object|null}
 */
export function findSkillClass(settingsOrRegistry, nameOrId) {
    const registry = registryFrom(settingsOrRegistry);
    const slug = slugifySkill(nameOrId, '');
    if (!slug) return null;
    if (registry.classes[slug]) return registry.classes[slug];
    const nameKey = normalizeSkillKey(nameOrId);
    for (const cls of Object.values(registry.classes || {})) {
        if (!cls) continue;
        if (slugifySkill(cls.id, '') === slug || normalizeSkillKey(cls.name) === nameKey) {
            return cls;
        }
        if (Array.isArray(cls.aliases) && cls.aliases.some(alias => normalizeSkillKey(alias) === nameKey)) {
            return cls;
        }
    }
    return null;
}

/**
 * Insert or merge a class entry (minimal or compiled Class Card) without
 * downgrading an existing compiled card unless `options.force` is true.
 * @param {Record<string, any>|object} settingsOrRegistry
 * @param {any} rawClass
 * @param {{ force?: boolean }} [options]
 * @returns {{ entry: object|null, created: boolean, changed: boolean }}
 */
export function upsertSkillClass(settingsOrRegistry, rawClass, options = {}) {
    if (!settingsOrRegistry || typeof settingsOrRegistry !== 'object') {
        return { entry: null, created: false, changed: false };
    }
    const registry = isNormalizedRegistry(settingsOrRegistry)
        ? settingsOrRegistry
        : ensureSkillRegistry(settingsOrRegistry);
    const cls = normalizeSkillClass(rawClass);
    if (!cls) return { entry: null, created: false, changed: false };
    const now = Date.now();
    cls.updatedAt = cls.updatedAt || now;
    const key = slugifySkill(cls.id || cls.name, 'class');
    const existing = registry.classes[key] || findSkillClass(registry, cls.name);
    if (!existing) {
        if (Object.keys(registry.classes).length >= MAX_REGISTRY_CLASSES) {
            const oldest = Object.entries(registry.classes)
                .filter(([, item]) => !item?.compiled)
                .sort((a, b) => Number(a[1]?.updatedAt || 0) - Number(b[1]?.updatedAt || 0))[0];
            if (oldest) delete registry.classes[oldest[0]];
            else return { entry: null, created: false, changed: false };
        }
        registry.classes[key] = cls;
        registry.updatedAt = now;
        return { entry: cls, created: true, changed: true };
    }
    const before = JSON.stringify(existing);
    mergeClassCardData(existing, cls, { force: options.force === true });
    existing.updatedAt = now;
    registry.updatedAt = now;
    return { entry: existing, created: false, changed: before !== JSON.stringify(existing) };
}

/**
 * Find a race entry (minimal skeleton or compiled Race Card) by name or id.
 * @param {Record<string, any>|object} settingsOrRegistry
 * @param {string} nameOrId
 * @returns {object|null}
 */
export function findSkillRace(settingsOrRegistry, nameOrId) {
    const registry = registryFrom(settingsOrRegistry);
    const slug = slugifySkill(nameOrId, '');
    if (!slug) return null;
    if (registry.races[slug]) return registry.races[slug];
    const nameKey = normalizeSkillKey(nameOrId);
    for (const race of Object.values(registry.races || {})) {
        if (!race) continue;
        if (slugifySkill(race.id, '') === slug || normalizeSkillKey(race.name) === nameKey) {
            return race;
        }
        if (Array.isArray(race.aliases) && race.aliases.some(alias => normalizeSkillKey(alias) === nameKey)) {
            return race;
        }
    }
    return null;
}

/**
 * Insert or merge a race entry (minimal or compiled Race Card) without
 * downgrading an existing compiled card unless `options.force` is true.
 * @param {Record<string, any>|object} settingsOrRegistry
 * @param {any} rawRace
 * @param {{ force?: boolean }} [options]
 * @returns {{ entry: object|null, created: boolean, changed: boolean }}
 */
export function upsertSkillRace(settingsOrRegistry, rawRace, options = {}) {
    if (!settingsOrRegistry || typeof settingsOrRegistry !== 'object') {
        return { entry: null, created: false, changed: false };
    }
    const registry = isNormalizedRegistry(settingsOrRegistry)
        ? settingsOrRegistry
        : ensureSkillRegistry(settingsOrRegistry);
    const race = normalizeSkillRace(rawRace);
    if (!race) return { entry: null, created: false, changed: false };
    const now = Date.now();
    race.updatedAt = race.updatedAt || now;
    const key = slugifySkill(race.id || race.name, 'race');
    const existing = registry.races[key] || findSkillRace(registry, race.name);
    if (!existing) {
        if (Object.keys(registry.races).length >= MAX_REGISTRY_RACES) {
            const oldest = Object.entries(registry.races)
                .filter(([, item]) => !item?.compiled)
                .sort((a, b) => Number(a[1]?.updatedAt || 0) - Number(b[1]?.updatedAt || 0))[0];
            if (oldest) delete registry.races[oldest[0]];
            else return { entry: null, created: false, changed: false };
        }
        registry.races[key] = race;
        registry.updatedAt = now;
        return { entry: race, created: true, changed: true };
    }
    const before = JSON.stringify(existing);
    mergeRaceCardData(existing, race, { force: options.force === true });
    existing.updatedAt = now;
    registry.updatedAt = now;
    return { entry: existing, created: false, changed: before !== JSON.stringify(existing) };
}

/**
 * Delete a race entry from the registry by name or id.
 * @param {Record<string, any>|object} settingsOrRegistry
 * @param {string} nameOrId
 * @returns {boolean}
 */
export function deleteSkillRace(settingsOrRegistry, nameOrId) {
    if (!settingsOrRegistry || typeof settingsOrRegistry !== 'object') return false;
    const registry = isNormalizedRegistry(settingsOrRegistry)
        ? settingsOrRegistry
        : ensureSkillRegistry(settingsOrRegistry);
    const slug = slugifySkill(nameOrId, '');
    if (slug && registry.races[slug]) {
        delete registry.races[slug];
        registry.updatedAt = Date.now();
        return true;
    }
    const found = findSkillRace(registry, nameOrId);
    if (!found) return false;
    for (const [key, item] of Object.entries(registry.races || {})) {
        if (item === found) {
            delete registry.races[key];
            registry.updatedAt = Date.now();
            return true;
        }
    }
    return false;
}

/**
 * @param {Record<string, any>|object} input settings or registry
 * @param {string} name
 * @param {{ ownerName?: string, formId?: string }} [options]
 * @returns {object|null}
 */
export function findSkillRegistryEntry(input, name, options = {}) {
    const registry = registryFrom(input);
    const key = normalizeSkillKey(name);
    if (!key) return null;
    const direct = registry.skills[key];
    if (direct) return direct;
    const matches = [];
    for (const entry of Object.values(registry.skills)) {
        if (normalizeSkillKey(entry.name) === key
            || (entry.aliases || []).some(alias => normalizeSkillKey(alias) === key)) {
            matches.push(entry);
        }
    }
    if (!matches.length) return null;
    if (options.ownerName) {
        const ownerKey = normalizeSkillKey(options.ownerName);
        const owned = matches.find(entry => (entry.owners || []).some(owner => normalizeSkillKey(owner.name) === ownerKey));
        if (owned) return owned;
    }
    if (options.formId) {
        const formKey = slugifySkill(options.formId, '');
        const formOwned = matches.find(entry => (entry.owners || []).some(owner => owner.type === 'form' && slugifySkill(owner.name, '') === formKey));
        if (formOwned) return formOwned;
    }
    return matches[0];
}

export function findSkillForm(settingsOrRegistry, nameOrId) {
    const registry = registryFrom(settingsOrRegistry);
    const slug = slugifySkill(nameOrId, '');
    if (!slug) return null;
    if (registry.forms[slug]) return registry.forms[slug];
    const nameKey = normalizeSkillKey(nameOrId);
    for (const form of Object.values(registry.forms || {})) {
        if (!form) continue;
        if (slugifySkill(form.id, '') === slug || normalizeSkillKey(form.name) === nameKey) {
            return form;
        }
        if (Array.isArray(form.aliases) && form.aliases.some(alias => normalizeSkillKey(alias) === nameKey)) {
            return form;
        }
    }
    return null;
}

export function getSkillRegistryForm(input, formIdOrName) {
    return findSkillForm(input, formIdOrName);
}

function mergeFormData(existing, form, options = {}) {
    const force = options.force === true;
    const upgradeFromUncompiled = !existing.compiled && form.compiled === true;
    const downgradeBlocked = existing.compiled === true && !form.compiled && !force;

    existing.aliases = normalizeAliases([...(existing.aliases || []), form.name, ...(form.aliases || [])], existing.name);
    existing.owners = mergeOwners(existing.owners, form.owners);
    existing.tags = [...new Set([...(existing.tags || []), ...(form.tags || [])])].slice(0, 24);

    if (force || upgradeFromUncompiled || (!downgradeBlocked && existing.status !== 'resolved' && form.status === 'resolved')) {
        const priorSkills = (existing.status === 'resolved' && Array.isArray(existing.skills) && existing.skills.length)
            ? cloneJson(existing.skills)
            : null;
        const mergedAliases = existing.aliases;
        const mergedOwners = existing.owners;
        const mergedTags = existing.tags;
        Object.assign(existing, form, {
            id: existing.id,
            aliases: mergedAliases,
            owners: mergedOwners,
            tags: mergedTags,
        });
        if (priorSkills && !force && (!form.skills || !form.skills.length)) existing.skills = priorSkills;
        if (upgradeFromUncompiled) existing.compiled = true;
        if (!force && form.status === 'resolved') existing.status = 'resolved';
    } else if (!downgradeBlocked) {
        if (!existing.brief && form.brief) existing.brief = form.brief;
        if (!existing.condition && form.condition) existing.condition = form.condition;
        if (!existing.lewdCompatible && form.lewdCompatible === true) existing.lewdCompatible = true;
        if (!existing.statNotes && form.statNotes) existing.statNotes = form.statNotes;
        if (!existing.classLabel && form.classLabel) existing.classLabel = form.classLabel;
        if (existing.maxHp == null && form.maxHp != null) existing.maxHp = form.maxHp;
        if (existing.hp == null && form.hp != null) existing.hp = form.hp;
        if (existing.maxWillpower == null && form.maxWillpower != null) existing.maxWillpower = form.maxWillpower;
        if (existing.willpower == null && form.willpower != null) existing.willpower = form.willpower;
        if (existing.ac == null && form.ac != null) existing.ac = form.ac;
        if (existing.attackBonus == null && form.attackBonus != null) existing.attackBonus = form.attackBonus;
        if (existing.spellAttackBonus == null && form.spellAttackBonus != null) existing.spellAttackBonus = form.spellAttackBonus;
        if (existing.spellSaveDC == null && form.spellSaveDC != null) existing.spellSaveDC = form.spellSaveDC;
        if (existing.attackRange == null && form.attackRange != null) existing.attackRange = form.attackRange;
        if (!existing.damage && form.damage) existing.damage = form.damage;
        if (!existing.damageType && form.damageType) existing.damageType = form.damageType;
        if (existing.speed == null && form.speed != null) existing.speed = form.speed;
        if (existing.level == null && form.level != null) existing.level = form.level;
        if (!existing.notes && form.notes) existing.notes = form.notes;
        if (!existing.glyph && form.glyph) existing.glyph = form.glyph;
        if (!existing.color && form.color) existing.color = form.color;
        if (existing.status !== 'resolved' && !existing.skills?.length && form.skills?.length) {
            existing.skills = cloneJson(form.skills);
            existing.replaceSkills = form.replaceSkills === true;
        }
        if (form.duration?.rounds && !existing.duration?.rounds) existing.duration = cloneJson(form.duration);
        if ((SOURCE_RANK[form.source] || 0) > (SOURCE_RANK[existing.source] || 0)) {
            existing.source = form.source;
        }
    } else {
        // Never downgrade a compiled Transformation Form with an uncompiled entry.
        if (!existing.brief && form.brief) existing.brief = form.brief;
        if (!existing.condition && form.condition) existing.condition = form.condition;
        if (!existing.statNotes && form.statNotes) existing.statNotes = form.statNotes;
    }
    existing.updatedAt = Math.max(Number(existing.updatedAt) || 0, Number(form.updatedAt) || 0);
    return existing;
}

/**
 * Insert or merge a transformation/aspect form into `registry.forms`.
 * @param {Record<string, any>|object} settingsOrRegistry
 * @param {any} rawForm
 * @param {{ force?: boolean }} [options]
 * @returns {{ entry: object|null, created: boolean, changed: boolean }}
 */
export function upsertSkillForm(settingsOrRegistry, rawForm, options = {}) {
    if (!settingsOrRegistry || typeof settingsOrRegistry !== 'object') {
        return { entry: null, created: false, changed: false };
    }
    const registry = isNormalizedRegistry(settingsOrRegistry)
        ? settingsOrRegistry
        : ensureSkillRegistry(settingsOrRegistry);
    const form = normalizeSkillForm(rawForm);
    if (!form) return { entry: null, created: false, changed: false };
    const now = Date.now();
    form.updatedAt = form.updatedAt || now;
    const key = slugifySkill(form.id || form.name, 'form');
    const existing = registry.forms[key] || findSkillForm(registry, form.name);
    if (!existing) {
        if (Object.keys(registry.forms).length >= MAX_REGISTRY_FORMS) {
            const entries = Object.entries(registry.forms);
            const uncompiled = entries
                .filter(([, item]) => !item?.compiled)
                .sort((a, b) => Number(a[1]?.updatedAt || 0) - Number(b[1]?.updatedAt || 0));
            const oldest = uncompiled[0]
                || entries.sort((a, b) => Number(a[1]?.updatedAt || 0) - Number(b[1]?.updatedAt || 0))[0];
            if (oldest) delete registry.forms[oldest[0]];
        }
        registry.forms[key] = form;
        registry.updatedAt = now;
        return { entry: form, created: true, changed: true };
    }
    const before = JSON.stringify(existing);
    mergeFormData(existing, form, { force: options.force === true });
    existing.updatedAt = now;
    registry.updatedAt = now;
    return { entry: existing, created: false, changed: before !== JSON.stringify(existing) };
}

function mergeEntryMechanics(existing, incoming, opts = {}) {
    const out = { ...existing };
    const conflicts = [];
    const force = opts.force === true;
    const existingInferred = opts.existingStatus === 'inferred';
    const incomingStronger = (STATUS_RANK[opts.incomingStatus] || 0) > (STATUS_RANK[opts.existingStatus] || 0);
    if (force || existingInferred || incomingStronger) {
        if (incoming.effectTemplate.length) {
            if (!existing.effectTemplate.length || force || existingInferred) {
                out.effectTemplate = cloneJson(incoming.effectTemplate);
            } else if (JSON.stringify(existing.effectTemplate) !== JSON.stringify(incoming.effectTemplate)) {
                conflicts.push({
                    field: 'effectTemplate',
                    existing: cloneJson(existing.effectTemplate),
                    incoming: cloneJson(incoming.effectTemplate),
                    at: Date.now(),
                });
            }
        }
        if (incoming.kind) out.kind = incoming.kind;
        if (incoming.resource) out.resource = incoming.resource;
        if (incoming.target) out.target = incoming.target;
        if (incoming.range != null) out.range = incoming.range;
        if (incoming.area) out.area = cloneJson(incoming.area);
        if (incoming.damage) out.damage = incoming.damage;
        if (incoming.willpowerDamage) out.willpowerDamage = incoming.willpowerDamage;
        if (incoming.willpowerOutcome) out.willpowerOutcome = incoming.willpowerOutcome;
        if (incoming.heal) out.heal = incoming.heal;
        if (incoming.acBonus) out.acBonus = incoming.acBonus;
        if (incoming.attackBonus) out.attackBonus = incoming.attackBonus;
        if (incoming.rounds) out.rounds = incoming.rounds;
        if (incoming.bonusAction) out.bonusAction = true;
        if (incoming.save) out.save = incoming.save;
        if (incoming.utility) out.utility = true;
        if (incoming.noncombat) out.noncombat = true;
        if (incoming.passive) out.passive = true;
        if (incoming.trigger) out.trigger = cloneJson(incoming.trigger);
        if (incoming.maxUses != null) out.maxUses = incoming.maxUses;
        if (incoming.unlimited) out.unlimited = true;
    } else if (!existing.effectTemplate.length && incoming.effectTemplate.length) {
        out.effectTemplate = cloneJson(incoming.effectTemplate);
    } else if (existing.effectTemplate.length && incoming.effectTemplate.length
        && JSON.stringify(existing.effectTemplate) !== JSON.stringify(incoming.effectTemplate)) {
        conflicts.push({
            field: 'effectTemplate',
            existing: cloneJson(existing.effectTemplate),
            incoming: cloneJson(incoming.effectTemplate),
            at: Date.now(),
        });
    }
    // Fill gaps even when the incoming entry is not considered stronger.
    for (const key of ['damage', 'heal', 'willpowerDamage', 'save', 'target']) {
        if (!out[key] && incoming[key]) out[key] = incoming[key];
    }
    if (out.range == null && incoming.range != null) out.range = incoming.range;
    if (!out.area && incoming.area) out.area = cloneJson(incoming.area);
    return { mechanics: out, conflicts };
}

/**
 * Insert or merge an entry. Auto-discovery never silently overwrites a locked
 * entry or an already-resolved special recipe.
 * @param {object} registry
 * @param {any} rawEntry
 * @param {{ force?: boolean }} [options]
 * @returns {{ entry: object|null, created: boolean, changed: boolean }}
 */
export function upsertSkillRegistryEntry(registry, rawEntry, options = {}) {
    if (!isNormalizedRegistry(registry)) return { entry: null, created: false, changed: false };
    const entry = normalizeSkillRegistryEntry(rawEntry);
    if (!entry) return { entry: null, created: false, changed: false };
    const existing = findSkillRegistryEntry(registry, entry.name, { ownerName: entry.owners[0]?.name });
    const now = Date.now();
    entry.firstSeenAt = entry.firstSeenAt || now;
    entry.lastSeenAt = now;
    if (!existing) {
        if (Object.keys(registry.skills).length >= MAX_REGISTRY_SKILLS) pruneSkillRegistry(registry);
        registry.skills[normalizeSkillKey(entry.name)] = entry;
        registry.updatedAt = now;
        return { entry, created: true, changed: true };
    }
    const before = JSON.stringify(existing);
    const priorStatus = existing.status;
    existing.aliases = normalizeAliases([...(existing.aliases || []), entry.name, ...(entry.aliases || [])], existing.name);
    existing.owners = mergeOwners(existing.owners, entry.owners);
    existing.tags = [...new Set([...(existing.tags || []), ...(entry.tags || [])])].slice(0, 24);
    existing.lastSeenAt = now;
    const existingRank = SOURCE_RANK[existing.source] || 0;
    const incomingRank = SOURCE_RANK[entry.source] || 0;
    if (incomingRank > existingRank) existing.source = entry.source;
    if ((STATUS_RANK[entry.status] || 0) > (STATUS_RANK[existing.status] || 0)) existing.status = entry.status;
    const incomingIntentExplicit = ['ai', 'ai-intent', 'manual', 'explicit', 'pattern', 'resolver'].includes(String(entry.intentSource || '').toLowerCase());
    if (entry.intent && (!existing.intent || existing.intent === 'unknown'
        || (incomingIntentExplicit && existing.status !== 'resolved' && !existing.locked))) {
        existing.intent = entry.intent;
    }
    if (entry.intentSource && (!existing.intentSource || incomingIntentExplicit)) {
        existing.intentSource = entry.intentSource;
    }
    if (entry.noncombat === true && existing.status !== 'resolved' && !existing.locked) {
        existing.noncombat = true;
    }
    if (!existing.brief && entry.brief) existing.brief = entry.brief;
    if (entry.locked) existing.locked = true;
    if (!existing.locked || options.force === true) {
        const merged = mergeEntryMechanics(existing.mechanics, entry.mechanics, {
            ...options,
            force: options.force === true || priorStatus === 'inferred',
            existingStatus: priorStatus,
            incomingStatus: entry.status,
        });
        existing.mechanics = merged.mechanics;
        if (!existing.mechanics.effectTemplate.length && entry.mechanics.effectTemplate.length) {
            existing.status = 'resolved';
        }
        if (merged.conflicts.length) {
            existing.conflicts = [...(existing.conflicts || []), ...merged.conflicts].slice(-10);
            existing.status = 'conflict';
        }
        if (!existing.check || (entry.check && entry.check.type !== 'none')) {
            existing.check = normalizeCheck(entry.check, existing.mechanics, existing.type);
        }
    }
    if (!existing.effectSummary || (entry.mechanics.effectTemplate.length && existing.mechanics.effectTemplate.length)) {
        existing.effectSummary = entry.effectSummary
            || summarizeEffectTemplate(existing.mechanics.effectTemplate)
            || summarizeMechanics(existing.mechanics);
    }
    if (entry.resolutionCount > (existing.resolutionCount || 0)) existing.resolutionCount = entry.resolutionCount;
    if (entry.resolvedAt) existing.resolvedAt = entry.resolvedAt;
    registry.updatedAt = now;
    return { entry: existing, created: false, changed: before !== JSON.stringify(existing) };
}

function pruneSkillRegistry(registry) {
    const candidates = Object.entries(registry.skills)
        .filter(([, entry]) => !entry.locked && entry.status === 'inferred' && !entry.mechanics.effectTemplate.length)
        .sort((a, b) => Number(a[1].lastSeenAt || 0) - Number(b[1].lastSeenAt || 0));
    const remove = Math.max(1, candidates.length - Math.floor(MAX_REGISTRY_SKILLS * 0.9));
    for (const [key] of candidates.slice(0, remove)) delete registry.skills[key];
}

function upsertForm(registry, rawForm, options = {}) {
    return upsertSkillForm(registry, rawForm, options).entry;
}

/**
 * Convert a stored registry entry to the compendium/parser definition shape.
 * @param {object} entry
 * @returns {object|null}
 */
export function registryEntryToDefinition(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const mechanics = normalizeMechanics(entry.mechanics || entry);
    return {
        kind: mechanics.kind,
        type: entry.type || 'ability',
        intent: normalizeSkillIntent(entry.intent) || (mechanics.noncombat ? 'noncombat' : mechanics.passive ? 'passive' : mechanics.utility ? 'utility' : mechanics.kind),
        intentSource: String(entry.intentSource || ''),
        noncombat: mechanics.noncombat === true || entry.noncombat === true,
        utility: mechanics.utility === true,
        passive: mechanics.passive === true,
        resource: mechanics.resource,
        target: mechanics.target,
        range: mechanics.range,
        area: mechanics.area ? cloneJson(mechanics.area) : null,
        damage: mechanics.damage,
        willpowerDamage: mechanics.willpowerDamage,
        willpowerOutcome: mechanics.willpowerOutcome,
        heal: mechanics.heal,
        acBonus: mechanics.acBonus,
        attackBonus: mechanics.attackBonus,
        damageBonus: mechanics.damageBonus,
        damageReduction: mechanics.damageReduction,
        scale: mechanics.scale ? cloneJson(mechanics.scale) : null,
        condition: mechanics.condition ? cloneJson(mechanics.condition) : null,
        rounds: mechanics.rounds,
        bonusAction: mechanics.bonusAction,
        save: mechanics.save,
        check: entry.check ? cloneJson(entry.check) : undefined,
        trigger: mechanics.passive ? cloneJson(mechanics.trigger) : null,
        description: entry.brief || '',
        maxUses: mechanics.maxUses,
        unlimited: mechanics.unlimited,
        effectTemplate: mechanics.effectTemplate.length ? cloneJson(mechanics.effectTemplate) : null,
        registryId: entry.id,
        status: entry.status,
        source: entry.source || 'registry',
    };
}

/**
 * Merge the shipped/global compendium with the campaign registry and memo
 * inference. Registry entries win when confirmed/resolved; inferred registry
 * entries do not override a shipped definition.
 * @param {Record<string, any>} settings
 * @param {string} memo
 * @param {{ registry?: object }} [options]
 * @returns {object}
 */
export function buildSkillCatalog(settings, memo, options = {}) {
    const normalized = normalizeSkillCompendium(settings?.tacticalCombatSpellCompendiumJson);
    const registry = options.registry && isNormalizedRegistry(options.registry)
        ? options.registry
        : getSkillRegistry(settings);
    const spells = { ...normalized.config.spells };
    for (const entry of Object.values(registry.skills || {})) {
        const definition = registryEntryToDefinition(entry);
        if (!definition) continue;
        const key = normalizeSkillKey(entry.name);
        const existing = spells[key];
        const authoritative = entry.locked || entry.status === 'resolved' || entry.status === 'confirmed';
        if (!existing) {
            spells[key] = definition;
        } else if (authoritative) {
            spells[key] = { ...existing, ...definition };
        }
    }
    const classifierResult = normalizeClassifierConfig(settings?.tacticalCombatClassifierJson).config;
    const inferred = [];
    for (const entry of extractSpellNamesFromMemo(memo)) {
        const key = normalizeSkillKey(entry.name);
        if (spells[key]) continue;
        const definition = inferSpellDefinition(entry.name, entry.level, classifierResult);
        if (!definition) continue;
        spells[key] = definition;
        inferred.push(entry.name);
    }
    return {
        spells,
        skills: spells,
        registry,
        error: normalized.error,
        usingDefault: normalized.usingDefault,
        inferred,
    };
}

function ownerForUnit(unit, extra = []) {
    const owners = [];
    if (unit?.name) owners.push({ type: unit.side === 'enemy' ? 'enemy' : 'character', name: unit.name });
    if (unit?.classLabel && unit.side !== 'enemy') owners.push({ type: 'class', name: unit.classLabel });
    return normalizeOwners([...owners, ...extra]);
}

function entryFromSkill(skill, options = {}) {
    if (!skill || typeof skill !== 'object' || !skill.name) return null;
    const type = options.type || (skill.spell === true ? 'spell' : 'ability');
    return {
        name: skill.name,
        type,
        brief: skill.description || '',
        aliases: skill.aliases || [],
        tags: skill.tags || [],
        source: options.source || skill.source || 'memo',
        status: skill.effectTemplate && skill.effectTemplate.length
            ? 'resolved'
            : (skill.registryStatus === 'inferred' || skill.source === 'inferred' ? 'inferred' : 'confirmed'),
        intent: normalizeSkillIntent(skill.intent) || (skill.passive ? 'passive' : skill.noncombat ? 'noncombat' : skill.utility ? 'utility' : skill.kind),
        intentSource: String(skill.intentSource || ''),
        noncombat: skill.noncombat === true,
        owners: options.owners || [],
        check: {
            type: skill.save ? 'save' : (skill.kind === 'special' || skill.utility || skill.passive || skill.noncombat ? 'none' : 'attack'),
            save: skill.save || '',
        },
        mechanics: {
            kind: skill.kind,
            resource: skill.resource,
            target: skill.target,
            range: skill.range,
            area: skill.area,
            damage: skill.damage,
            willpowerDamage: skill.willpowerDamage,
            willpowerOutcome: skill.willpowerOutcome,
            heal: skill.heal,
            acBonus: skill.acBonus,
            attackBonus: skill.attackBonus,
            damageBonus: skill.damageBonus,
            damageReduction: skill.damageReduction,
            scale: normalizeCombatScale(skill.scale),
            condition: normalizeCombatCondition(skill.condition),
            rounds: skill.rounds,
            bonusAction: skill.bonusAction,
            save: skill.save,
            utility: skill.utility,
            noncombat: skill.noncombat === true,
            passive: skill.passive === true,
            trigger: skill.passive ? cloneJson(skill.trigger) : null,
            maxUses: skill.maxUses,
            unlimited: skill.unlimited,
            effectTemplate: skill.effectTemplate || [],
        },
    };
}

function registerClassForUnit(registry, unit) {
    const name = stringValue(unit?.classLabel, 80).trim();
    if (!name || unit?.side === 'enemy') return false;
    const key = slugifySkill(name, 'class');
    const skillIds = (unit.skills || [])
        .filter(skill => skill.source !== 'fallback' && skill.synthetic !== true && skill.noncombat !== true)
        .map(skill => skill.name)
        .filter(Boolean)
        .slice(0, 80);
    if (!skillIds.length) return false;
    const existing = registry.classes[key];
    if (!existing) {
        const cls = normalizeSkillClass({
            name,
            brief: `${name} combat loadout.`,
            skillIds,
            source: 'memo',
            owners: [{ type: 'character', name: unit.name }],
            updatedAt: Date.now(),
        });
        if (!cls) return false;
        if (Object.keys(registry.classes).length >= MAX_REGISTRY_CLASSES) return false;
        registry.classes[key] = cls;
        return true;
    }
    const before = JSON.stringify(existing);
    existing.skillIds = [...new Set([...(existing.skillIds || []), ...skillIds])].slice(0, 80);
    existing.owners = mergeOwners(existing.owners, [{ type: 'character', name: unit.name }]);
    existing.updatedAt = Date.now();
    return before !== JSON.stringify(existing);
}

/**
 * Register parsed unit skills/items. Player and party members contribute every
 * skill; enemies contribute only specials or skills that already have a
 * deterministic recipe.
 * @param {Record<string, any>} settings
 * @param {{ playerUnits?: object[], allies?: object[], enemies?: object[] }} units
 * @param {{ source?: string }} [options]
 * @returns {number}
 */
export function registerSkillsFromUnits(settings, units = {}, options = {}) {
    const registry = ensureSkillRegistry(settings);
    let changed = 0;
    const groups = [
        ...(units.playerUnits || []).map(unit => ({ unit, friendly: true })),
        ...(units.allies || []).map(unit => ({ unit, friendly: true })),
        ...(units.enemies || []).map(unit => ({ unit, friendly: false })),
    ];
    for (const { unit, friendly } of groups) {
        const owners = ownerForUnit(unit);
        for (const skill of unit?.skills || []) {
            if (skill?.source === 'fallback' || skill?.synthetic === true) continue;
            if (skill?.intent === 'unknown' || skill?.noncombat === true) {
                if (!friendly || skill.noncombat !== true) continue;
            }
            if (!friendly && skill.kind !== 'special' && !skill.passive && !(skill.effectTemplate && skill.effectTemplate.length)) continue;
            const raw = entryFromSkill(skill, { source: options.source || 'memo', owners });
            if (!raw) continue;
            const result = upsertSkillRegistryEntry(registry, raw, { force: false });
            if (result.changed) changed += 1;
        }
        if (friendly) {
            for (const item of unit?.items || []) {
                if (item?.kind !== 'special') continue;
                const raw = entryFromSkill({ ...item, description: item.description || '' }, {
                    source: options.source || 'memo',
                    owners,
                    type: 'item',
                });
                if (!raw) continue;
                const result = upsertSkillRegistryEntry(registry, raw, { force: false });
                if (result.changed) changed += 1;
            }
            if (registerClassForUnit(registry, unit)) changed += 1;
        }
    }
    if (changed) registry.updatedAt = Date.now();
    return changed;
}

function targetSelectorFor(groupIds, ctx) {
    const set = new Set(groupIds.map(String));
    const size = set.size;
    if (!size) return { selector: '' };
    const isArea = ctx.isArea === true || (ctx.targetIds || []).length > 1;
    if (!isArea) {
        const only = [...set][0];
        if (only === String(ctx.casterId || '')) return { selector: '$caster' };
        return { selector: '$target' };
    }
    const hostile = new Set((ctx.hostileIds || []).map(String));
    const friendly = new Set((ctx.friendlyIds || []).map(String));
    const all = new Set((ctx.targetIds || []).map(String));
    const equals = (a, b) => a.size > 0 && a.size === b.size && [...a].every(id => b.has(id));
    if (equals(set, hostile)) return { selector: '$areaHostile' };
    if (equals(set, friendly)) return { selector: '$areaFriendly' };
    if (equals(set, all)) return { selector: '$area' };
    if (size === 1) {
        const only = [...set][0];
        if (only === String(ctx.casterId || '')) return { selector: '$caster' };
        if (only === String(ctx.primaryTargetId || '')) return { selector: '$target' };
    }
    const allHostile = [...set].every(id => hostile.has(id));
    const allFriendly = [...set].every(id => friendly.has(id));
    if (allHostile) return { selector: '$areaHostile', limit: size };
    if (allFriendly) return { selector: '$areaFriendly', limit: size };
    return { selector: '$area', limit: size };
}

function formFromTransformEffect(effect, ctx = {}) {
    const formId = slugifySkill(effect.formId || effect.name || effect.classLabel || 'form', 'form');
    const replaceSkills = effect.replaceSkills == null
        ? Array.isArray(effect.skills)
        : effect.replaceSkills === true;
    const incomplete = effect.skillsResolutionFailed === true;
    return normalizeSkillForm({
        id: formId,
        name: effect.name || effect.classLabel || 'Transformed Form',
        brief: effect.brief || effect.description || '',
        condition: effect.condition || '',
        lewdCompatible: effect.lewdCompatible === true,
        tags: effect.tags,
        statNotes: effect.statNotes || '',
        classLabel: effect.classLabel || '',
        maxHp: effect.maxHp,
        hp: effect.hp,
        maxWillpower: effect.maxWillpower,
        willpower: effect.willpower,
        ac: effect.ac,
        attackBonus: effect.attackBonus,
        spellAttackBonus: effect.spellAttackBonus,
        spellSaveDC: effect.spellSaveDC,
        attackRange: effect.attackRange,
        damage: effect.damage,
        damageType: effect.damageType,
        speed: effect.speed,
        level: effect.level,
        notes: effect.notes,
        glyph: effect.glyph,
        color: effect.color,
        attackResource: effect.attackResource,
        willpowerDamage: effect.willpowerDamage,
        attackWillpowerOutcome: effect.attackWillpowerOutcome,
        replaceSkills,
        skills: effect.skills || [],
        items: effect.items || [],
        inventory: effect.inventory || [],
        duration: { rounds: effect.rounds || 0, permanent: effect.permanent === true },
        source: effect.source || 'resolver',
        compiled: effect.compiled,
        status: incomplete ? 'inferred' : (replaceSkills || Array.isArray(effect.skills) || effect.name || effect.ac != null ? 'resolved' : 'confirmed'),
        incomplete,
        owners: ctx.casterName ? [{ type: 'character', name: ctx.casterName }] : [],
        updatedAt: Date.now(),
    });
}

/**
 * Turn concrete resolver effects into a reusable template. Target IDs become
 * role selectors, terrain cells become anchor-relative offsets, and
 * transformations become form references.
 * @param {object[]} effects
 * @param {object} ctx
 * @returns {{ effects: object[], forms: object[] }}
 */
export function canonicalizeSpecialEffects(effects, ctx = {}) {
    const normalized = Array.isArray(effects) ? effects : [];
    const forms = [];
    const prepared = [];
    for (const raw of normalized) {
        if (!raw || typeof raw !== 'object') continue;
        const effect = cloneJson(raw);
        if (effect.type === 'log' && ctx.keepLogs !== true) continue;
        if (effect.type === 'terrain') {
            const anchor = ctx.anchor || (ctx.casterX != null && ctx.casterY != null
                ? { x: Number(ctx.casterX), y: Number(ctx.casterY) }
                : null);
            const cells = Array.isArray(effect.cells) ? effect.cells : [];
            if (anchor && cells.length) {
                effect.cellOffsets = cells
                    .map(cell => {
                        const x = Number(cell?.x);
                        const y = Number(cell?.y);
                        if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
                        return { dx: x - anchor.x, dy: y - anchor.y };
                    })
                    .filter(Boolean)
                    .slice(0, 64);
                delete effect.cells;
            }
            if (effect.terrain) effect.terrain = String(effect.terrain).toLowerCase();
            prepared.push({ effect, untargeted: true });
            continue;
        }
        if (effect.type === 'transform') {
            const form = formFromTransformEffect(effect, ctx);
            if (form) forms.push(form);
            prepared.push({
                effect: {
                    type: 'transform',
                    targetId: effect.targetId,
                    formId: form?.id || slugifySkill(effect.name || 'form', 'form'),
                    rounds: effect.rounds ?? form?.duration?.rounds ?? 0,
                    ...(effect.permanent != null ? { permanent: effect.permanent === true } : {}),
                },
                targetId: effect.targetId,
            });
            continue;
        }
        if (effect.type === 'summon') {
            prepared.push({ effect, untargeted: true });
            continue;
        }
        if (effect.type === 'log') {
            prepared.push({ effect, untargeted: true });
            continue;
        }
        prepared.push({ effect, targetId: effect.targetId });
    }

    const groups = new Map();
    const untargeted = [];
    for (const item of prepared) {
        if (item.untargeted || !item.targetId) {
            untargeted.push(item.effect);
            continue;
        }
        const signatureEffect = cloneJson(item.effect);
        delete signatureEffect.targetId;
        const signature = JSON.stringify(signatureEffect);
        if (!groups.has(signature)) groups.set(signature, { effect: signatureEffect, targetIds: new Set() });
        groups.get(signature).targetIds.add(String(item.targetId));
    }
    const template = [];
    for (const group of groups.values()) {
        const { selector, limit } = targetSelectorFor([...group.targetIds], ctx);
        if (!selector) continue;
        const effect = { ...cloneJson(group.effect), target: selector };
        if (limit) effect.limit = limit;
        template.push(effect);
    }
    template.push(...untargeted.map(cloneJson));
    const order = {
        damage: 0, drain: 1, heal: 2, status: 3, defeat: 4, cure: 5, transform: 6,
        terrain: 7, summon: 8, log: 9,
    };
    template.sort((a, b) => {
        const orderDiff = (order[a.type] ?? 99) - (order[b.type] ?? 99);
        if (orderDiff) return orderDiff;
        return JSON.stringify(a).localeCompare(JSON.stringify(b));
    });
    return { effects: template, forms };
}

/**
 * Store a successful special resolution as the canonical recipe for its skill.
 * @param {Record<string, any>} settings
 * @param {object} prepared result of prepareSpecialAction
 * @param {{ kind?: string, name: string, description?: string, resource?: string, willpowerOutcome?: string, area?: object, target?: string, damage?: string, heal?: string, willpowerDamage?: string, maxUses?: number }} source
 * @param {object[]} effects
 * @param {{ force?: boolean, keepLogs?: boolean }} [options]
 * @returns {{ entry: object|null, forms: object[] }}
 */
/**
 * Store an AI-compiled passive recipe. The result is authoritative until the
 * entry is explicitly re-resolved.
 * @param {Record<string, any>} settings
 * @param {object} entry existing registry entry (or a minimal entry-like object)
 * @param {any} trigger
 * @param {object[]} effects
 * @param {{ force?: boolean }} [options]
 * @returns {{ entry: object|null, effects: object[] }}
 */
export function rememberPassiveResolution(settings, entry, trigger, effects, options = {}) {
    const registry = ensureSkillRegistry(settings);
    const existing = entry?.name ? findSkillRegistryEntry(registry, entry.name) : null;
    const source = existing || (entry && typeof entry === 'object' ? entry : null);
    if (!source?.name) return { entry: null, effects: [] };
    if (existing?.locked && options.force !== true) {
        existing.lastSeenAt = Date.now();
        return { entry: existing, effects: [] };
    }
    const sanitized = sanitizeEffectTemplate(effects, { max: 16 });
    const raw = {
        name: source.name,
        type: source.type || 'ability',
        brief: source.brief || '',
        aliases: source.aliases || [],
        tags: source.tags || [],
        source: 'resolver',
        status: 'resolved',
        owners: source.owners || [],
        check: source.check,
        mechanics: {
            ...(source.mechanics || {}),
            kind: source.mechanics?.kind || 'special',
            passive: true,
            trigger: normalizePassiveTrigger(trigger),
            effectTemplate: sanitized,
            unlimited: true,
            maxUses: 0,
        },
        effectSummary: summarizeEffectTemplate(sanitized),
        resolutionCount: (existing?.resolutionCount || 0) + 1,
        resolvedAt: Date.now(),
    };
    const result = upsertSkillRegistryEntry(registry, raw, { force: options.force === true });
    if (result.entry) {
        result.entry.status = result.entry.conflicts?.length ? 'conflict' : 'resolved';
        result.entry.resolvedAt = Date.now();
        result.entry.effectSummary = summarizeEffectTemplate(result.entry.mechanics.effectTemplate)
            || raw.effectSummary;
    }
    registry.updatedAt = Date.now();
    return { entry: result.entry, effects: result.entry?.mechanics?.effectTemplate || sanitized };
}

export function rememberSpecialResolution(settings, prepared, source, effects, options = {}) {    const registry = ensureSkillRegistry(settings);
    const caster = prepared?.unit || null;
    const targets = Array.isArray(prepared?.targets) && prepared.targets.length
        ? prepared.targets
        : (prepared?.target ? [prepared.target] : []);
    const targetIds = targets.map(target => target.id).filter(Boolean);
    const hostileIds = [];
    const friendlyIds = [];
    for (const target of targets) {
        const targetFriendly = target.side === 'player' || target.side === 'ally';
        const casterFriendly = caster?.side === 'player' || caster?.side === 'ally';
        if (castsHostile(caster?.side, target.side)) hostileIds.push(target.id);
        else if (targetFriendly === casterFriendly) friendlyIds.push(target.id);
    }
    const canonical = canonicalizeSpecialEffects(effects, {
        casterId: caster?.id || '',
        casterName: caster?.name || '',
        casterX: caster?.x,
        casterY: caster?.y,
        primaryTargetId: prepared?.target?.id || targetIds[0] || '',
        targetIds,
        hostileIds,
        friendlyIds,
        anchor: prepared?.anchor || null,
        isArea: !!prepared?.area,
        keepLogs: options.keepLogs === true,
    });
    for (const form of canonical.forms) upsertForm(registry, form, { force: options.force === true });
    const owners = caster?.name
        ? [{ type: caster.side === 'enemy' ? 'enemy' : 'character', name: caster.name }]
        : [];
    const raw = {
        name: source?.name || prepared?.label || 'Special ability',
        type: source?.type || (source?.kind === 'item' ? 'item' : (prepared?.skill?.spell === true ? 'spell' : 'ability')),
        brief: source?.description || '',
        source: 'resolver',
        status: 'resolved',
        owners,
        check: {
            type: source?.save ? 'save' : 'none',
            save: source?.save || '',
        },
        mechanics: {
            kind: 'special',
            resource: source?.resource || 'hp',
            target: source?.target || (prepared?.area ? 'any' : 'enemy'),
            range: source?.range ?? (prepared?.skill?.range ?? prepared?.item?.range ?? 6),
            area: source?.area ?? prepared?.area ?? null,
            damage: source?.damage || '',
            willpowerDamage: source?.willpowerDamage || '',
            willpowerOutcome: source?.willpowerOutcome || 'defeat',
            heal: source?.heal || '',
            bonusAction: prepared?.skill?.bonusAction === true,
            maxUses: source?.maxUses ?? prepared?.skill?.maxUses ?? prepared?.item?.maxUses ?? null,
            unlimited: !!(prepared?.skill?.unlimited || prepared?.item?.unlimited),
            effectTemplate: canonical.effects,
        },
        effectSummary: summarizeEffectTemplate(canonical.effects),
        resolutionCount: 1,
        resolvedAt: Date.now(),
    };
    const existing = findSkillRegistryEntry(registry, raw.name, { ownerName: owners[0]?.name });
    if (existing?.locked && !options.force) {
        existing.lastSeenAt = Date.now();
        return { entry: existing, forms: canonical.forms };
    }
    if (existing) raw.resolutionCount = (existing.resolutionCount || 0) + 1;
    const result = upsertSkillRegistryEntry(registry, raw, { force: options.force === true });
    if (result.entry) {
        result.entry.status = result.entry.conflicts?.length ? 'conflict' : 'resolved';
        result.entry.resolvedAt = Date.now();
        result.entry.effectSummary = summarizeEffectTemplate(result.entry.mechanics.effectTemplate)
            || raw.effectSummary;
    }
    registry.updatedAt = Date.now();
    return { entry: result.entry, forms: canonical.forms };
}

function castsHostile(casterSide, targetSide) {
    const friendly = casterSide === 'player' || casterSide === 'ally';
    const targetFriendly = targetSide === 'player' || targetSide === 'ally';
    return friendly ? targetSide === 'enemy' : targetFriendly;
}

export function touchSkillRegistryEntry(settings, name, options = {}) {
    const registry = ensureSkillRegistry(settings);
    const entry = findSkillRegistryEntry(registry, name, options);
    if (!entry) return null;
    entry.lastSeenAt = Date.now();
    entry.resolutionCount = (entry.resolutionCount || 0) + 1;
    registry.updatedAt = entry.lastSeenAt;
    return entry;
}

/**
 * Register a form that was authored by the encounter architect or a manual
 * editor without going through the resolver path.
 * @param {Record<string, any>} settings
 * @param {object} rawForm
 * @returns {object|null}
 */
export function rememberSkillForm(settings, rawForm) {
    const registry = ensureSkillRegistry(settings);
    const form = upsertForm(registry, rawForm);
    if (form) registry.updatedAt = Date.now();
    return form;
}
