/**
 * tactical-combat-context.js — turn the tracker's state memo into combatants.
 *
 * Reads [CHARACTER], [PARTY], [COMBAT], [INVENTORY], and the recent chat footer
 * (Location). This is deliberately tolerant of tracker formatting drift: missing
 * stats fall back to sensible tabletop defaults instead of failing the encounter.
 */

import { parseCombatants, isResolvedCombatantStatusLine, isFledCombatantStatusLine, isUnableToFightStatusLine, getCombatMemoState } from '../../state/combat-persistence.js';
import { parseDungeonMapDocument } from '../../../dungeon-reality.js';
import { createEncounterState } from './tactical-combat-engine.js';
import {
    DEFAULT_LOADOUT_CLASSIFIER_CONFIG,
    buffModifiers,
    classifySkillIntent,
    detectWillpowerProfile,
    getLoadoutClassifier,
    isBonusAction,
    isRangedAbility,
    matchesAny,
    matchesAnyWord,
    normalizeSkillIntent,
    parseAreaKeywords,
    willpowerOutcomeFor,
} from './tactical-combat-classifiers.js';
import { getSpellDefinition } from './tactical-combat-spell-compendium.js';
import { buildSkillCatalog, registerSkillsFromUnits, registryEntryToDefinition } from '../skill-registry/skill-registry.js';
import { markSkillRegistryDirty } from '../skill-registry/skill-registry-store.js';
import { buildSpellSlots, ensureSpellSlots, parseUsageState } from './tactical-combat-resources.js';
import { normalizePassiveTrigger } from './tactical-combat-passives.js';
import { normalizeCombatCondition, normalizeCombatScale } from './tactical-combat-variables.js';
import { parseStatusConditions } from './tactical-combat-status.js';
import {
    TC_DEFAULT_TURN_STYLE,
    TC_DYNAMIC_MAX,
    TC_DYNAMIC_MIN,
    TC_ENEMY_TIERS,
    TC_TERRAIN_THEME_CONFIG,
    clampInt,
    clampIntOr,
    getCombatPacingConfig,
    inferEnemyTierFromStats,
    normalizeEnemyTier,
    resolveGridDimensions,
} from './tactical-combat-constants.js';
import {
    deriveMaxWillpower,
    normalizeWillpowerOutcome,
    normalizeWillpowerResource,
} from './tactical-combat-willpower.js';

const HP_HEADER_RX = /^(.{2,140}?):\s*([+-]?[\d,]+|\?+)(?:\s*\/\s*([\d,]+|\?+))?\s*HP\b(.*)$/i;
const WILLPOWER_LINE_RX = /^(\s*(?:[-*+•]\s*)?)(Willpower|Will)\s*:\s*([+-]?[\d,]+|\?+)(?:\s*\/\s*([\d,]+|\?+))?\s*$/i;
const ABILITY_RX = /([^,|;()]{2,70}?)\s*\(([^)]*)\)/g;
const KNOWN_DAMAGE_TYPES = [
    'slashing', 'piercing', 'bludgeoning', 'fire', 'cold', 'acid', 'lightning',
    'necrotic', 'radiant', 'force', 'psychic', 'poison', 'thunder', 'physical', 'magic', 'arts',
];

function cleanText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function parseNumber(value, fallback = 0) {
    const raw = String(value ?? '').replace(/,/g, '').trim();
    if (!raw || /^\?+$/.test(raw)) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
}

function parseSaves(lines, stats = {}) {
    const line = findLine(lines, /^Saves:/i);
    const fortFallback = Number.isFinite(Number(stats?.conMod)) ? Number(stats.conMod) : 0;
    const refFallback = Number.isFinite(Number(stats?.dexMod)) ? Number(stats.dexMod) : 0;
    const willFallback = Number.isFinite(Number(stats?.wisMod)) ? Number(stats.wisMod) : 0;
    if (!line) return { fort: fortFallback, ref: refFallback, will: willFallback };
    const fortMatch = line.match(/\b(?:Fort(?:itude)?|CON)\s*([+-]?\d+)/i);
    const refMatch = line.match(/\b(?:Ref(?:lex)?|DEX)\s*([+-]?\d+)/i);
    const willMatch = line.match(/\b(?:Will(?:power)?|WIS)\s*([+-]?\d+)/i);
    return {
        fort: fortMatch ? clampInt(fortMatch[1], -10, 30) : fortFallback,
        ref: refMatch ? clampInt(refMatch[1], -10, 30) : refFallback,
        will: willMatch ? clampInt(willMatch[1], -10, 30) : willFallback,
    };
}

function parseWillpowerSave(lines) {
    const line = findLine(lines, /^Saves:/i);
    if (!line) return 0;
    const match = line.match(/\bWill\s*([+-]\d+)/i);
    return match ? clampInt(match[1], -10, 30) : 0;
}

function extractDamageTypeTokens(text) {
    const found = new Set();
    const lower = String(text || '').toLowerCase();
    for (const type of KNOWN_DAMAGE_TYPES) {
        if (new RegExp(`\\b${type}\\b`, 'i').test(lower)) found.add(type);
    }
    return [...found];
}

export function parseDamageAffinities(lines) {
    const resistances = new Set();
    const vulnerabilities = new Set();
    const immunities = new Set();
    for (const rawLine of lines || []) {
        const line = stripBullet(String(rawLine || '')).trim();
        if (!line) continue;
        // Split pipe/semicolon clauses so "Resist: Fire | Immune: Poison" parses cleanly.
        for (const clause of line.split(/[|;]/)) {
            const trimmed = clause.trim();
            if (!trimmed) continue;
            const explicitResist = trimmed.match(/^(?:Resist(?:ance|ances|ant)?(?:\s+to)?)\s*:\s*(.+)$/i);
            if (explicitResist) {
                for (const t of extractDamageTypeTokens(explicitResist[1])) resistances.add(t);
                continue;
            }
            const explicitVuln = trimmed.match(/^(?:Vulnerab(?:le|ility|ilities)(?:\s+to)?)\s*:\s*(.+)$/i);
            if (explicitVuln) {
                for (const t of extractDamageTypeTokens(explicitVuln[1])) vulnerabilities.add(t);
                continue;
            }
            const explicitImmune = trimmed.match(/^(?:Immun(?:e|ity|ities)(?:\s+to)?)\s*:\s*(.+)$/i);
            if (explicitImmune) {
                for (const t of extractDamageTypeTokens(explicitImmune[1])) immunities.add(t);
                continue;
            }
            // Also scan Traits:/Other: inline patterns like "Fire Resistance", "Immune to Poison", "Vulnerable to Cold".
            for (const match of trimmed.matchAll(/\b(resist(?:ant|ance)?\s+to|immune\s+to|vulnerable\s+to)\s+([a-z,\s/and]+?)(?=[.)]|$)/gi)) {
                const kind = match[1].toLowerCase();
                const types = extractDamageTypeTokens(match[2]);
                const bucket = kind.startsWith('immune') ? immunities : kind.startsWith('vuln') ? vulnerabilities : resistances;
                for (const t of types) bucket.add(t);
            }
            for (const match of trimmed.matchAll(new RegExp(`\\b(${KNOWN_DAMAGE_TYPES.join('|')})\\s+(resistance|immunity|vulnerability)\\b`, 'gi'))) {
                const type = match[1].toLowerCase();
                const kind = match[2].toLowerCase();
                if (kind === 'immunity') immunities.add(type);
                else if (kind === 'vulnerability') vulnerabilities.add(type);
                else resistances.add(type);
            }
        }
    }
    return {
        resistances: [...resistances],
        vulnerabilities: [...vulnerabilities],
        immunities: [...immunities],
    };
}

function parseWillpowerLine(lines) {
    for (const rawLine of lines || []) {
        const match = String(rawLine || '').trim().match(WILLPOWER_LINE_RX);
        if (!match) continue;
        if (/^\?+$/.test(match[3]) || (match[4] != null && /^\?+$/.test(match[4]))) return null;
        const current = parseNumber(match[3], 0);
        const max = match[4] != null ? parseNumber(match[4], current) : current;
        return {
            current: clampInt(current, 0, 99),
            max: clampInt(max, 0, 99),
        };
    }
    return null;
}

const WILLPOWER_BREAK_RX = /(?:on\s+)?will(?:power)?\s+break\s*:\s*([a-z_-]+)/i;

function parseWillpowerOutcomeText(text, classifier) {
    const source = String(text || '');
    const explicit = source.match(WILLPOWER_BREAK_RX);
    if (explicit) return normalizeWillpowerOutcome(explicit[1], 'defeat');
    return willpowerOutcomeFor(source, source, classifier);
}

function findLine(lines, regex) {
    return (lines || []).find(line => regex.test(String(line || ''))) || '';
}

function stripBullet(value) {
    return String(value || '').replace(/^\s*[-*+•]\s*/, '');
}

export function parseMemoBlock(memo, tag) {
    const source = String(memo || '');
    const escaped = String(tag).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = source.match(new RegExp(`\\[${escaped}\\]\\s*([\\s\\S]*?)\\s*\\[\\/${escaped}\\]`, 'i'));
    return match ? match[1].trim() : '';
}

function parseNameClass(header) {
    const cleaned = stripBullet(header).replace(/\s*:\s*[\d?/]+\s*HP.*$/i, '').trim();
    const match = cleaned.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
    if (match) return { name: cleanText(match[1]), classLabel: cleanText(match[2]) };
    return { name: cleanText(cleaned), classLabel: '' };
}

function parseAttributes(lines) {
    const attrLine = findLine(lines, /^Attr:/i);
    const stats = { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 };
    const mods = { str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0 };
    if (attrLine) {
        const source = attrLine.replace(/^Attr:\s*/i, '');
        const regex = /\b(STR|DEX|CON|INT|WIS|CHA)\s+(\d{1,2})(?:\s*\(([+-]?\d+)\))?/gi;
        let match;
        while ((match = regex.exec(source))) {
            const key = match[1].toLowerCase();
            const score = clampInt(match[2], 1, 30) || 10;
            const mod = match[3] != null
                ? clampInt(match[3], -10, 20)
                : Math.floor((score - 10) / 2);
            stats[key] = score;
            mods[key] = mod;
        }
    }
    return {
        ...stats,
        strMod: mods.str,
        dexMod: mods.dex,
        conMod: mods.con,
        intMod: mods.int,
        wisMod: mods.wis,
        chaMod: mods.cha,
    };
}

function parseDice(text) {
    const match = String(text || '').match(/(\d+d\d+(?:\s*[+-]\s*\d+)?)/i);
    return match ? match[1].replace(/\s+/g, '') : '';
}

/**
 * Read an explicit range from ability text. Bare "N cells" phrases are common
 * range notation in the tracker memo; radius context is excluded so an AoE
 * template does not turn its radius into range.
 * @param {string} text
 * @returns {number|null}
 */
function parseExplicitRange(text) {
    const source = String(text || '');
    const explicit = source.match(/\brange\s*(?:of|:)?\s*(\d+)\s*(?:(ft|feet|foot)\b)?/i)
        || source.match(/\b(\d+)\s*(?:(ft|feet|foot)\b)?\s*[-\s]?(?:cell|square|tile|space)s?\s+(?:range|reach)\b/i);
    if (explicit) {
        const value = Math.round(Number(explicit[1]));
        return Math.max(1, Math.min(24, explicit[2] ? Math.ceil(value / 5) : value));
    }

    for (const match of source.matchAll(/\b(\d+)\s*[-\s]?(?:cell|square|tile|space)s?\b/gi)) {
        const before = source.slice(Math.max(0, match.index - 28), match.index).toLowerCase();
        const after = source.slice(match.index + match[0].length, match.index + match[0].length + 24).toLowerCase();
        if (/\bradius\b/i.test(after)) continue;
        if (/\b(?:radius|burst|aura|area|aoe|within|all|every|each|in)\s*$/.test(before)) continue;
        return Math.max(1, Math.min(24, Math.round(Number(match[1]))));
    }

    const feet = source.match(/\b(\d+)\s*(?:ft|feet|foot)\b(?!\s*radius)/i);
    if (feet) return Math.max(1, Math.min(24, Math.ceil(Number(feet[1]) / 5)));
    return null;
}

function buildSkillFromName(name, description, options = {}) {
    const cleanedName = cleanText(name).slice(0, 80);
    if (!cleanedName || cleanedName.length < 2) return null;
    if (/^(level|cantrips?|spells?|abilities)$/i.test(cleanedName)) return null;
    if (/^(?:none|none declared|no abilities|no spells|n\/a|unknown|—|-)$/i.test(cleanedName)) return null;
    const classifier = options.classifier || DEFAULT_LOADOUT_CLASSIFIER_CONFIG;
    const definition = options.definition && typeof options.definition === 'object' ? options.definition : null;
    const text = `${cleanedName} ${description || ''}`;
    const definitionAuthoritative = !!definition && (
        (Array.isArray(definition.effectTemplate) && definition.effectTemplate.length > 0)
        || definition.locked === true
        || definition.status === 'resolved'
        || ['config', 'manual', 'resolver', 'architect', 'lorebook', 'ai', 'ai-intent'].includes(String(definition.source || '').toLowerCase())
        || ['ai', 'manual', 'explicit', 'definition'].includes(String(definition.intentSource || '').toLowerCase())
    );
    const intentInfo = classifySkillIntent(cleanedName, description, {
        config: classifier,
        type: options.type || (options.spell === true ? 'spell' : definition?.type),
        passive: options.passive === true,
        utility: options.utility === true,
        noncombat: options.noncombat === true,
        intent: options.intent,
        definition,
        definitionAuthoritative,
    });
    let intent = intentInfo.intent;
    let passive = intent === 'passive';
    let utility = intent === 'utility';
    let noncombat = intent === 'noncombat';
    let intentSource = intentInfo.confidence === 'explicit' ? 'explicit'
        : intentInfo.confidence === 'definition' ? 'definition'
            : intentInfo.confidence === 'resolved' ? 'resolved'
                : intentInfo.confidence === 'fallback' ? 'fallback' : 'pattern';
    if (intent === 'unknown') {
        // Ambiguous skills wait for the AI intent classifier. Until then they
        // are safe utility specials, never attacks. Keep the `unknown` marker
        // so the async pass can see them.
        utility = true;
        intentSource = 'fallback';
    }
    if (definitionAuthoritative && Array.isArray(definition?.effectTemplate) && definition.effectTemplate.length && !noncombat && !passive && !utility) {
        intent = 'special';
        passive = false;
        utility = false;
        intentSource = 'resolved';
    }

    const willProfile = detectWillpowerProfile(cleanedName, description, classifier);
    let resource = normalizeWillpowerResource(options.resource ?? definition?.resource, 'hp');
    let willpowerDamage = String(definition?.willpowerDamage || '');
    let willpowerOutcome = normalizeWillpowerOutcome(options.willpowerOutcome ?? definition?.willpowerOutcome ?? 'defeat', 'defeat');
    let kind = intentInfo.kind || (intent === 'attack' ? 'attack' : intent === 'heal' ? 'heal' : intent === 'buff' ? 'buff' : 'special');
    let damage = '';
    let heal = '';

    if (passive) {
        kind = 'special';
        resource = 'hp';
        damage = '';
        willpowerDamage = '';
        willpowerOutcome = 'defeat';
        heal = '';
    } else if (noncombat || utility) {
        kind = 'special';
        resource = 'hp';
        damage = '';
        willpowerDamage = '';
        willpowerOutcome = 'defeat';
        heal = '';
    } else {
        const complex = matchesAnyWord(text, classifier?.complexKeywords || classifier?.willpower?.complexKeywords || []);
        damage = String(options.damage ?? definition?.damage ?? (kind === 'attack' ? (parseDice(description) || options.defaultDamage || '') : ''));
        heal = String(options.heal ?? definition?.heal ?? (kind === 'heal' ? (parseDice(description) || '1d8+2') : ''));
        if (willProfile.explicit) {
            resource = willProfile.resource;
            willpowerOutcome = willProfile.willpowerOutcome !== 'defeat'
                ? willProfile.willpowerOutcome
                : parseWillpowerOutcomeText(text, classifier);
            if (willProfile.heal) {
                kind = 'heal';
                heal = willProfile.damage || heal || parseDice(description) || '1d6';
                damage = '';
                willpowerDamage = '';
            } else {
                const keepIntentKind = intent === 'special' || intent === 'buff';
                if (!keepIntentKind && kind !== 'heal') kind = complex ? 'special' : 'attack';
                if (willProfile.resource === 'both') {
                    damage = willProfile.damage || damage;
                    willpowerDamage = willProfile.willpowerDamage || willpowerDamage || damage || '1d6';
                } else {
                    damage = willProfile.damage || damage || parseDice(description) || '1d6';
                    willpowerDamage = '';
                }
            }
        } else if (resource === 'willpower' || resource === 'both') {
            if (willpowerOutcome === 'defeat') {
                willpowerOutcome = parseWillpowerOutcomeText(text, classifier);
            }
            if (resource === 'both') {
                if (!willpowerDamage) willpowerDamage = damage || '1d6';
            } else {
                if (!damage) damage = parseDice(description) || '1d6';
            }
        }
        if (resource === 'willpower' && kind === 'attack' && !damage) damage = '1d6';
        if (resource === 'both' && !willpowerDamage) willpowerDamage = damage || '1d6';
    }

    const ranged = isRangedAbility(cleanedName, description, classifier) || options.ranged === true;
    const area = options.area !== undefined
        ? options.area
        : (definition?.area !== undefined ? definition.area : parseAreaKeywords(cleanedName, description, classifier));
    const explicitRange = options.range != null
        ? clampInt(options.range, 0, 24)
        : (definition?.range != null ? clampInt(definition.range, 0, 24) : parseExplicitRange(`${cleanedName} ${description}`));
    const buff = kind === 'buff'
        ? {
            acBonus: Number(options.acBonus ?? definition?.acBonus) || buffModifiers(cleanedName, description, classifier).acBonus,
            attackBonus: Number(options.attackBonus ?? definition?.attackBonus) || buffModifiers(cleanedName, description, classifier).attackBonus,
            rounds: clampInt(options.rounds ?? definition?.rounds ?? buffModifiers(cleanedName, description, classifier).rounds, 1, 20) || 2,
        }
        : { acBonus: 0, attackBonus: 0, rounds: 2 };
    let range;
    if (area && area.origin === 'self') {
        range = 0;
    } else if (explicitRange != null) {
        range = explicitRange;
    } else if (kind === 'attack') {
        range = ranged ? 6 : 1;
    } else if (kind === 'special') {
        range = 6;
    } else {
        range = area ? 6 : (ranged ? 6 : 0);
    }
    const usage = options.usage && typeof options.usage === 'object'
        ? options.usage
        : parseUsageState(description, {
            fallbackMax: options.defaultUses == null
                ? (definition?.maxUses == null ? null : definition.maxUses)
                : options.defaultUses,
            fallbackUnlimited: passive
                ? true
                : (options.defaultUses == null
                    ? definition?.unlimited === true
                    : false),
        });
    const unlimited = passive ? true : usage.unlimited === true;
    return {
        id: `skill-${cleanedName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)}`,
        name: cleanedName,
        description: cleanText(description).slice(0, 400),
        kind,
        intent,
        intentSource,
        resource,
        target: String(options.target || definition?.target || (kind === 'attack' ? 'enemy' : kind === 'special' ? 'any' : 'ally')).toLowerCase(),
        range,
        area: area || null,
        damage,
        willpowerDamage,
        willpowerOutcome,
        heal,
        acBonus: buff.acBonus,
        attackBonus: buff.attackBonus,
        damageBonus: Number(options.damageBonus ?? definition?.damageBonus) || 0,
        damageReduction: Math.max(0, Number(options.damageReduction ?? definition?.damageReduction) || 0),
        scale: normalizeCombatScale(options.scale ?? definition?.scale),
        condition: normalizeCombatCondition(options.condition ?? definition?.condition),
        bonusAction: options.bonusAction ?? definition?.bonusAction ?? isBonusAction(description, classifier),
        rounds: buff.rounds,
        save: String(options.save ?? definition?.save ?? definition?.check?.save ?? '').toLowerCase(),
        spell: options.spell === true || definition?.spell === true,
        slotLevel: Number.isFinite(Number(options.slotLevel)) ? Number(options.slotLevel) : null,
        slotKey: String(options.slotKey || ''),
        unlimited,
        maxUses: unlimited ? 0 : Math.max(0, Number(usage.max) || 0),
        uses: unlimited ? 0 : Math.max(0, Math.min(Number(usage.max) || 0, Number(usage.current) || 0)),
        utility,
        noncombat,
        passive,
        trigger: passive
            ? normalizePassiveTrigger(options.trigger ?? definition?.trigger)
            : null,
        effectTemplate: Array.isArray(definition?.effectTemplate)
            ? JSON.parse(JSON.stringify(definition.effectTemplate))
            : null,
        registryId: String(definition?.registryId || ''),
        registryStatus: String(definition?.status || ''),
        source: String(definition?.source || ''),
    };
}

function parseAbilities(lines, existingNames = new Set(), options = {}) {
    const classifier = options.classifier || DEFAULT_LOADOUT_CLASSIFIER_CONFIG;
    const compendium = options.spellCompendium || null;
    const line = findLine(lines, /^Abilities:/i);
    if (!line) return [];
    const source = line.replace(/^Abilities:\s*/i, '');
    const skills = [];
    let match;
    ABILITY_RX.lastIndex = 0;
    while ((match = ABILITY_RX.exec(source))) {
        const definition = getSpellDefinition(compendium, match[1]);
        const skill = buildSkillFromName(match[1], match[2], { classifier, definition });
        if (skill && !existingNames.has(skill.name.toLowerCase())) {
            skills.push(skill);
            existingNames.add(skill.name.toLowerCase());
        }
        if (skills.length >= 5) break;
    }
    if (!skills.length) {
        // Fallback for comma-separated abilities without parenthetical descriptions.
        for (const part of source.split(/[|;]/).map(cleanText).filter(Boolean).slice(0, 4)) {
            const definition = getSpellDefinition(compendium, part);
            const skill = buildSkillFromName(part, '', { classifier, definition });
            if (skill && !existingNames.has(skill.name.toLowerCase())) {
                skills.push(skill);
                existingNames.add(skill.name.toLowerCase());
            }
        }
    }
    return skills;
}

function parseSpellLines(lines, existingNames = new Set(), maxSkills = 6, options = {}) {
    const classifier = options.classifier || DEFAULT_LOADOUT_CLASSIFIER_CONFIG;
    const compendium = options.spellCompendium || null;
    const skills = [];
    for (const rawLine of lines || []) {
        let line = stripBullet(String(rawLine || '')).trim();
        if (!line) continue;
        line = line.replace(/^Spells:\s*/i, '');
        if (!/^(Cantrips:|Level\s+\d+)/i.test(line)) continue;
        const isCantrip = /^Cantrips:/i.test(line);
        const levelMatch = line.match(/^Level\s+(\d+)\b/i);
        const level = isCantrip ? 0 : (levelMatch ? Number(levelMatch[1]) : 1);
        const usageMatch = line.match(/\(([^)]*)\)/);
        const usage = usageMatch ? usageMatch[1] : '';
        const usageState = isCantrip
            ? { current: null, max: null, unlimited: true }
            : parseUsageState(usage, { fallbackMax: 2 });
        const slotKey = isCantrip ? '' : `spell-${level}`;
        const namesPart = line.replace(/^[^:]*:\s*/, '').replace(/\([^)]*\)/g, '');
        const names = namesPart.split(/[,;]/).map(cleanText).filter(Boolean);
        for (const name of names) {
            if (/^(level|cantrips?|spells?|prepared|unprepared|known|memorized|memorised|none|none declared|no spells|n\/a|unknown)$/i.test(name)) continue;
            const definition = getSpellDefinition(compendium, name);
            const description = definition?.description
                || (usage ? `${isCantrip ? 'Cantrip' : 'Spell'} (${usage})` : (isCantrip ? 'Cantrip' : 'Spell'));
            const skill = buildSkillFromName(name, description, {
                classifier,
                definition,
                ranged: true,
                defaultDamage: isCantrip ? '1d10' : '2d6',
                usage: usageState,
                slotLevel: isCantrip ? 0 : level,
                slotKey,
                spell: true,
            });
            if (skill && skill.slotLevel > 0) {
                skill.slotKey = slotKey;
            }
            if (skill && !existingNames.has(skill.name.toLowerCase())) {
                skills.push(skill);
                existingNames.add(skill.name.toLowerCase());
            }
            if (skills.length >= maxSkills) break;
        }
        if (skills.length >= maxSkills) break;
    }
    return skills;
}

function parseSpells(lines, existingNames = new Set(), options = {}) {
    return parseSpellLines(lines, existingNames, 6, options);
}

function parseStandaloneAbilities(memo, existingNames = new Set(), options = {}) {
    const classifier = options.classifier || DEFAULT_LOADOUT_CLASSIFIER_CONFIG;
    const compendium = options.spellCompendium || null;
    const content = parseMemoBlock(memo, 'ABILITIES');
    if (!content) return [];
    const skills = [];
    for (const rawLine of content.split(/\r?\n/)) {
        const line = stripBullet(rawLine).trim();
        if (!line) continue;
        const match = line.match(/^(.+?)\s*\((.*)\)\s*$/);
        const name = match ? match[1] : line;
        const description = match ? match[2] : '';
        const definition = getSpellDefinition(compendium, name);
        const skill = buildSkillFromName(name, description, { classifier, definition });
        if (skill && !existingNames.has(skill.name.toLowerCase())) {
            skills.push(skill);
            existingNames.add(skill.name.toLowerCase());
        }
        if (skills.length >= 8) break;
    }
    return skills;
}

function parseStandaloneSpells(memo, existingNames = new Set(), options = {}) {
    const content = parseMemoBlock(memo, 'SPELLS');
    if (!content) return [];
    return parseSpellLines(content.split(/\r?\n/), existingNames, 8, options);
}

function parseGear(lines) {
    const gearLine = findLine(lines, /^(Gear|Att\/def):/i);
    const source = gearLine.replace(/^(Gear|Att\/def):\s*/i, '');
    const entries = [];
    const regex = /([^|]+?)\s*\(([^)]*)\)/g;
    let match;
    while ((match = regex.exec(source))) {
        const rawName = cleanText(match[1]).replace(/^Att\/def:\s*/i, '');
        const name = rawName;
        const description = cleanText(match[2]);
        if (!name) continue;
        const armorBonus = description.match(/([+-]\d+)\s*AC\b/i);
        const damage = parseDice(description);
        entries.push({
            name,
            description,
            damage,
            armorBonus: armorBonus ? clampInt(armorBonus[1], 0, 20) : 0,
            ranged: /(bow|crossbow|sling|dart|javelin|thrown|firearm|pistol|rifle|gun|wand|staff)/i.test(`${name} ${description}`),
        });
    }
    const weapons = entries.filter(entry => entry.damage);
    const armor = entries.filter(entry => entry.armorBonus > 0);
    return {
        entries,
        weapons,
        armorBonus: armor.reduce((sum, entry) => sum + entry.armorBonus, 0),
        armorName: armor[0]?.name || '',
    };
}

function parseBonusSequence(raw) {
    const matches = String(raw || '').match(/[+-]\d+/g);
    if (!matches || !matches.length) return [];
    return matches.slice(0, 3).map(val => clampInt(val, -10, 30));
}

function stripAbilityModFromDamage(damageExpr) {
    const match = String(damageExpr || '').trim().match(/^(\d+d\d+)/i);
    return match ? match[1] : String(damageExpr || '1d6').trim();
}

export function buildAttackSchedule({
    bonuses = [],
    attackBonus = 3,
    damage = '1d6',
    damageType = '',
    dualWielding = false,
    apr = null,
    bab = null,
} = {}) {
    const cleanBonuses = Array.isArray(bonuses) && bonuses.length
        ? bonuses.slice(0, 3).map(v => clampInt(v, -10, 30))
        : [clampInt(attackBonus, -10, 30)];

    if (cleanBonuses.length === 1) {
        const requestedApr = clampIntOr(apr, 0, 0, 3);
        const primary = cleanBonuses[0];
        const hasExtraFromBab = (bab != null ? bab >= 8 : false) || requestedApr >= 2;
        if (hasExtraFromBab) cleanBonuses.push(clampInt(primary - 5, -10, 30));
        if ((dualWielding && cleanBonuses.length < 3) || requestedApr >= 3) {
            cleanBonuses.push(clampInt(primary - 5, -10, 30));
        }
    }

    const capped = cleanBonuses.slice(0, 3);
    const hasOffhand = capped.length === 3 || (dualWielding && capped.length === 2);
    return capped.map((bonus, idx) => {
        const isOffhand = hasOffhand && idx === capped.length - 1;
        return {
            bonus,
            damage: isOffhand ? stripAbilityModFromDamage(damage) : String(damage || '1d6'),
            damageType: String(damageType || ''),
            offhand: isOffhand,
        };
    });
}

function parseCombatLine(lines) {
    const relevantLines = (lines || []).filter(line =>
        /^(?:Combat|Att\/def|Attack|AC|Total\s*AC|Base\s*AC|Damage|Spell\s*(?:Atk|Attack|Save\s*DC|DC))\s*:/i.test(String(line || '').trim()),
    );
    const combatLine = relevantLines.join(' | ');
    if (!combatLine) return {};
    const babMatch = combatLine.match(/BAB:\s*([+-]?\d+)/i);
    const meleeMatch = combatLine.match(/Melee\b[^:|]*:\s*([+-]?\d+(?:\s*\/\s*[+-]\d+)*)/i);
    const rangedMatch = combatLine.match(/Ranged\b[^:|]*:\s*([+-]?\d+(?:\s*\/\s*[+-]\d+)*)/i);
    const totalAcMatch = combatLine.match(/Total AC:\s*(\d+)/i);
    const baseAcMatch = combatLine.match(/Base AC:\s*(\d+)/i);
    const acMatch = combatLine.match(/\bAC:\s*(\d+)/i);
    const spellAtkMatch = combatLine.match(/Spell\s*(?:Atk|Attack)\s*:?\s*([+-]?\d+)/i);
    const spellDcMatch = combatLine.match(/Spell\s*(?:Save\s*)?DC\s*:?\s*(\d+)/i);
    const attackMatch = combatLine.match(/(?:Att\/def|Att|Attack)[^|]*?([+-]\d+(?:\s*\/\s*[+-]\d+)*)\s*\/\s*(\d+d\d+(?:\s*[+-]\s*\d+)?)(?:\s+([A-Za-z]+))?/i);
    const standaloneAttackMatch = !attackMatch
        ? combatLine.match(/(?:^|\|\s*)Attack\s*:\s*([+-]\d+(?:\s*\/\s*[+-]\d+)*)(?:\s*\(([^)]+)\))?/i)
        : null;
    const weaponNameMatch = combatLine.match(/(?:^Att\/def:\s*(?:Spell\s*Atk[^|]*\|\s*)?(?:Spell\s*DC[^|]*\|\s*)?)([^|(:]{2,50}?)\s*\(/i);
    const damageMatch = combatLine.match(/(\d+d\d+(?:\s*[+-]\s*\d+)?)/i);
    const meleeBonuses = meleeMatch ? parseBonusSequence(meleeMatch[1]) : [];
    const rangedBonuses = rangedMatch ? parseBonusSequence(rangedMatch[1]) : [];
    const attackBonuses = attackMatch
        ? parseBonusSequence(attackMatch[1])
        : (standaloneAttackMatch ? parseBonusSequence(standaloneAttackMatch[1]) : []);
    const aprMatch = combatLine.match(/\b([1-3])\s*attacks?\b/i);
    const dualHint = /\b(twin|dual|two[- ]?weapon|offhand)\b/i.test(combatLine);
    let weaponName = weaponNameMatch && !/^(?:BAB|Combat|Melee|Ranged|Spell|Base|Total|Armor|Attack)$/i.test(cleanText(weaponNameMatch[1]))
        ? cleanText(weaponNameMatch[1])
        : '';
    if (!weaponName && standaloneAttackMatch?.[2]) {
        const firstPart = cleanText(standaloneAttackMatch[2].split(',')[0] || '');
        if (firstPart && !/\d+d\d+/i.test(firstPart)) weaponName = firstPart;
    }
    const inlineTypeMatch = (standaloneAttackMatch?.[2] || combatLine).match(
        /\b(slashing|piercing|bludgeoning|fire|cold|acid|lightning|necrotic|radiant|force|psychic|poison|thunder|arts)\b/i,
    );
    const damageType = attackMatch?.[3] && KNOWN_DAMAGE_TYPES.includes(attackMatch[3].toLowerCase())
        ? attackMatch[3]
        : (inlineTypeMatch ? inlineTypeMatch[1] : '');
    return {
        bab: babMatch ? clampInt(babMatch[1], -10, 30) : null,
        melee: meleeBonuses.length ? meleeBonuses[0] : null,
        ranged: rangedBonuses.length ? rangedBonuses[0] : null,
        meleeBonuses,
        rangedBonuses,
        attackBonuses,
        apr: aprMatch ? clampInt(aprMatch[1], 1, 3) : null,
        dualWielding: dualHint,
        weaponName,
        totalAc: totalAcMatch ? clampInt(totalAcMatch[1], 1, 40) : null,
        baseAc: baseAcMatch ? clampInt(baseAcMatch[1], 1, 40) : null,
        ac: acMatch ? clampInt(acMatch[1], 1, 40) : null,
        attack: attackBonuses.length ? attackBonuses[0] : null,
        spellAttack: spellAtkMatch ? clampInt(spellAtkMatch[1], -10, 30) : null,
        spellSaveDC: spellDcMatch ? clampInt(spellDcMatch[1], 1, 40) : null,
        damage: attackMatch ? cleanText(attackMatch[2]) : (damageMatch ? cleanText(damageMatch[1]) : ''),
        damageType,
    };
}

function inferLevel(lines, maxHp, options = {}) {
    const overrideSource = options.levelOverride;
    const override = overrideSource == null || String(overrideSource).trim() === '' ? NaN : Number(overrideSource);
    if (Number.isFinite(override)) return clampInt(override, 1, 30) || 1;
    const levelLine = findLine(lines, /^(Level|HD):/i);
    if (levelLine) {
        const level = levelLine.match(/Level\s*(\d{1,2})/i);
        if (level) return clampInt(level[1], 1, 30);
        const hd = levelLine.match(/d\d+\s*\(\s*(\d+)\s*\/\s*(\d+)\s*\)/i);
        if (hd) return clampInt(hd[2], 1, 30);
    }
    const fallbackSource = options.fallbackLevel;
    const fallback = fallbackSource == null || String(fallbackSource).trim() === '' ? NaN : Number(fallbackSource);
    if (Number.isFinite(fallback)) return clampInt(fallback, 1, 30) || 1;
    return Math.max(1, Math.min(20, Math.ceil(maxHp / 12)));
}

/**
 * Read the player character's displayed level from the [XP] block. Supports
 * both the legacy `Level: N | XP: a/b` form and the newer
 * `Total: a / b XP (Level N)` form.
 * @param {string} memo
 * @returns {number|null}
 */
export function parseXpLevel(memo) {
    const content = parseMemoBlock(memo, 'XP');
    if (!content) return null;
    const modern = content.match(/\(Level\s*(\d+)\)/i);
    const legacy = content.match(/\bLevel\s*:\s*(\d+)\b/i);
    const loose = content.match(/\bLevel\s+(\d+)\b/i);
    return clampInt(modern?.[1] || legacy?.[1] || loose?.[1], 1, 30, null);
}

/**
 * Parse one stat sheet (character, party member, enemy, or ally).
 * @param {string} name
 * @param {string} classLabel
 * @param {string[]} lines
 * @param {'player'|'enemy'|'ally'} side
 * @param {{ fallbackName?: string, defaultSpeed?: number }} [options]
 * @returns {object|null}
 */
export function parseStatSheet(name, classLabel, lines, side, options = {}) {
    const classifier = options.classifier || DEFAULT_LOADOUT_CLASSIFIER_CONFIG;
    const sourceLines = (lines || []).map(line => String(line || '').trim()).filter(Boolean);
    if (!sourceLines.length) return null;
    const joined = sourceLines.join('\n');
    const hpLine = sourceLines.find(line => /HP\b/i.test(line) && HP_HEADER_RX.test(stripBullet(line))) || '';
    const hpMatch = hpLine.match(HP_HEADER_RX);
    const standaloneHpLine = !hpMatch
        ? sourceLines.find(line => /^\s*(?:[-*+•]\s*)?HP\s*:\s*([+-]?[\d,]+)(?:\s*\/\s*([\d,]+))?/i.test(line)) || ''
        : '';
    const standaloneHpMatch = standaloneHpLine
        ? standaloneHpLine.match(/^\s*(?:[-*+•]\s*)?HP\s*:\s*([+-]?[\d,]+)(?:\s*\/\s*([\d,]+))?/i)
        : null;
    const currentHp = hpMatch
        ? parseNumber(hpMatch[2], 10)
        : (standaloneHpMatch ? parseNumber(standaloneHpMatch[1], 10) : 10);
    const maxHp = hpMatch
        ? parseNumber(hpMatch[3], currentHp || 10)
        : (standaloneHpMatch ? parseNumber(standaloneHpMatch[2], currentHp || 10) : Math.max(10, currentHp));
    const statusLine = findLine(sourceLines, /^\s*(?:[-*+•]\s*)?Status\s*:/i);
    const statusText = sourceLines.join('\n');
    const fled = sourceLines.some(line => isFledCombatantStatusLine(line));
    const willpowerBroken = /\bWillpower\s+broken\b/i.test(statusText);
    const defeated = sourceLines.some(line => isResolvedCombatantStatusLine(line))
        || (/\b(dead|defeated|unconscious|dying)\b/i.test(statusText) && currentHp <= 0)
        || (side === 'player' && sourceLines.some(line => isUnableToFightStatusLine(stripBullet(line))));
    if (defeated && side !== 'player') return null;

    const stats = parseAttributes(sourceLines);
    const combat = parseCombatLine(sourceLines);
    const gear = parseGear(sourceLines);
    const rangedWeapon = gear.weapons.find(weapon => weapon.ranged);
    const anyWeapon = rangedWeapon || gear.weapons[0] || null;
    const preferRanged = !!rangedWeapon && (combat.ranged == null || combat.melee == null || (combat.ranged || -99) >= (combat.melee || -99));
    const attackRange = preferRanged ? 6 : 1;
    const listedAttack = preferRanged ? combat.ranged : combat.melee;
    const listedBonuses = preferRanged
        ? (combat.rangedBonuses?.length ? combat.rangedBonuses : combat.attackBonuses)
        : (combat.meleeBonuses?.length ? combat.meleeBonuses : combat.attackBonuses);
    const abilityMod = preferRanged ? stats.dexMod : stats.strMod;
    const attackBonus = listedAttack != null
        ? listedAttack
        : combat.attack != null
            ? combat.attack
            : (combat.bab != null ? combat.bab + abilityMod + 2 : 3 + abilityMod);
    const ac = combat.totalAc
        ?? combat.ac
        ?? (combat.baseAc != null ? combat.baseAc + gear.armorBonus : 10 + stats.dexMod + gear.armorBonus);
    const damage = anyWeapon?.damage || combat.damage || `1d6${abilityMod >= 0 ? `+${abilityMod}` : abilityMod}`;
    const damageType = anyWeapon?.description?.match(/\b(slashing|piercing|bludgeoning|fire|cold|acid|lightning|necrotic|radiant|force|psychic|poison|thunder|arts)\b/i)?.[1]
        || combat.damageType
        || '';
    const weaponName = anyWeapon?.name || combat.weaponName || '';
    const level = inferLevel(sourceLines, maxHp || currentHp, {
        levelOverride: options.levelOverride,
        fallbackLevel: options.fallbackLevel,
    });
    const statuses = parseStatusConditions(statusLine);
    const maxHpSafe = Math.max(1, maxHp || currentHp || 10);
    const saves = parseSaves(sourceLines, stats);
    const willpowerSave = parseWillpowerSave(sourceLines) || saves.will;
    const explicitWillpower = parseWillpowerLine(sourceLines);
    const maxWillpower = explicitWillpower
        ? explicitWillpower.max
        : deriveMaxWillpower(maxHpSafe, stats.wisMod, willpowerSave, options.willpowerMaxPercent);
    const willpower = explicitWillpower
        ? Math.min(explicitWillpower.current, maxWillpower)
        : maxWillpower;
    const attackLine = findLine(sourceLines, /^(Att\/def|Combat):/i);
    const attackResource = /\[(?:HP\s*\+\s*)?Will(?:power)?\]/i.test(attackLine)
        ? (/\[HP\s*\+\s*Will(?:power)?\]/i.test(attackLine) ? 'both' : 'willpower')
        : (/\bWill(?:power)?\s+damage\b/i.test(attackLine) ? 'willpower' : 'hp');
    const attackWillpowerOutcome = attackResource === 'hp'
        ? 'defeat'
        : parseWillpowerOutcomeText(attackLine, classifier);

    const skillNames = new Set();
    const skills = [
        ...parseAbilities(sourceLines, skillNames, { classifier, spellCompendium: options.spellCompendium }),
        ...parseSpells(sourceLines, skillNames, { classifier, spellCompendium: options.spellCompendium }),
    ].slice(0, 8);
    const spellSlots = buildSpellSlots(skills);

    const traits = findLine(sourceLines, /^Traits:/i);
    const otherLine = findLine(sourceLines, /^Other:/i);
    const tierLine = findLine(sourceLines, /^Tier:/i);
    const notes = [traits, otherLine, statusLine].filter(Boolean).join(' ').slice(0, 400);
    const affinities = parseDamageAffinities(sourceLines);
    const dualWielding = combat.dualWielding || /\bdual[- ]?wield/i.test(`${otherLine} ${traits}`);
    const attacks = buildAttackSchedule({
        bonuses: listedBonuses,
        attackBonus: clampInt(attackBonus, -10, 30),
        damage,
        damageType,
        dualWielding,
        apr: combat.apr,
        bab: combat.bab,
    });
    const parsedTier = normalizeEnemyTier(tierLine.replace(/^Tier:\s*/i, ''))
        || normalizeEnemyTier(otherLine)
        || normalizeEnemyTier(classLabel)
        || (side === 'enemy' ? inferEnemyTierFromStats({ maxHp: maxHpSafe, attackBonus }) : '');
    const isBoss = side === 'enemy' && (parsedTier === 'boss' || parsedTier === 'legendary');
    const isCaster = combat.spellAttack != null || combat.spellSaveDC != null
        || /\b(wizard|sorcerer|warlock|cleric|druid|bard|mage|priest|shaman|oracle|caster|acolyte)\b/i.test(`${classLabel} ${otherLine}`);
    const defaultRow = (attackRange > 1 || (isCaster && maxHpSafe < 45)) ? 'back' : 'front';

    return {
        name: cleanText(name || options.fallbackName || classLabel || 'Combatant').slice(0, 80),
        classLabel: cleanText(classLabel).slice(0, 80),
        side,
        tier: parsedTier,
        isBoss,
        row: defaultRow,
        maxHp: maxHpSafe,
        hp: Math.max(0, Math.min(maxHpSafe, currentHp)),
        willpower,
        maxWillpower,
        saves,
        willpowerSave,
        willpowerImmune: maxWillpower === 0,
        resistances: affinities.resistances,
        vulnerabilities: affinities.vulnerabilities,
        immunities: affinities.immunities,
        attackResource,
        willpowerDamage: attackResource === 'both' ? damage : '',
        attackWillpowerOutcome,
        spellAttackBonus: combat.spellAttack,
        spellSaveDC: combat.spellSaveDC,
        ac: clampInt(ac, 1, 40) || 12,
        attackBonus: clampInt(attackBonus, -10, 30),
        attackRange,
        weaponName,
        attacks,
        apr: attacks.length,
        damage,
        damageType,
        initiativeBonus: stats.dexMod,
        speed: options.defaultSpeed,
        stats,
        skills,
        spellSlots,
        items: [],
        statuses,
        inventory: gear.entries.map(entry => ({
            name: entry.name,
            description: entry.description,
            equipped: true,
            section: 'gear',
            rarity: '',
            quantity: 1,
        })).filter(entry => entry.name),
        level,
        notes,
        source: 'memo',
        _defeated: defeated,
        _fled: fled,
        _willpowerBroken: willpowerBroken,
        _joined: joined,
    };
}

function splitPartyEntries(content) {
    const lines = String(content || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const entries = [];
    let current = null;
    for (const line of lines) {
        const cleaned = stripBullet(line);
        const header = cleaned.match(HP_HEADER_RX);
        if (header) {
            current = { name: header[1].trim(), lines: [cleaned] };
            entries.push(current);
        } else if (current) {
            current.lines.push(line);
        } else if (lines.length && entries.length === 0) {
            // Stat sheet without an HP header — keep it as one entity.
            current = { name: '', lines: [line] };
            entries.push(current);
        }
    }
    return entries;
}

/**
 * @param {string} memo
 * @param {{ name1?: string, chat?: object[] }} [ctx]
 * @returns {object[]}
 */
export function parsePlayerUnits(memo, ctx = {}, options = {}) {
    const classifier = options.classifier || DEFAULT_LOADOUT_CLASSIFIER_CONFIG;
    const willpowerMaxPercent = options.willpowerMaxPercent;
    const xpLevel = parseXpLevel(memo);
    const units = [];
    const characterContent = parseMemoBlock(memo, 'CHARACTER');
    if (characterContent) {
        const entries = splitPartyEntries(characterContent);
        for (const entry of entries) {
            const header = entry.lines[0] || '';
            const parsed = parseNameClass(header);
            const fallbackName = ctx.name1 || 'Player';
            const rawName = String(parsed.name || fallbackName).replace(/\{\{user\}\}/gi, fallbackName);
            const unit = parseStatSheet(rawName || fallbackName, parsed.classLabel, entry.lines, 'player', {
                classifier,
                willpowerMaxPercent,
                spellCompendium: options.spellCompendium,
                levelOverride: xpLevel,
            });
            if (unit && unit.hp > 0 && !unit._defeated && !unit._fled && !unit._willpowerBroken) {
                unit.isPlayerCharacter = true;
                units.push(unit);
            }
        }
    }

    const partyContent = parseMemoBlock(memo, 'PARTY');
    if (partyContent) {
        for (const entry of splitPartyEntries(partyContent)) {
            const parsed = parseNameClass(entry.lines[0] || '');
            if (!parsed.name) continue;
            const unit = parseStatSheet(parsed.name, parsed.classLabel, entry.lines, 'player', {
                classifier,
                willpowerMaxPercent,
                spellCompendium: options.spellCompendium,
            });
            if (unit && unit.hp > 0 && !unit._defeated && !unit._fled && !unit._willpowerBroken) {
                unit.isPlayerCharacter = false;
                units.push(unit);
            }
        }
    }

    // De-duplicate by name; CHARACTER wins.
    const seen = new Set();
    return units.filter(unit => {
        const key = unit.name.toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/**
 * @param {string} memo
 * @returns {{ enemies: object[], allies: object[] }}
 */
export function parseCombatUnits(memo, options = {}) {
    const classifier = options.classifier || DEFAULT_LOADOUT_CLASSIFIER_CONFIG;
    const willpowerMaxPercent = options.willpowerMaxPercent;
    const content = parseMemoBlock(memo, 'COMBAT');
    if (!content || /^END_COMBAT$/i.test(content.trim())) return { enemies: [], allies: [] };
    const entities = parseCombatants(content);
    const enemies = [];
    const allies = [];
    for (const entity of entities) {
        const side = entity.side === 'allies' ? 'ally' : 'enemy';
        const header = entity.lines[0] || '';
        const parsedHeader = header.match(HP_HEADER_RX);
        const rawName = parsedHeader ? parsedHeader[1].trim() : entity.name;
        const parsed = parseNameClass(rawName);
        const unit = parseStatSheet(parsed.name, parsed.classLabel, entity.lines, side, {
            classifier,
            willpowerMaxPercent,
            spellCompendium: options.spellCompendium,
        });
        if (!unit) continue;
        if (unit.hp <= 0 || unit._defeated || unit._fled || unit._willpowerBroken) continue;
        (side === 'ally' ? allies : enemies).push(unit);
    }
    return { enemies, allies };
}

/**
 * Parse the full inventory block into context entries plus usable items.
 * Gear is passed to the encounter agent as context; consumables/scrolls become
 * clickable items in the tactical board.
 * @param {string} memo
 * @returns {{ items: object[], inventory: object[] }}
 */
export function parseInventoryLoadout(memo, classifier = DEFAULT_LOADOUT_CLASSIFIER_CONFIG, options = {}) {
    const content = parseMemoBlock(memo, 'INVENTORY');
    const items = [];
    const inventory = [];
    if (!content) return { items, inventory };
    const itemRules = classifier?.items || DEFAULT_LOADOUT_CLASSIFIER_CONFIG.items;
    let section = 'other';
    const seen = new Set();
    for (const rawLine of content.split(/\r?\n/)) {
        let line = stripBullet(rawLine).trim();
        if (!line) continue;
        const sectionHeader = line.match(/^(Gear|Other Items)\s*:\s*(.*)$/i);
        if (sectionHeader) {
            section = /^Gear$/i.test(sectionHeader[1]) ? 'gear' : 'other';
            line = sectionHeader[2].trim();
            if (!line) continue;
        }
        const equipped = /\[E\]/i.test(line);
        const rarity = line.match(/\[(Common|Uncommon|Rare|Epic|Legendary|Artifact)\]/i)?.[1] || '';
        const parentheticals = [...line.matchAll(/\(([^)]*)\)/g)]
            .map(match => cleanText(match[1]))
            .filter(text => text && !/^~?\s*[\d,]+\s*GP$/i.test(text));
        const cleanedNamePart = cleanText(
            line
                .replace(/\[[^\]]*\]/g, '')
                .replace(/\([^)]*\)/g, '')
                .replace(/^[^A-Za-z0-9]+/, '')
                .replace(/\s+(?:x|×)\s*\d+.*$/i, '')
                .replace(/\s*[~–—-]\s*$/, ''),
        );
        const [baseName, ...commaRest] = cleanedNamePart.split(',');
        const name = cleanText(baseName).slice(0, 80);
        const description = cleanText(parentheticals.join('; ') || commaRest.join(', '));
        if (!name || /^\d+\s*(?:gp|sp|cp|pp|gold|credits?)\b/i.test(name)) continue;
        const qtyMatch = line.match(/\b(?:x|×)\s*(\d+)\b/i) || line.match(/\((\d+)\)/);
        const quantity = qtyMatch ? clampInt(qtyMatch[1], 1, 20) : 1;
        const key = name.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            inventory.push({ name, description, section, equipped, rarity, quantity });
        }
        const definition = getSpellDefinition(options.spellCompendium, name);
        if (definition?.noncombat === true || normalizeSkillIntent(definition?.intent) === 'noncombat') continue;
        const usable = definition
            ? ['heal', 'buff', 'special'].includes(definition.kind)
            : matchesAnyWord(name, itemRules.usableKeywords);
        if (!usable) continue;
        const willpowerHealing = matchesAnyWord(`${name} ${description}`, itemRules.willpowerHealingKeywords || ['willpower', 'morale']);
        const healing = !willpowerHealing && matchesAnyWord(`${name} ${description}`, itemRules.healingKeywords);
        if (!definition && !healing && !willpowerHealing && !matchesAnyWord(name, itemRules.specialItemKeywords)) continue;
        const id = `item-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30)}`;
        if (items.some(item => item.id === id)) continue;
        const itemArea = definition?.area || parseAreaKeywords(name, description, classifier);
        if ((definition && definition.kind === 'heal') || (!definition && (healing || willpowerHealing))) {
            items.push({
                id,
                name: name.slice(0, 80),
                description: cleanText(description || definition?.description || line).slice(0, 300),
                kind: 'heal',
                resource: definition?.resource || (willpowerHealing ? 'willpower' : 'hp'),
                target: definition?.target || 'ally',
                amount: definition?.heal || definition?.damage || (/greater|superior|supreme/i.test(name) ? '4d4+4' : '2d4+2'),
                maxUses: quantity,
                uses: quantity,
                range: definition?.range ?? (itemArea ? (itemArea.origin === 'self' ? 0 : 6) : 0),
                area: itemArea,
                effectTemplate: definition?.effectTemplate || null,
                registryId: definition?.registryId || '',
            });
        } else if (definition && definition.kind === 'buff') {
            items.push({
                id,
                name: name.slice(0, 80),
                description: cleanText(description || definition.description || line).slice(0, 300),
                kind: 'buff',
                resource: definition.resource || 'hp',
                target: definition.target || 'ally',
                acBonus: definition.acBonus || 0,
                attackBonus: definition.attackBonus || 0,
                rounds: definition.rounds || 2,
                maxUses: quantity,
                uses: quantity,
                range: definition.range ?? 0,
                area: itemArea,
                effectTemplate: definition.effectTemplate || null,
                registryId: definition.registryId || '',
            });
        } else if (definition && definition.kind !== 'special') {
            continue;
        } else {
            items.push({
                id,
                name: name.slice(0, 80),
                description: cleanText(description || definition?.description || line).slice(0, 300),
                kind: 'special',
                target: definition?.target || 'any',
                resource: definition?.resource || 'hp',
                amount: '',
                maxUses: quantity,
                uses: quantity,
                range: definition?.range ?? 6,
                area: itemArea,
                effectTemplate: definition?.effectTemplate || null,
                registryId: definition?.registryId || '',
            });
        }
        if (items.length >= 6) break;
    }
    return { items, inventory };
}

/**
 * Backwards-compatible helper: usable consumables only.
 * @param {string} memo
 * @returns {object[]}
 */
export function parseInventoryItems(memo, classifier = DEFAULT_LOADOUT_CLASSIFIER_CONFIG, options = {}) {
    return parseInventoryLoadout(memo, classifier, options).items;
}

export function fallbackSkills(side, classLabel = '') {
    const caster = /\b(wizard|sorcerer|warlock|cleric|druid|bard|mage|priest|shaman|oracle)\b/i.test(classLabel);
    const skills = [
        {
            name: caster ? 'Firebolt' : 'Cleave',
            description: caster ? 'Ranged spell attack for 1d10 fire damage.' : 'Heavy melee strike for 1d8 damage.',
            kind: 'attack',
            range: caster ? 6 : 1,
            damage: caster ? '1d10' : '1d8',
            maxUses: 9,
            source: 'fallback',
        },
        {
            name: 'Second Wind',
            description: 'Recover 1d8+2 HP as a bonus action.',
            kind: 'heal',
            heal: '1d8+2',
            range: 0,
            target: 'self',
            maxUses: 1,
            bonusAction: true,
            source: 'fallback',
        },
    ];
        if (side !== 'player') {
        const ranged = /\b(archer|ranger|rogue|wizard|sorcerer|warlock|hunter|scout|skirmisher|mage)\b/i.test(classLabel);
        return [{
            name: ranged ? 'Aimed Shot' : 'Power Attack',
            description: ranged ? 'A ranged strike for 1d8 damage.' : 'A committed strike for 1d10 damage.',
            kind: 'attack',
            range: ranged ? 6 : 1,
            damage: ranged ? '1d8' : '1d10',
            maxUses: 3,
            source: 'fallback',
        }];
    }
    return skills;
}

function defaultPotion() {
    return {
        id: 'item-healing-potion',
        name: 'Healing Potion',
        description: 'A common red potion. Restores 2d4+2 HP.',
        kind: 'heal',
        amount: '2d4+2',
        maxUses: 2,
        uses: 2,
        range: 0,
    };
}

/**
 * Fallback player unit for chats with no [CHARACTER]/[PARTY] block yet.
 * @param {{ name1?: string }} ctx
 * @param {number} movement
 * @returns {object}
 */
export function buildFallbackPlayer(ctx = {}, movement = 6, willpowerMaxPercent = 30) {
    const maxWillpower = deriveMaxWillpower(12, 1, 1, willpowerMaxPercent);
    return {
        name: cleanText(ctx.name1 || 'Adventurer').slice(0, 80),
        classLabel: 'Adventurer',
        side: 'player',
        row: 'front',
        isPlayerCharacter: true,
        maxHp: 12,
        hp: 12,
        willpower: maxWillpower,
        maxWillpower,
        saves: { fort: 2, ref: 3, will: 1 },
        willpowerSave: 1,
        resistances: [],
        vulnerabilities: [],
        immunities: [],
        ac: 13,
        attackBonus: 3,
        attackRange: 1,
        weaponName: 'Longsword',
        attacks: [{ bonus: 3, damage: '1d8+1', damageType: 'Slashing', offhand: false }],
        apr: 1,
        damage: '1d8+1',
        damageType: 'Slashing',
        initiativeBonus: 2,
        speed: movement,
        stats: { str: 12, dex: 14, con: 12, int: 10, wis: 12, cha: 10, strMod: 1, dexMod: 2, conMod: 1, intMod: 0, wisMod: 1, chaMod: 0 },
        skills: fallbackSkills('player', 'Fighter'),
        items: [defaultPotion()],
        inventory: [],
        level: 1,
        notes: 'A capable adventurer thrown into the fight.',
        source: 'fallback',
    };
}

function locationFromChat(ctx = {}, memo = '') {
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    for (let i = chat.length - 1; i >= Math.max(0, chat.length - 40); i -= 1) {
        const text = String(chat[i]?.mes || chat[i]?.content || '');
        const match = text.match(/\(Location:\s*([^)]+)\)/i);
        if (match) return cleanText(match[1]).slice(0, 200);
    }
    const memoMatch = String(memo || '').match(/\(Location:\s*([^)]+)\)/i)
        || String(memo || '').match(/Location:\s*([^\n)]+)/i);
    return memoMatch ? cleanText(memoMatch[1]).slice(0, 200) : '';
}

function sceneExcerpt(ctx = {}, memo = '') {
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const parts = [];
    for (let i = chat.length - 1; i >= 0 && parts.length < 4; i -= 1) {
        const message = chat[i];
        if (!message) continue;
        if (message.is_system) continue;
        const extraType = String(message.extra?.type || '').toLowerCase();
        if (extraType === 'narrator' || extraType === 'tool' || extraType === 'tool_call' || extraType === 'function') continue;
        if (message.extra?.tcResultId) continue;
        const raw = String(message.mes || message.content || '');
        if (!raw.trim()) continue;
        const text = raw
            .replace(/<div\s+hidden[\s\S]*?<\/div>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\[TACTICAL_COMBAT_CONTEXT\][\s\S]*?\[\/TACTICAL_COMBAT_CONTEXT\]/gi, ' ')
            .replace(/\[TACTICAL_COMBAT_RESULT_NOTICE\][\s\S]*?\[\/TACTICAL_COMBAT_RESULT_NOTICE\]/gi, ' ')
            .replace(/\[TACTICAL COMBAT RESULT[\s\S]*$/gi, ' ')
            .replace(/\[[^\]]+\][\s\S]*?\[\/[^\]]+\]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        // Ignore JSON/tool-call payloads that survived the system-row filter.
        if (!text || /^[\[{][\s\S]*"(?:name|result|actions|effects)"\s*:/.test(text)) continue;
        parts.unshift(text);
    }
    const excerpt = parts.join('\n').slice(-2500);
    return excerpt || cleanText(memo).slice(-2000);
}

/**
 * The player's latest typed declaration is the strongest encounter signal.
 * @param {object} ctx
 * @returns {string}
 */
function latestUserDeclaration(ctx = {}) {
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    for (let i = chat.length - 1; i >= 0; i -= 1) {
        if (!chat[i]?.is_user) continue;
        const raw = String(chat[i].mes || chat[i].content || '');
        const inputParts = raw.split(/###\s*CURRENT USER INPUT\s*\n/i);
        const text = (inputParts.length > 1 ? inputParts[inputParts.length - 1] : raw)
            .replace(/\[[^\]]+\][\s\S]*?\[\/[^\]]+\]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        return text.slice(0, 1200);
    }
    return '';
}

/**
 * Sanitize explicit enemyNames while preserving duplicate entries so
 * `["Goblin", "Goblin"]` stays a 2-enemy roster rather than collapsing to 1.
 * @param {unknown} value
 * @returns {string[]}
 */
export function sanitizeEnemyNames(value) {
    const list = Array.isArray(value) ? value : (value == null ? [] : [value]);
    const names = [];
    for (const entry of list) {
        const name = cleanText(entry).slice(0, 80);
        if (!name) continue;
        names.push(name);
        if (names.length >= 8) break;
    }
    return names;
}

function disambiguateDuplicateNames(names) {
    const counts = new Map();
    for (const name of names) {
        const key = name.toLowerCase();
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    const seen = new Map();
    return names.map(name => {
        const key = name.toLowerCase();
        if ((counts.get(key) || 0) <= 1) return name;
        const next = (seen.get(key) || 0) + 1;
        seen.set(key, next);
        return `${name} ${next}`;
    });
}

function extractCombatProfileBody(content) {
    const text = String(content || '');
    const match = text.match(/Combat\s+Profile\s*:\s*([\s\S]*?)(?=\n(?:Species|Personality|Brief Background|Habits|Strengths|Flaws|Worn Equipment|Relationship|Friendship|Affection|\[\/CORE\])|$)/i);
    return match ? match[1].trim() : '';
}

/**
 * Hydrate canonical NPC lorebook `Combat Profile:` stat blocks matching the
 * requested enemy names (or supplied lorebook/NPC entries).
 * @param {Record<string, any>} settings
 * @param {string[]} enemyNames
 * @param {{ lorebookEntries?: object[], combatProfiles?: Record<string, string|object>, classifier?: object, willpowerMaxPercent?: number, spellCompendium?: object }} [options]
 * @returns {object[]}
 */
export function extractLorebookCombatProfiles(settings, enemyNames = [], options = {}) {
    const targets = (enemyNames || []).map(name => cleanText(name).toLowerCase()).filter(Boolean);
    const pool = [];
    if (Array.isArray(options.lorebookEntries)) pool.push(...options.lorebookEntries);
    if (Array.isArray(settings?.npcLibrary)) pool.push(...settings.npcLibrary);
    if (options.combatProfiles && typeof options.combatProfiles === 'object') {
        for (const [name, raw] of Object.entries(options.combatProfiles)) {
            if (typeof raw === 'string') {
                pool.push({ name, content: `Combat Profile: ${raw}` });
            } else if (raw && typeof raw === 'object') {
                pool.push({ name: raw.name || name, ...raw });
            }
        }
    }
    if (!pool.length) return [];

    const matches = [];
    const matchEntry = (entry, targetName) => {
        const names = [
            entry?.name,
            entry?.comment,
            ...(Array.isArray(entry?.keys) ? entry.keys : (Array.isArray(entry?.key) ? entry.key : [])),
        ].map(v => cleanText(v).toLowerCase()).filter(Boolean);
        return names.some(n => n === targetName || n.includes(targetName) || targetName.includes(n));
    };

    const parseEntry = (entry, fallbackName = '') => {
        if (entry?.maxHp != null && entry?.ac != null && entry?.damage) {
            return { ...entry, side: 'enemy', source: 'lorebook' };
        }
        const profileText = entry?.combatProfile || extractCombatProfileBody(entry?.content || '');
        if (!profileText) return null;
        const lines = profileText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        if (!lines.length) return null;
        const firstLine = lines[0] || '';
        const isStatLine = /^(?:tier|hp|hit\s*points|ac|armor|attack|atk|damage|saves?|resist(?:ance)?s?|immune|immunities|vulnerable|vulnerabilities|speed|willpower|wp|skills?|abilities|spells?|traits?|role|notes?|row)\s*:/i.test(firstLine);
        const parsedHeader = isStatLine ? { name: '', classLabel: '' } : parseNameClass(firstLine);
        const unit = parseStatSheet(
            parsedHeader.name || entry?.name || entry?.comment || fallbackName,
            parsedHeader.classLabel,
            lines,
            'enemy',
            {
                classifier: options.classifier,
                willpowerMaxPercent: options.willpowerMaxPercent,
                spellCompendium: options.spellCompendium,
            },
        );
        if (!unit) return null;
        unit.source = 'lorebook';
        return unit;
    };

    if (targets.length) {
        const usedKeys = new Set();
        for (const target of targets) {
            const entry = pool.find(candidate => matchEntry(candidate, target));
            if (!entry) continue;
            const unit = parseEntry(entry, target);
            if (!unit) continue;
            const dedupe = `${unit.name.toLowerCase()}:${matches.length}`;
            if (usedKeys.has(dedupe)) continue;
            usedKeys.add(dedupe);
            matches.push(unit);
        }
    }
    return matches;
}

/**
 * Extract living creatures from active DUNGEON_REALITY map data matching the
 * current location, so Tactical/Traditional combat respects objective room canon.
 * @param {Record<string, any>} settings
 * @param {string} location
 * @param {{ chatId?: string, dungeonReality?: object|object[] }} [options]
 * @returns {string[]}
 */
export function extractDungeonRealityCreatures(settings, location = '', options = {}) {
    const names = [];
    const locParts = String(location || '').split(',').map(p => cleanText(p).toLowerCase()).filter(Boolean);
    const leafLocation = locParts[locParts.length - 1] || '';

    const scanAssets = (assets) => {
        for (const asset of Array.isArray(assets) ? assets : []) {
            if (!asset || typeof asset !== 'object') continue;
            const type = String(asset.type || asset.kind || asset.category || '').toUpperCase();
            if (type !== 'CREATURE' && type !== 'GROUP' && type !== 'ENEMY' && type !== 'MONSTER' && type !== 'NPC') continue;
            const status = String(asset.status || asset.state || '').toLowerCase();
            if (/\b(dead|defeated|slain|removed|gone|fled|fleeing|cleared|destroyed|left|disabled|deactivated|dismissed)\b/.test(status)) continue;
            if (type === 'NPC' && !/\b(hostile|enemy|aggressive|ambush|guard)\b/i.test(`${asset.status || ''} ${asset.state || ''} ${asset.notes || ''} ${asset.description || ''} ${asset.detail || ''}`)) continue;
            const label = cleanText(asset.name || asset.label || '').slice(0, 80);
            if (!label) continue;
            const count = clampIntOr(asset.count ?? asset.quantity, 1, 1, 6);
            for (let i = 0; i < count && names.length < 8; i += 1) names.push(label);
        }
    };

    const scanDungeonSites = (sitesObj) => {
        if (!sitesObj || typeof sitesObj !== 'object' || !leafLocation) return;
        for (const site of Object.values(sitesObj)) {
            if (!site || typeof site !== 'object') continue;
            const chunks = Array.isArray(site.mapChunks) ? site.mapChunks : [];
            const docs = [];
            if (site.document && typeof site.document === 'object') {
                docs.push(site.document);
            } else if (chunks.length) {
                try {
                    const parsed = parseDungeonMapDocument(chunks[chunks.length - 1], site.siteRoot || '');
                    if (parsed?.document) docs.push(parsed.document);
                } catch (_) { /* ignore malformed chunk */ }
            }
            for (const doc of docs) {
                const areas = Array.isArray(doc.areas) ? doc.areas : [];
                const matchingAreaIds = new Set();
                for (const area of areas) {
                    const areaName = cleanText(area?.name || area?.label || area?.id || '').toLowerCase();
                    if (!areaName) continue;
                    if (areaName === leafLocation || leafLocation.includes(areaName) || areaName.includes(leafLocation)) {
                        if (area.id) matchingAreaIds.add(String(area.id).toLowerCase());
                        matchingAreaIds.add(areaName);
                    }
                }
                const assets = Array.isArray(doc.assets) ? doc.assets : [];
                const roomAssets = assets.filter(asset => {
                    const assetLoc = cleanText(asset?.location || '').toLowerCase();
                    if (!assetLoc) return false;
                    if (matchingAreaIds.has(assetLoc)) return true;
                    return assetLoc === leafLocation || leafLocation.includes(assetLoc) || assetLoc.includes(leafLocation);
                });
                scanAssets(roomAssets);
            }
        }
    };

    if (Array.isArray(options.dungeonReality)) {
        scanAssets(options.dungeonReality);
        return names;
    }
    if (options.dungeonReality && typeof options.dungeonReality === 'object') {
        if (Array.isArray(options.dungeonReality.creatures)) {
            for (const c of options.dungeonReality.creatures) {
                if (typeof c === 'string') names.push(cleanText(c).slice(0, 80));
                else scanAssets([c]);
            }
            return names.filter(Boolean).slice(0, 8);
        }
        if (Array.isArray(options.dungeonReality.assets)) {
            scanAssets(options.dungeonReality.assets);
            return names;
        }
        if (options.dungeonReality.sites && typeof options.dungeonReality.sites === 'object') {
            scanDungeonSites(options.dungeonReality.sites);
            if (names.length) return names.slice(0, 8);
        }
    }

    const chatId = String(options.chatId || '');
    const liveSites = settings?.chatStates?.[chatId]?.dungeonReality?.sites
        || settings?.dungeonReality?.sites
        || null;
    if (liveSites) {
        scanDungeonSites(liveSites);
        if (names.length) return names.slice(0, 8);
    }

    const maps = settings?.chatStates?.[chatId]?.dungeonMaps
        || settings?.dungeonMaps
        || null;
    if (!maps || typeof maps !== 'object' || !leafLocation) return names;
    const mapList = Array.isArray(maps) ? maps : Object.values(maps);
    for (const map of mapList) {
        const nodes = map?.nodes || map?.cells || map?.areas || map?.rooms;
        if (!nodes || typeof nodes !== 'object') continue;
        const nodeList = Array.isArray(nodes) ? nodes : Object.values(nodes);
        for (const node of nodeList) {
            const nodeName = cleanText(node?.name || node?.label || node?.id || '').toLowerCase();
            if (!nodeName || (nodeName !== leafLocation && !leafLocation.includes(nodeName) && !nodeName.includes(leafLocation))) continue;
            scanAssets(node?.assets || node?.entities || node?.creatures);
        }
    }
    return names.slice(0, 8);
}

/**
 * Best-effort async loader for active campaign NPC lorebook entries so live
 * Tactical & Traditional encounters automatically hydrate canonical NPC
 * `Combat Profile:` stat blocks. Fail-safe (returns `[]` when offline or in tests).
 *
 * @param {Record<string, any>} settings
 * @param {Record<string, any>} [ctx]
 * @param {{ chatId?: string, prefix?: string }} [options]
 * @returns {Promise<object[]>}
 */
export async function loadActiveNpcLorebookEntries(settings, ctx = null, options = {}) {
    if (!ctx || typeof ctx.loadWorldInfo !== 'function') return [];
    const chatId = String(options.chatId || ctx?.chatId || '');
    const prefix = String(
        options.prefix
        || settings?.chatStates?.[chatId]?.routerCampaignPrefix
        || settings?.routerCampaignPrefix
        || '',
    ).trim();
    const candidateBooks = [];
    if (prefix) candidateBooks.push(`${prefix}_NPCs`);
    else candidateBooks.push('NPCs');
    const entries = [];
    for (const bookName of candidateBooks) {
        try {
            const book = await ctx.loadWorldInfo(bookName);
            const rawEntries = book?.entries && typeof book.entries === 'object'
                ? Object.values(book.entries)
                : [];
            for (const entry of rawEntries) {
                if (!entry || entry.disable === true) continue;
                entries.push(entry);
            }
        } catch (_) { /* lorebook missing or unavailable */ }
    }
    return entries;
}

export function inferTerrainTheme(location = '', scene = '') {
    const text = `${location} ${scene}`.toLowerCase();
    if (/\b(dungeon|crypt|tomb|catacomb|vault|keep|castle|ruin|temple|shrine|sewer)\b/.test(text)) return 'dungeon';
    if (/\b(cave|cavern|grotto|mine|tunnel|underground|abyss)\b/.test(text)) return 'cave';
    if (/\b(forest|wood(?:s)?|grove|jungle|wilderness|thicket|glade|garden)\b/.test(text)) return 'forest';
    if (/\b(city|street|market|plaza|alley|town|village|dock(?:s)?|harbor|bridge|courtyard|gate)\b/.test(text)) return 'city';
    if (/\b(tavern|inn|room|hall|house|manor|temple interior|shop|library|study|kitchen|chamber)\b/.test(text)) return 'interior';
    return 'plain';
}

export function resolveTerrainTheme(settings, context) {
    const configured = String(settings?.tacticalCombatTerrainTheme || 'auto');
    if (configured !== 'auto' && TC_TERRAIN_THEME_CONFIG[configured]) return configured;
    return inferTerrainTheme(context?.location, context?.sceneExcerpt);
}

function normalizedOwnerKeys(value) {
    return String(value || '')
        .toLowerCase()
        .split(/\s*(?:\/|,|&|\band\b)\s*/)
        .map(part => part.replace(/[^a-z0-9]+/g, ' ').trim())
        .filter(Boolean);
}

function ownerMatchesUnit(owner, unit) {
    if (!owner || !unit) return false;
    const ownerKeys = normalizedOwnerKeys(owner.name);
    if (!ownerKeys.length) return false;
    const type = String(owner.type || 'character').toLowerCase();
    if (type === 'character') {
        const unitKeys = normalizedOwnerKeys(unit.name);
        return ownerKeys.some(key => unitKeys.some(candidate => candidate === key || candidate.includes(key) || key.includes(candidate)));
    }
    if (type === 'class') {
        const unitKeys = normalizedOwnerKeys(unit.classLabel);
        return ownerKeys.some(key => unitKeys.some(candidate => candidate === key || candidate.includes(key) || key.includes(candidate)));
    }
    if (type === 'enemy') {
        if (unit.side !== 'enemy') return false;
        const unitKeys = normalizedOwnerKeys(unit.name);
        return ownerKeys.some(key => unitKeys.some(candidate => candidate === key || candidate.includes(key) || key.includes(candidate)));
    }
    return false;
}

function attachRegistryPassives(units, registry, classifier) {
    if (!registry?.skills || !Array.isArray(units) || !units.length) return;
    const passives = Object.values(registry.skills).filter(entry =>
        entry && entry.mechanics?.passive === true && (entry.owners || []).length,
    );
    if (!passives.length) return;
    for (const unit of units) {
        const names = new Set((unit.skills || []).map(skill => String(skill?.name || '').toLowerCase()).filter(Boolean));
        for (const entry of passives) {
            if (!(entry.owners || []).some(owner => ownerMatchesUnit(owner, unit))) continue;
            const key = String(entry.name || '').toLowerCase();
            if (!key || names.has(key)) continue;
            const definition = registryEntryToDefinition(entry);
            if (!definition) continue;
            const skill = buildSkillFromName(entry.name, entry.brief || '', { classifier, definition });
            if (!skill) continue;
            unit.skills = Array.isArray(unit.skills) ? unit.skills : [];
            unit.skills.push(skill);
            names.add(key);
        }
    }
}

/**
 * Collect everything the encounter builder/agent needs.
 * @param {Record<string, any>} settings
 * @param {object} [ctx]
 * @returns {object}
 */
export function collectEncounterContext(settings, ctx = (typeof SillyTavern !== 'undefined' ? SillyTavern.getContext() : {}), options = {}) {
    const memo = String(settings?.currentMemo || '');
    const movement = clampIntOr(settings?.tacticalCombatMovement, 6, 1, 24);
    const willpowerMaxPercent = clampIntOr(settings?.tacticalCombatWillpowerMaxPercent, 30, 10, 60);
    const classifier = getLoadoutClassifier(settings).config;
    const spellCompendium = buildSkillCatalog(settings, memo);
    const characterUnits = parsePlayerUnits(memo, ctx, { classifier, willpowerMaxPercent, spellCompendium });
    const { enemies, allies } = parseCombatUnits(memo, { classifier, willpowerMaxPercent, spellCompendium });
    const { items: inventoryItems, inventory } = parseInventoryLoadout(memo, classifier, { spellCompendium });
    const hasPlayerRoster = Boolean(parseMemoBlock(memo, 'CHARACTER') || parseMemoBlock(memo, 'PARTY'));
    if (!characterUnits.length && hasPlayerRoster) {
        throw new Error('Every player character is currently defeated or unparseable. Resolve the party\'s condition before starting a combat encounter.');
    }
    const standaloneNames = new Set();
    const standaloneSkills = [
        ...parseStandaloneAbilities(memo, standaloneNames, { classifier, spellCompendium }),
        ...parseStandaloneSpells(memo, standaloneNames, { classifier, spellCompendium }),
    ];
    const playerUnits = characterUnits.length ? characterUnits : [buildFallbackPlayer(ctx, movement, willpowerMaxPercent)];
    const pcUnit = playerUnits.find(unit => unit.isPlayerCharacter === true) || null;
    const partySkillNames = new Set(
        playerUnits
            .filter(unit => unit !== pcUnit)
            .flatMap(unit => (unit.skills || []).map(skill => String(skill?.name || '').toLowerCase()))
            .filter(Boolean),
    );

    if (pcUnit) {
        const pcOwnSkillNames = new Set(
            (pcUnit.skills || []).map(skill => String(skill?.name || '').toLowerCase()).filter(Boolean),
        );
        const byName = new Map();
        for (const skill of pcUnit.skills || []) {
            const key = String(skill?.name || '').toLowerCase();
            if (key && !byName.has(key)) byName.set(key, skill);
        }
        const skipped = [];
        for (const skill of standaloneSkills) {
            const key = String(skill?.name || '').toLowerCase();
            if (!key || byName.has(key)) continue;
            if (partySkillNames.has(key) && !pcOwnSkillNames.has(key)) {
                skipped.push(skill.name);
                continue;
            }
            byName.set(key, skill);
        }
        pcUnit.skills = [...byName.values()];
        if (skipped.length && settings?.debugMode) {
            console.log('[RPG Tracker][Tactical Combat] Ignored companion-owned standalone skills for the player character:', skipped);
        }

        const itemById = new Map();
        for (const item of [...(pcUnit.items || []), ...inventoryItems]) {
            if (item?.id && !itemById.has(item.id)) itemById.set(item.id, item);
        }
        pcUnit.items = [...itemById.values()];
        const inventoryByName = new Map();
        for (const entry of [...(pcUnit.inventory || []), ...inventory]) {
            const key = String(entry?.name || '').trim().toLowerCase();
            if (key) inventoryByName.set(key, entry);
        }
        pcUnit.inventory = [...inventoryByName.values()];
    } else if (standaloneSkills.length && settings?.debugMode) {
        console.log('[RPG Tracker][Tactical Combat] No player character was found; standalone skills were not assigned to party members.');
    }

    attachRegistryPassives(playerUnits, spellCompendium.registry, classifier);
    attachRegistryPassives([...enemies, ...allies], spellCompendium.registry, classifier);

    for (const unit of playerUnits) {
        if (!(unit.skills || []).some(skill => !skill.noncombat)) {
            unit.skills = [...(unit.skills || []), ...fallbackSkills('player', unit.classLabel)];
        }
        if (!unit.items?.length && unit === pcUnit) unit.items = [defaultPotion()];
        if (!Array.isArray(unit.inventory)) unit.inventory = [];
        if (!unit.speed) unit.speed = movement;
        ensureSpellSlots(unit);
    }
    for (const unit of [...enemies, ...allies]) {
        if (!(unit.skills || []).some(skill => !skill.noncombat)) {
            unit.skills = [...(unit.skills || []), ...fallbackSkills(unit.side, unit.classLabel)];
        }
        if (!unit.speed) unit.speed = movement;
        ensureSpellSlots(unit);
    }

    const chatId = String(ctx?.chatId || ctx?.getCurrentChatId?.() || '');
    const location = String(options.location || '').trim() || locationFromChat(ctx, memo);
    const scene = sceneExcerpt(ctx, memo);
    const existingCombat = enemies.length > 0 || allies.length > 0;
    const playerDeclaration = String(options.playerDeclaration || latestUserDeclaration(ctx) || '').trim().slice(0, 1200);
    const enemyNames = sanitizeEnemyNames(options.enemyNames);
    const sceneCreatures = extractDungeonRealityCreatures(settings, location, {
        chatId,
        dungeonReality: options.dungeonReality,
    });
    const profileLookupNames = enemyNames.length ? enemyNames : sceneCreatures;
    const knownEnemyProfiles = extractLorebookCombatProfiles(settings, profileLookupNames, {
        lorebookEntries: options.lorebookEntries,
        combatProfiles: options.combatProfiles,
        classifier,
        willpowerMaxPercent,
        spellCompendium,
    });
    const avgPartyLevel = Math.max(
        1,
        Math.round(playerUnits.reduce((sum, u) => sum + (Number(u.level) || 1), 0) / Math.max(1, playerUnits.length)),
    );
    const rosterLocked = options.rosterLocked === true
        || (options.rosterLocked !== false && (enemyNames.length > 0 || (existingCombat && enemies.length > 0)));
    const engagementRange = String(options.engagementRange || '').trim().toLowerCase();
    const pacingPreset = String(options.pacingPreset || settings?.combatPacingPreset || 'standard');

    return {
        chatId,
        memo,
        location,
        sceneExcerpt: scene,
        playerDeclaration,
        enemyNames,
        rosterLocked,
        engagementRange,
        pacingPreset,
        sceneCreatures,
        knownEnemyProfiles,
        avgPartyLevel,
        freshStart: options.freshStart === true,
        playerUnits,
        enemies,
        allies,
        existingCombat,
        combatState: getCombatMemoState(memo),
        partySize: playerUnits.length,
        theme: inferTerrainTheme(location, scene),
        movement,
        willpowerMaxPercent,
        spellCompendium,
        skillRegistry: spellCompendium.registry,
        summary: {
            party: playerUnits.map(unit => `${unit.name} (${unit.classLabel || 'adventurer'}, ${unit.hp}/${unit.maxHp} HP, ${unit.willpower ?? '?'}/${unit.maxWillpower ?? '?'} WP)`),
            enemies: enemies.map(unit => `${unit.name} (${unit.hp}/${unit.maxHp} HP, ${unit.willpower ?? '?'}/${unit.maxWillpower ?? '?'} WP)`),
            allies: allies.map(unit => `${unit.name} (${unit.hp}/${unit.maxHp} HP, ${unit.willpower ?? '?'}/${unit.maxWillpower ?? '?'} WP)`),
            location,
        },
    };
}

function pickFallbackTierForLevel(avgLevel, isSoloBoss = false) {
    if (isSoloBoss) {
        if (avgLevel >= 11) return 'legendary';
        if (avgLevel >= 4) return 'boss';
        return 'elite';
    }
    if (avgLevel >= 12) return 'boss';
    if (avgLevel >= 7) return 'elite';
    if (avgLevel >= 3) return 'soldier';
    return 'minion';
}

/**
 * Local, deterministic opposition used when the agent is unavailable or no
 * active [COMBAT] block exists. Strictly respects exact named/room headcount
 * (never pads a 1-enemy boss into 2+ enemies or invents fake variants).
 * @param {object} context
 * @param {number} seed
 * @returns {object[]}
 */
export function buildFallbackEnemies(context, seed = 1) {
    const theme = context?.theme || 'plain';
    const themeRoster = {
        dungeon: ['Skeleton', 'Cultist', 'Ghoul', 'Grave Warden'],
        forest: ['Bandit', 'Wolf', 'Poacher', 'Briar Stalker'],
        cave: ['Kobold', 'Cave Bat', 'Cave Troll', 'Myconid'],
        city: ['Cutpurse', 'Thug', 'Watchman', 'Duellist'],
        interior: ['Drunken Brawler', 'Mercenary', 'House Guard', 'Duellist'],
        plain: ['Raider', 'Scout', 'Marauder', 'Outrider'],
    }[theme] || ['Raider', 'Scout', 'Marauder', 'Outrider'];

    const named = sanitizeEnemyNames(context?.enemyNames);
    const roomCreatures = !named.length ? sanitizeEnemyNames(context?.sceneCreatures) : [];
    const establishedNames = named.length ? named : roomCreatures;
    const partySize = Math.max(1, Number(context?.partySize) || 1);
    const avgLevel = Math.max(1, Number(context?.avgPartyLevel) || 1);
    const pacing = getCombatPacingConfig(context?.pacingPreset);
    const knownProfiles = Array.isArray(context?.knownEnemyProfiles) ? context.knownEnemyProfiles : [];

    // Strict headcount when established (1+ allowed, zero phantom padding!);
    // for genuinely unestablished skirmishes, pick a sensible group size matching partySize.
    const rawNames = establishedNames.length
        ? disambiguateDuplicateNames(establishedNames)
        : Array.from({ length: Math.max(1, Math.min(6, partySize)) }, (_, i) => themeRoster[i % themeRoster.length]);

    const soloEncounter = rawNames.length === 1;
    const enemies = [];
    for (let i = 0; i < rawNames.length; i += 1) {
        const name = rawNames[i];
        const profileMatch = knownProfiles.find(profile => {
            const pName = String(profile?.name || '').toLowerCase();
            const cName = name.toLowerCase();
            return pName && (pName === cName || cName.startsWith(`${pName} `));
        });
        if (profileMatch) {
            enemies.push({
                ...profileMatch,
                name,
                side: 'enemy',
                source: 'lorebook',
                _seed: seed + i,
            });
            continue;
        }

        const explicitTier = normalizeEnemyTier(name);
        const soloBoss = soloEncounter && (partySize >= 2 || explicitTier === 'boss' || explicitTier === 'legendary');
        const tierId = explicitTier || pickFallbackTierForLevel(avgLevel, soloBoss);
        const band = TC_ENEMY_TIERS[tierId] || TC_ENEMY_TIERS.soldier;
        const hpRange = soloEncounter && partySize >= 2 ? band.soloHp : band.hp;
        const baseHp = Math.round((hpRange[0] + hpRange[1]) / 2);
        const maxHp = Math.max(
            6,
            Math.round(baseHp * (establishedNames.length ? 1 : pacing.genericHpMultiplier)),
        );
        const ac = Math.round((band.ac[0] + band.ac[1]) / 2);
        const attackBonus = Math.round((band.attackBonus[0] + band.attackBonus[1]) / 2);
        const saveMid = Math.round((band.saves[0] + band.saves[1]) / 2);
        const spellDc = Math.round((band.spellDc[0] + band.spellDc[1]) / 2);
        const namedRanged = /\b(archer|bow|slinger|skirmisher|mage|wizard|sorcerer|shaman|caster)\b/i.test(name);
        const ranged = namedRanged || (!establishedNames.length && i === 1 && rawNames.length >= 3);
        const damageBonus = Math.max(1, Math.floor(attackBonus / 2));
        const damage = tierId === 'legendary'
            ? `2d10+${damageBonus}`
            : tierId === 'boss'
                ? `2d8+${damageBonus}`
                : tierId === 'elite'
                    ? `1d10+${damageBonus}`
                    : ranged ? `1d8+${damageBonus}` : `1d6+${damageBonus}`;
        const attacks = buildAttackSchedule({
            attackBonus,
            damage,
            damageType: ranged ? 'Piercing' : 'Slashing',
            apr: band.apr,
        });
        const isBoss = tierId === 'boss' || tierId === 'legendary';
        enemies.push({
            name,
            classLabel: isBoss ? band.label : ranged ? 'Skirmisher' : 'Fighter',
            side: 'enemy',
            tier: tierId,
            isBoss,
            row: ranged ? 'back' : 'front',
            maxHp,
            hp: maxHp,
            saves: { fort: saveMid, ref: saveMid, will: saveMid },
            willpowerSave: saveMid,
            willpower: deriveMaxWillpower(maxHp, 0, saveMid, context?.willpowerMaxPercent),
            maxWillpower: deriveMaxWillpower(maxHp, 0, saveMid, context?.willpowerMaxPercent),
            resistances: [],
            vulnerabilities: [],
            immunities: [],
            ac,
            attackBonus,
            spellSaveDC: spellDc,
            attackRange: ranged ? 6 : 1,
            weaponName: ranged ? 'Shortbow' : 'Weapon',
            attacks,
            apr: attacks.length,
            damage,
            damageType: ranged ? 'Piercing' : 'Slashing',
            initiativeBonus: 1 + (i % 3),
            level: avgLevel,
            notes: `${band.label} Tier — drawn into the fight.`,
            skills: fallbackSkills('enemy', isBoss ? 'Fighter' : ranged ? 'Ranger' : 'Fighter'),
            color: '#e05252',
            source: 'local',
            _seed: seed + i,
        });
    }
    return enemies;
}

/**
 * Resolve configured grid dimensions, honoring a valid agent-authored grid for
 * dynamic/custom modes only.
 * @param {Record<string, any>} settings
 * @param {number} unitCount
 * @param {object|null} agentEncounter
 * @returns {{ rows: number, cols: number, mode: string }}
 */
export function resolveEncounterGrid(settings, unitCount, agentEncounter = null) {
    const base = resolveGridDimensions(settings, unitCount);
    if (!agentEncounter || !['dynamic', 'custom'].includes(base.mode)) return base;
    const rows = Number(agentEncounter?.grid?.rows);
    const cols = Number(agentEncounter?.grid?.cols);
    if (!Number.isFinite(rows) || !Number.isFinite(cols)) return base;
    const min = base.mode === 'dynamic' ? TC_DYNAMIC_MIN : 5;
    const max = base.mode === 'dynamic' ? TC_DYNAMIC_MAX : 40;
    return {
        rows: clampInt(rows, min, max),
        cols: clampInt(cols, min, max),
        mode: base.mode,
    };
}

/**
 * Select the enemy roster for an encounter. Shared by the tactical grid builder
 * and the traditional turn-based builder so their sourcing rules never drift.
 * @param {object} context
 * @param {Record<string, any>} settings
 * @param {{ agentEncounter?: object|null, source?: string, seed?: number }} [options]
 * @returns {{ enemies: object[], warnings: string[], sourceSetting: string, agentEncounter: object|null, rosterSource: string }}
 */
export function selectEncounterEnemies(context, settings, options = {}) {
    const sourceSetting = String(options.source || settings?.tacticalCombatEncounterSource || 'auto');
    const warnings = [];
    const agentEncounter = options.agentEncounter || null;

    let enemies = [];
    let rosterSource = 'local';
    if (sourceSetting === 'existing') {
        enemies = [...(context.enemies || [])];
        rosterSource = 'existing';
        if (!enemies.length) {
            throw new Error('No active [COMBAT] enemies were found. Start or import an encounter first, or switch Encounter source to Auto/Agent.');
        }
    } else if (sourceSetting === 'agent') {
        if (agentEncounter?.enemies?.length) {
            enemies = agentEncounter.enemies.map(enemy => ({ ...enemy, side: 'enemy', source: enemy.source || 'agent' }));
            rosterSource = 'agent';
        } else {
            enemies = buildFallbackEnemies(context, options.seed || 1);
            rosterSource = enemies.every(e => e.source === 'lorebook') ? 'lorebook' : 'local';
            warnings.push('The combat agent did not return enemies; a local skirmish was generated instead.');
        }
    } else if (context.existingCombat && context.enemies.length) {
        enemies = [...context.enemies];
        rosterSource = 'existing';
    } else if (agentEncounter?.enemies?.length) {
        enemies = agentEncounter.enemies.map(enemy => ({ ...enemy, side: 'enemy', source: enemy.source || 'agent' }));
        rosterSource = 'agent';
    } else if (
        Array.isArray(context.knownEnemyProfiles)
        && context.knownEnemyProfiles.length > 0
        && (!context.enemyNames?.length || context.knownEnemyProfiles.length === context.enemyNames.length)
    ) {
        enemies = context.knownEnemyProfiles.map(enemy => ({ ...enemy, side: 'enemy', source: 'lorebook' }));
        rosterSource = 'lorebook';
    } else {
        enemies = buildFallbackEnemies(context, options.seed || 1);
        rosterSource = enemies.length && enemies.every(e => e.source === 'lorebook') ? 'lorebook' : 'local';
        if (agentEncounter != null) warnings.push('The combat agent did not return enemies; a local skirmish was generated instead.');
    }

    return { enemies, warnings, sourceSetting, agentEncounter, rosterSource };
}

/**
 * Build the compile set for an encounter that may use an agent-authored enemy
 * roster.
 * @param {object} context
 * @param {object|null} agentEncounter
 * @param {{ source?: string }} [options]
 * @returns {object}
 */
export function mergeAgentEncounterPassives(context, agentEncounter, options = {}) {
    if (!context || typeof context !== 'object') return context;
    const agentEnemies = Array.isArray(agentEncounter?.enemies) ? agentEncounter.enemies : [];
    if (!agentEnemies.length) return context;
    const source = String(options.source || '');
    if (source === 'existing') return context;
    const existingWins = context.existingCombat
        && Array.isArray(context.enemies)
        && context.enemies.length > 0;
    if (source !== 'agent' && existingWins) return context;
    const enemies = agentEnemies
        .filter(enemy => enemy && typeof enemy === 'object')
        .map(enemy => ({ ...enemy, side: 'enemy', source: enemy.source || 'agent' }));
    if (!enemies.length) return context;
    return { ...context, enemies };
}

/**
 * Build a ready-to-play encounter state from parsed context.
 * @param {object} context
 * @param {Record<string, any>} settings
 * @param {{ agentEncounter?: object|null, source?: string, seed?: number }} [options]
 * @returns {{ state: object, warnings: string[] }}
 */
export function buildEncounterFromContext(context, settings, options = {}) {
    const selection = selectEncounterEnemies(context, settings, options);
    const { enemies, warnings, agentEncounter, rosterSource } = selection;
    const pcObserver = String(options.pcParticipation ?? context?.pcParticipation ?? '').trim().toLowerCase() === 'observer';
    const hasExplicitPc = (context.playerUnits || []).some(unit => unit?.isPlayerCharacter === true);
    const playerUnits = (context.playerUnits || []).map((unit, index) => {
        const isPc = hasExplicitPc ? unit?.isPlayerCharacter === true : index === 0;
        return {
            ...unit,
            side: 'player',
            source: unit.source || 'memo',
            ...(pcObserver && isPc ? { observing: true } : {}),
        };
    });
    if (!playerUnits.length) throw new Error('No living player characters are available for combat.');
    const allies = (context.allies || []).map(unit => ({ ...unit, side: 'ally', source: unit.source || 'memo' }));
    const allUnits = [...playerUnits, ...allies, ...enemies];
    const registryChanges = registerSkillsFromUnits(settings, {
        playerUnits,
        allies,
        enemies,
    }, { source: 'memo' });
    if (registryChanges) markSkillRegistryDirty(context.chatId || undefined);
    const grid = resolveEncounterGrid(settings, allUnits.length, agentEncounter);
    const theme = agentEncounter?.terrainTheme && TC_TERRAIN_THEME_CONFIG[agentEncounter.terrainTheme]
        ? agentEncounter.terrainTheme
        : context.theme;
    const seed = Number(options.seed) || (Date.now() & 0x7fffffff);
    const title = String(agentEncounter?.title || (context.location ? `Skirmish at ${context.location}` : 'Tactical Skirmish')).slice(0, 140);
    const description = String(
        agentEncounter?.description
        || (context.location ? `Steel rings out at ${context.location}. The party is forced onto the back foot.` : 'The party is drawn into a fight for their lives.'),
    ).slice(0, 4000);

    const state = createEncounterState({
        chatId: context.chatId,
        title,
        description,
        location: context.location,
        terrainTheme: theme,
        grid,
        terrainRows: agentEncounter?.terrain || null,
        units: allUnits,
        turnStyle: settings?.tacticalCombatTurnStyle || TC_DEFAULT_TURN_STYLE,
        movement: context.movement,
        willpowerMaxPercent: context.willpowerMaxPercent,
        density: settings?.tacticalCombatTerrainDensity,
        engagementRange: context.engagementRange || agentEncounter?.engagementRange || '',
        pacingPreset: context.pacingPreset || settings?.combatPacingPreset || 'standard',
        seed,
        actionCatalog: options.actionCatalog,
        encounterSource: rosterSource,
        observerAutoControlAllies: Boolean(options.observerAutoControlAllies),
        allowFlee: true,
    });

    return { state, warnings };
}
