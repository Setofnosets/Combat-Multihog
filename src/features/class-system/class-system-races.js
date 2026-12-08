/**
 * class-system-races.js — deterministic Race, Bloodline Awakening, Racial
 * Evolution, Transformation Form, Forced Species Transformation, Lineage
 * Ambition/Hook engine, and compile-once LLM Race/Form/Discovery compilers
 * (with deterministic local fallbacks).
 *
 * Deliberately does NOT import from `class-system-engine.js` or
 * `class-system-compiler.js` to avoid circular imports.
 *
 * Adult/seduction/transformation archetype support is gated STRICTLY by
 * `settings.classSystemAllowLewdClasses === true` and is completely
 * independent of `settings.lewdCombatEnabled`.
 */

import { sendStateRequest } from '../../../llm-client.js';
import {
    CLASS_AMBITION_MAX_GENERAL_HOOKS,
    CLASS_AMBITION_MAX_HOOKS_PER_STEP,
    CLASS_MAX_CUMULATIVE_SAVE_BONUS,
    CLASS_MAX_CUMULATIVE_SKILL_BONUS,
    CLASS_RACE_DEFAULT_AWAKEN_LEVEL,
    CLASS_SYSTEM_MAX_RECENT_EVENTS,
    RACE_KINDS,
    areClassNamesEquivalent,
    sanitizeClassDisplayName,
} from './class-system-constants.js';
import {
    ensureSkillRegistry,
    findSkillForm,
    findSkillRace,
    normalizeSkillForm,
    normalizeSkillKey,
    normalizeSkillRace,
    slugifySkill,
    upsertSkillForm,
    upsertSkillRace,
} from '../skill-registry/skill-registry.js';
import {
    loadCampaignRecordsForRaceCompiler,
    loadClassCodexCharacterCards,
    loadClassCodexLorebooks,
} from './class-system-lorebooks.js';

const MAX_COMPILER_RETRIES = 1;
const VALID_RACE_KINDS = new Set(Array.isArray(RACE_KINDS) && RACE_KINDS.length ? RACE_KINDS : ['base', 'evolution', 'forced', 'hybrid']);
const VALID_LINEAGE_RULE_KINDS = new Set(['level', 'has_race', 'bloodline_awakened', 'mastered_count']);
const VALID_LINEAGE_AMBITION_KINDS = new Set(['evolution', 'transformation', 'reclaim_race', 'custom']);

const LEVEL_SEGMENT_RX = /^(?:level|lvl|lv\.?)\s*[:.]?\s*\d+$/i;
const PLACEHOLDER_SPECIES_RX = /^(?:unknown|none|n\/a|na|hp|ac|pc|player|character|unraced|unspecified|-+)$/i;
const NON_CHARACTER_HEADER_RX = /^(?:character|unknown|user|name|willpower|combat|gear|attr|saves|skills|traits|abilities|hd|status|hp|ac|stats|notes|party|species|race|class|level)$/i;
const LEWD_RACE_DISCOVERY_RE = /\b(succubus|incubus|lilim|seductress|temptress|courtesan|harlot|concubine|thrall|slave|servitude|whore|prostitute|erotic|lewd|lust|seduction|seductive|sensual|boudoir|brothel|harem|dominatrix|pleasure\s*demon|breed(?:er|ing))\b/i;

function cloneJson(value) {
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
}

function cleanStr(value, max = 240) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanMultilineStr(value, max = 6500) {
    return String(value ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
}

function pushEvent(subject, event) {
    if (!subject || typeof subject !== 'object') return;
    if (!Array.isArray(subject.recentEvents)) subject.recentEvents = [];
    subject.recentEvents.push(event);
    if (subject.recentEvents.length > CLASS_SYSTEM_MAX_RECENT_EVENTS) {
        subject.recentEvents = subject.recentEvents.slice(-CLASS_SYSTEM_MAX_RECENT_EVENTS);
    }
}

function cleanRaceDisplayName(raw, max = 80) {
    let text = String(raw ?? '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\(\([^)]*\)\)/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!text) return '';
    text = text
        .replace(/^(?:level|lvl|lv\.?)\s*[:.]?\s*\d+\s*[-:,·/]?\s*/i, '')
        .replace(/\s*\((?:level|lvl|lv\.?)\s*[:.]?\s*\d+[^)]*\)\s*$/i, '')
        .replace(/\s*(?:,|·|-|\/)?\s*(?:level|lvl|lv\.?)\s*[:.]?\s*\d+\s*$/i, '')
        .trim();
    text = sanitizeClassDisplayName(text, max) || cleanStr(text, max);
    if (!text || PLACEHOLDER_SPECIES_RX.test(text)) return '';
    return text.slice(0, max).trim();
}

function stripHeaderLineDecorations(rawPrefix) {
    let text = String(rawPrefix || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\(\([^)]*\)\)/g, ' ')
        .replace(/^\s*[-*+•]\s*/, '');
    text = cleanStr(text, 120);
    let prev = '';
    while (text && text !== prev) {
        prev = text;
        text = text
            .replace(/^(\*\*|__|\*|_|`)+/, '')
            .replace(/(\*\*|__|\*|_|`)+$/, '')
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

function parseSpeciesFromMultiPartHeader(insideParen) {
    const raw = String(insideParen || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\(\([^)]*\)\)/g, ' ')
        .trim();
    if (!raw) return '';

    const majorParts = raw.split(/\s*(?:,|·|\s+[-–—]\s+)\s*/).map(p => p.trim()).filter(Boolean);
    const segments = [];
    for (const part of majorParts) {
        const slashParts = part.split(/\s*\/\s*/).map(p => p.trim()).filter(Boolean);
        for (const sub of slashParts) {
            if (!sub || LEVEL_SEGMENT_RX.test(sub)) continue;
            const cleaned = cleanRaceDisplayName(sub, 80);
            if (cleaned) segments.push(cleaned);
        }
    }

    // Class-only headers have 1 non-level segment; require >= 2 segments to infer Species.
    if (segments.length < 2) return '';
    return segments[0];
}

// ---------------------------------------------------------------------------
// 1. Species Extraction from Memo & Player Card
// ---------------------------------------------------------------------------

/**
 * Extract the player character's species/race from a State Memo's `[CHARACTER]` block,
 * falling back to `[CLASS_SYSTEM]`'s `Race:` line when `[CHARACTER]` omits it.
 * Supports explicit start-of-line or inline `Species:` / `Race:` / `Ancestry:` fields
 * (including bold markdown labels) and multi-part parenthesized headers like
 * `Aria (High Elf, Paladin): 24/24 HP`, `Aria (High Elf / Paladin):`, or `Aria (Half-Elf - Paladin):`.
 * Ignores level tokens and avoids returning class-only single-segment headers.
 *
 * @param {string} memo
 * @returns {string}
 */
export function extractSpeciesFromMemo(memo) {
    const src = String(memo || '');
    const charMatch = src.match(/\[CHARACTER\]([\s\S]*?)\[\/CHARACTER\]/i);
    if (charMatch) {
        const body = charMatch[1]
            .replace(/<[^>]+>/g, '')
            .replace(/\(\([^)]*\)\)/g, '')
            .trim();
        if (body) {
            const explicitLineMatch = body.match(/(?:^|\n)\s*(?:[-*+•]\s*)?(?:\*\*|__)?(?:Species|Race|Ancestry)(?:\*\*|__)?\s*[:|=]\s*([^\n|;]+)/i);
            if (explicitLineMatch && explicitLineMatch[1]) {
                const explicit = cleanRaceDisplayName(explicitLineMatch[1], 80);
                if (explicit) return explicit;
            }

            const inlineMatch = body.match(/(?:\||;)\s*(?:\*\*|__)?(?:Species|Race|Ancestry)(?:\*\*|__)?\s*[:|=]\s*([^\n|;]+)/i);
            if (inlineMatch && inlineMatch[1]) {
                const inline = cleanRaceDisplayName(inlineMatch[1], 80);
                if (inline) return inline;
            }

            const lines = body.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
            const firstLine = lines[0] || '';
            const bounds = findFirstSingleParenGroup(firstLine);
            if (bounds) {
                const beforeParen = stripHeaderLineDecorations(firstLine.slice(0, bounds.openIdx));
                const afterParen = firstLine.slice(bounds.closeIdx + 1);
                if (beforeParen
                    && !NON_CHARACTER_HEADER_RX.test(beforeParen)
                    && /^\s*(?::|$|—|\||[-–]\s)/i.test(afterParen)) {
                    const insideParen = firstLine.slice(bounds.openIdx + 1, bounds.closeIdx);
                    const species = parseSpeciesFromMultiPartHeader(insideParen);
                    if (species) return species;
                }
            }
        }
    }

    const csMatch = src.match(/\[CLASS_SYSTEM\]([\s\S]*?)\[\/CLASS_SYSTEM\]/i);
    if (csMatch) {
        const csBody = csMatch[1]
            .replace(/<[^>]+>/g, '')
            .replace(/\(\([^)]*\)\)/g, '')
            .trim();
        const raceLine = csBody.match(/(?:^|\n)\s*Race\s*:\s*([^\n|]+)/i);
        if (raceLine && raceLine[1]) {
            const rawRace = raceLine[1].replace(/\s*\((?:Awakened|Latent)\)\s*$/i, '').trim();
            const parsed = cleanRaceDisplayName(rawRace, 80);
            if (parsed) return parsed;
        }
    }

    return '';
}

const PURE_GENDER_OR_FILLER_RACE_RX = /^(?:male|female|man|woman|boy|girl|nonbinary|non-binary|enby|person|young|old|tall|short|noble|adult|humanoid|mortal|unknown|none|n\/a|unspecified)$/i;
const BIO_SENTENCE_WORD_RX = /\b(?:is|are|was|were|has|have|had|with|from|born|who|that|she|he|they|her|his|their)\b/i;

/**
 * Extract the player character's species/race from a Lorebook Player Card bio's
 * `Species:` / `Race:` / `Ancestry:` section. Returns `''` when the bio lacks a
 * clear species label or prose species opener (never returns an entire sentence).
 *
 * @param {string} bio
 * @returns {string}
 */
export function extractSpeciesFromPlayerCardBio(bio) {
    const src = String(bio || '').replace(/<[^>]+>/g, ' ').trim();
    if (!src) return '';

    const lines = src.split(/\r?\n/);
    let sectionText = '';
    for (let i = 0; i < lines.length; i += 1) {
        const match = lines[i].match(/^\s*(?:#{1,4}\s*)?(?:\*\*|__)?(?:Species|Race|Ancestry)(?:\*\*|__)?\s*:\s*(.*)$/i);
        if (!match) continue;
        const inline = String(match[1] || '').trim();
        if (inline) {
            sectionText = inline;
            break;
        }
        for (let j = i + 1; j < lines.length; j += 1) {
            const nextLine = lines[j].trim();
            if (!nextLine) continue;
            if (/^(?:#{1,4}\s*)?(?:\*\*|__)?[A-Za-z][A-Za-z &/'-]{1,30}(?:\*\*|__)?\s*:/.test(nextLine)) {
                break;
            }
            sectionText = nextLine;
            break;
        }
        break;
    }

    if (!sectionText) return '';

    const cleanedLine = sectionText
        .replace(/^\s*[-*+•]\s*/, '')
        .replace(/[*_`~]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    const firstSentence = (cleanedLine.split(/[.!?](?:\s|$)/)[0] || '').trim();
    if (!firstSentence) return '';

    const wordCount = firstSentence.split(/\s+/).filter(Boolean).length;
    if (wordCount <= 4 && !BIO_SENTENCE_WORD_RX.test(firstSentence)) {
        const firstChunk = (firstSentence.split(/[,|/;]/)[0] || '')
            .replace(/\b(?:man|woman|male|female|boy|girl|nonbinary|non-binary|enby|person|youth)\b\s*$/i, '')
            .trim();
        if (firstChunk && !PURE_GENDER_OR_FILLER_RACE_RX.test(firstChunk)) {
            const cleaned = cleanRaceDisplayName(firstChunk, 80);
            if (cleaned && !PURE_GENDER_OR_FILLER_RACE_RX.test(cleaned)) return cleaned;
        }
    }

    const proseMatch = firstSentence.match(
        /(?:^|\b(?:is|was)\s+)(?:an?|the)\s+(?:(?:young|old|elderly|tall|short|slender|lithe|muscular|petite|striking|pale|dark-skinned|fair-skinned|lean|sturdy|proud|weathered|handsome|beautiful|average|ordinary|mature|youthful|adolescent|adult|middle-aged|graceful|rugged|slight|broad-shouldered|diminutive)\s+){0,3}([A-Za-z][A-Za-z'-]{1,24}(?:\s+[A-Za-z][A-Za-z'-]{1,24}){0,2}?)\s+(?:man|woman|male|female|boy|girl|youth|person|maiden|lady|gentleman|noble|noblewoman|nobleman|adventurer|warrior|mage|knight|rogue|paladin|cleric|ranger|bard|druid|monk|warlock|sorcerer|wizard|scholar|hunter|scout|mercenary|soldier|wanderer|traveler|child|teen|adult|individual|being|creature|hybrid|demihuman|beastkin|folk)\b/i,
    );
    if (proseMatch && proseMatch[1]) {
        const candidate = proseMatch[1].trim();
        if (candidate && !PURE_GENDER_OR_FILLER_RACE_RX.test(candidate)) {
            const cleaned = cleanRaceDisplayName(candidate, 80);
            if (cleaned && !PURE_GENDER_OR_FILLER_RACE_RX.test(cleaned)) return cleaned;
        }
    }

    return '';
}

/**
 * Extract the player character's species/race from the current memo first,
 * falling back to the active chat's Lorebook Player Card `Species:` section.
 *
 * @param {string} memo
 * @param {Record<string, any>|null} [settings]
 * @param {string} [chatId]
 * @returns {string}
 */
export function extractPcSpeciesFromContext(memo, settings = null, chatId = '') {
    const fromMemo = extractSpeciesFromMemo(memo);
    if (fromMemo) return fromMemo;
    const cid = String(chatId || '').trim();
    const bio = cid && settings?.chatStates?.[cid]?.playerCharacter?.bio;
    if (bio) {
        return extractSpeciesFromPlayerCardBio(bio);
    }
    return '';
}

/**
 * Extract species/race entries for companions listed in a `[PARTY]...[/PARTY]` block.
 * Returns `Array<{ name, raceName }>` for entries with explicit `Species:`/`Race:`
 * metadata or multi-part `Name (Race, Class)` / `Name (Race / Class)` headers.
 *
 * @param {string} memo
 * @returns {Array<{ name: string, raceName: string }>}
 */
export function extractPartySpeciesFromMemo(memo) {
    const src = String(memo || '');
    const partyMatch = src.match(/\[PARTY\]([\s\S]*?)\[\/PARTY\]/i);
    if (!partyMatch) return [];

    const body = partyMatch[1]
        .replace(/<[^>]+>/g, '')
        .replace(/\(\([^)]*\)\)/g, '');
    const lines = body.split(/\r?\n/);

    const entries = [];
    const byNameKey = new Map();
    let current = null;

    const recordEntry = (rawName, rawRace) => {
        const name = stripHeaderLineDecorations(rawName).slice(0, 60).trim();
        const raceName = cleanRaceDisplayName(rawRace, 80);
        if (!name || NON_CHARACTER_HEADER_RX.test(name)) return null;
        const key = normalizeSkillKey(name);
        if (!key) return null;
        let item = byNameKey.get(key);
        if (!item) {
            item = { name, raceName: raceName || '' };
            byNameKey.set(key, item);
            entries.push(item);
        } else if (raceName) {
            item.raceName = raceName;
        }
        return item;
    };

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || /^(?:none|empty|\(empty\)|n\/a|-+)$/i.test(line)) continue;

        const nameLineMatch = line.match(/^(?:[-*+•]\s*)?Name\s*:\s*([^\n|]+)/i);
        if (nameLineMatch && nameLineMatch[1]) {
            current = recordEntry(nameLineMatch[1], '');
            const inlineSpecies = line.match(/(?:\||\s)\s*(?:Species|Race)\s*[:=]\s*([^\n|;]+)/i);
            if (inlineSpecies && inlineSpecies[1] && current) {
                const race = cleanRaceDisplayName(inlineSpecies[1], 80);
                if (race) current.raceName = race;
            }
            continue;
        }

        const bounds = findFirstSingleParenGroup(line);
        if (bounds) {
            const beforeParen = stripHeaderLineDecorations(line.slice(0, bounds.openIdx));
            const insideParen = line.slice(bounds.openIdx + 1, bounds.closeIdx);
            const afterParen = line.slice(bounds.closeIdx + 1);
            if (beforeParen
                && !NON_CHARACTER_HEADER_RX.test(beforeParen)
                && /^\s*(?::|,|$|—|\||[-–]\s)/i.test(afterParen)) {
                const headerRace = parseSpeciesFromMultiPartHeader(insideParen);
                current = recordEntry(beforeParen, headerRace);
                const inlineSpecies = afterParen.match(/(?:^|\||—|[-–]|,|;|\s)\s*(?:Species|Race)\s*[:=]\s*([^\n|;]+)/i);
                if (inlineSpecies && inlineSpecies[1] && current) {
                    const explicitRace = cleanRaceDisplayName(inlineSpecies[1], 80);
                    if (explicitRace) current.raceName = explicitRace;
                }
                continue;
            }
        }

        const inlineLineSpecies = line.match(/^(?:[-*+•]\s*)?([^:\n(|]{1,60}?)\s*(?::|\||—)\s*(?:.*?\b)?(?:Species|Race)\s*[:=]\s*([^\n|;]+)/i);
        if (inlineLineSpecies && inlineLineSpecies[1] && inlineLineSpecies[2]) {
            const candidateName = stripHeaderLineDecorations(inlineLineSpecies[1]);
            if (candidateName && !NON_CHARACTER_HEADER_RX.test(candidateName)) {
                current = recordEntry(candidateName, inlineLineSpecies[2]);
                continue;
            }
        }

        const subSpecies = line.match(/^(?:[-*+•]\s*)?(?:Species|Race)\s*[:=]\s*([^\n|;]+)/i);
        if (subSpecies && subSpecies[1] && current) {
            const race = cleanRaceDisplayName(subSpecies[1], 80);
            if (race) current.raceName = race;
        }
    }

    return entries.filter(entry => entry.name && entry.raceName);
}

// ---------------------------------------------------------------------------
// Internal State & Roster Helpers
// ---------------------------------------------------------------------------

function ensureRaceHistory(subject) {
    if (!subject.raceHistory || typeof subject.raceHistory !== 'object' || Array.isArray(subject.raceHistory)) {
        subject.raceHistory = {};
    }
    return subject.raceHistory;
}

function ensureRaceRoster(subject) {
    if (!subject.raceRoster || typeof subject.raceRoster !== 'object' || Array.isArray(subject.raceRoster)) {
        subject.raceRoster = { evolutions: [], transformations: [] };
    }
    if (!Array.isArray(subject.raceRoster.evolutions)) subject.raceRoster.evolutions = [];
    if (!Array.isArray(subject.raceRoster.transformations)) subject.raceRoster.transformations = [];
    return subject.raceRoster;
}

function findRaceHistoryEntry(subject, nameOrId) {
    if (!subject?.raceHistory || typeof subject.raceHistory !== 'object') return null;
    const raw = cleanStr(nameOrId, 80);
    if (!raw) return null;
    const cleanName = sanitizeClassDisplayName(raw, 80) || raw;
    const id = slugifySkill(cleanName, '');
    if (id && subject.raceHistory[id]) return subject.raceHistory[id];
    const rawId = slugifySkill(raw, '');
    if (rawId && subject.raceHistory[rawId]) return subject.raceHistory[rawId];
    for (const entry of Object.values(subject.raceHistory)) {
        if (!entry) continue;
        if (id && entry.raceId === id) return entry;
        if (areClassNamesEquivalent(entry.name || entry.raceId, cleanName)) return entry;
    }
    return null;
}

function matchesActiveRace(subject, nameOrId) {
    if (!subject || typeof subject !== 'object') return false;
    const raw = cleanStr(nameOrId, 80);
    if (!raw) return false;
    const cleanName = sanitizeClassDisplayName(raw, 80) || raw;
    const id = slugifySkill(cleanName, '');
    if (subject.raceId && id && id === subject.raceId) return true;
    if (subject.raceName && areClassNamesEquivalent(cleanName, subject.raceName)) return true;
    if (subject.raceId && areClassNamesEquivalent(cleanName, subject.raceId)) return true;
    return false;
}

function getAmbitionTargetId(ambition) {
    if (!ambition || typeof ambition !== 'object') return '';
    return ambition.targetRaceId || ambition.targetClassId || '';
}

function ensureRaceHistoryEntry(subject, raceId, raceName, defaults = {}) {
    const history = ensureRaceHistory(subject);
    const existing = findRaceHistoryEntry(subject, raceId) || findRaceHistoryEntry(subject, raceName);
    if (existing) {
        const cleanName = sanitizeClassDisplayName(raceName, 80);
        if (cleanName && !existing.name) existing.name = cleanName;
        if (typeof existing.awakened !== 'boolean') existing.awakened = false;
        if (typeof existing.awakenedAt !== 'number') existing.awakenedAt = 0;
        if (typeof existing.reclaimLocked !== 'boolean') existing.reclaimLocked = false;
        if (typeof existing.reclaimSealedBy !== 'string') existing.reclaimSealedBy = '';
        if (typeof existing.reclaimReason !== 'string') existing.reclaimReason = '';
        if (typeof existing.reclaimUnlocked !== 'boolean') existing.reclaimUnlocked = false;
        return existing;
    }
    const cleanName = sanitizeClassDisplayName(raceName || raceId, 80) || cleanStr(raceName || raceId, 80);
    const id = slugifySkill(raceId || cleanName, '');
    if (!id) return null;
    const kindRaw = cleanStr(defaults.kind, 20).toLowerCase();
    const kind = VALID_RACE_KINDS.has(kindRaw) ? kindRaw : 'base';
    const awakened = defaults.awakened === true;
    const now = Number(defaults.now) || Date.now();
    history[id] = {
        raceId: id,
        name: cleanName || id,
        awakened,
        awakenedAt: awakened ? now : 0,
        kind,
        reclaimLocked: false,
        reclaimSealedBy: '',
        reclaimReason: '',
        reclaimUnlocked: false,
        lastActiveAt: now,
    };
    return history[id];
}

function findRaceRosterEntry(subject, nameOrId, bucketFilter = null) {
    const roster = ensureRaceRoster(subject);
    const cleanName = sanitizeClassDisplayName(nameOrId, 80) || cleanStr(nameOrId, 80);
    const id = slugifySkill(cleanName, '');
    const key = normalizeSkillKey(cleanName);
    if (!id && !key) return null;
    const buckets = bucketFilter ? [bucketFilter] : ['evolutions', 'transformations'];
    for (const bucket of buckets) {
        const list = roster[bucket];
        const found = list.find(item =>
            item && (
                (id && (item.raceId === id || item.formId === id || item.id === id))
                || (key && normalizeSkillKey(item.name) === key)
                || areClassNamesEquivalent(item.name || item.raceId || item.formId || item.id, cleanName)
            ),
        );
        if (found) return { bucket, item: found };
    }
    return null;
}

function findRaceRosterEntryReadonly(subject, nameOrId, bucketFilter = null) {
    const roster = subject?.raceRoster;
    if (!roster || typeof roster !== 'object') return null;
    const cleanName = sanitizeClassDisplayName(nameOrId, 80) || cleanStr(nameOrId, 80);
    const id = slugifySkill(cleanName, '');
    const key = normalizeSkillKey(cleanName);
    if (!id && !key) return null;
    const buckets = bucketFilter ? [bucketFilter] : ['evolutions', 'transformations'];
    for (const bucket of buckets) {
        const list = Array.isArray(roster[bucket]) ? roster[bucket] : [];
        const found = list.find(item =>
            item && (
                (id && (item.raceId === id || item.formId === id || item.id === id))
                || (key && normalizeSkillKey(item.name) === key)
                || areClassNamesEquivalent(item.name || item.raceId || item.formId || item.id, cleanName)
            ),
        );
        if (found) return { bucket, item: found };
    }
    return null;
}

function seedEvolutionsFromRegistry(subject, raceId, raceName, registry) {
    if (!registry || !raceId) return [];
    const card = findSkillRace(registry, raceId) || findSkillRace(registry, raceName);
    if (!card || !Array.isArray(card.evolutionSeeds) || !card.evolutionSeeds.length) return [];
    const seeded = [];
    for (const seed of card.evolutionSeeds) {
        if (!seed?.name) continue;
        const seedId = slugifySkill(seed.name, '');
        if (!seedId || seedId === raceId || areClassNamesEquivalent(seed.name, raceName)) continue;
        const entry = upsertEvolutionOption(subject, {
            name: seed.name,
            raceId: seedId,
            condition: seed.condition || `Awaken your ${card.name} heritage and complete an evolutionary trial.`,
            fromRaceId: raceId,
            status: 'available',
        });
        if (entry) seeded.push(entry);
    }
    return seeded;
}

function dropStaleEvolutionsForTransition(subject, oldRaceId, newRaceId, newRaceName, sanitizedNewName, registry) {
    const roster = ensureRaceRoster(subject);
    const oldCard = registry && oldRaceId ? findSkillRace(registry, oldRaceId) : null;
    const oldSeedIds = new Set((oldCard?.evolutionSeeds || []).map(seed => slugifySkill(seed?.name, '')).filter(Boolean));
    const droppedIds = new Set();

    roster.evolutions = roster.evolutions.filter(item => {
        if (!item) return false;
        const itemId = item.raceId || item.id || slugifySkill(item.name, '');
        const isTarget = itemId === newRaceId
            || areClassNamesEquivalent(item.name || itemId, newRaceName)
            || areClassNamesEquivalent(item.name || itemId, sanitizedNewName);
        if (isTarget) return false;

        const tiedToOld = oldRaceId && oldRaceId !== newRaceId && (
            (item.fromRaceId && item.fromRaceId === oldRaceId)
            || (!item.fromRaceId && oldSeedIds.has(itemId))
        );
        if (tiedToOld) {
            if (itemId) droppedIds.add(itemId);
            return false;
        }
        return true;
    });

    return droppedIds;
}

// ---------------------------------------------------------------------------
// 2. Deterministic Race, Evolution, Forced Race & Transformation Engine
// ---------------------------------------------------------------------------

/**
 * Set or initialize a character's active race (`subject.raceId`, `subject.raceName`),
 * ensuring `raceHistory[raceId]` exists and optionally seeding evolutions from `registry`.
 * Clears `subject.bloodlineAwakened` only when switching to a brand new race with
 * `options.resetAwakened === true`.
 *
 * @param {object} subject
 * @param {string} raceName
 * @param {object|null} [registry]
 * @param {{ resetAwakened?: boolean, evolutionsEnabled?: boolean, kind?: string, now?: number }} [options]
 * @returns {{ ok: boolean, raceId: string, raceName: string, subject: object }}
 */
export function setCharacterRace(subject, raceName, registry = null, options = {}) {
    if (!subject || typeof subject !== 'object') {
        return { ok: false, raceId: '', raceName: '', subject };
    }
    const rawName = cleanStr(raceName, 80);
    const cleanName = sanitizeClassDisplayName(rawName, 80) || rawName;
    if (!cleanName) {
        return { ok: false, raceId: '', raceName: '', subject };
    }

    const now = Number(options.now) || Date.now();
    const matchedHist = findRaceHistoryEntry(subject, cleanName);
    const resolvedName = matchedHist?.name || cleanName;
    const raceId = matchedHist?.raceId || slugifySkill(cleanName, 'race');
    if (!raceId) {
        return { ok: false, raceId: '', raceName: '', subject };
    }

    const oldRaceId = subject.raceId || '';
    const oldRaceName = subject.raceName || '';
    const isBrandNewRace = !oldRaceId
        || (oldRaceId !== raceId && !areClassNamesEquivalent(oldRaceName || oldRaceId, resolvedName));

    if (oldRaceId && oldRaceId !== raceId) {
        const oldHist = ensureRaceHistoryEntry(subject, oldRaceId, oldRaceName, { now });
        if (oldHist) {
            if (subject.bloodlineAwakened === true) oldHist.awakened = true;
            oldHist.lastActiveAt = now;
        }
    }

    subject.raceId = raceId;
    subject.raceName = resolvedName;

    const hist = ensureRaceHistoryEntry(subject, raceId, resolvedName, {
        kind: options.kind || 'base',
        now,
    });
    if (hist) {
        hist.name = resolvedName;
        hist.lastActiveAt = now;
    }

    if (options.resetAwakened === true && isBrandNewRace) {
        subject.bloodlineAwakened = false;
    } else if (typeof subject.bloodlineAwakened !== 'boolean') {
        subject.bloodlineAwakened = hist?.awakened === true;
    }

    const roster = ensureRaceRoster(subject);
    roster.evolutions = roster.evolutions.filter(item => {
        if (!item) return false;
        const itemId = item.raceId || item.id || slugifySkill(item.name, '');
        return itemId !== raceId && !areClassNamesEquivalent(item.name || itemId, resolvedName);
    });

    if (options.evolutionsEnabled === true && registry) {
        seedEvolutionsFromRegistry(subject, raceId, resolvedName, registry);
    }

    subject.updatedAt = now;
    pushEvent(subject, {
        type: 'race_set',
        raceId,
        raceName: resolvedName,
        at: now,
    });

    return { ok: true, raceId, raceName: resolvedName, subject };
}

/**
 * Ensure an uncompiled Draft (`compiled: false`) entry exists in `registry.races`
 * (or merge owners onto an existing Draft or compiled Race Card without ever
 * downgrading compiled data).
 *
 * @param {Record<string, any>|object} settingsOrRegistry
 * @param {string} raceId
 * @param {string} raceName
 * @param {{ ownerName?: string, owners?: Array<{ type?: string, name?: string }>, kind?: string, source?: string, now?: number }} [options]
 * @returns {object|null}
 */
export function registerRaceDraftInRegistry(settingsOrRegistry, raceId, raceName, options = {}) {
    if (!settingsOrRegistry || typeof settingsOrRegistry !== 'object') return null;
    const cleanName = cleanRaceDisplayName(raceName || raceId, 80)
        || sanitizeClassDisplayName(cleanStr(raceName || raceId, 80), 80)
        || cleanStr(raceName || raceId, 80);
    if (!cleanName) return null;
    const id = slugifySkill(raceId || cleanName, '');
    if (!id) return null;

    const kindRaw = cleanStr(options.kind, 20).toLowerCase();
    const kind = VALID_RACE_KINDS.has(kindRaw) ? kindRaw : 'base';

    const owners = [];
    const seenOwners = new Set();
    const pushOwner = (type, name) => {
        const cleanOwner = cleanStr(name, 80);
        if (!cleanOwner) return;
        const cleanType = cleanStr(type || 'character', 20).toLowerCase() || 'character';
        const ownerKey = `${cleanType}:${normalizeSkillKey(cleanOwner) || cleanOwner.toLowerCase()}`;
        if (seenOwners.has(ownerKey)) return;
        seenOwners.add(ownerKey);
        owners.push({ type: cleanType, name: cleanOwner });
    };

    if (options.ownerName) {
        pushOwner('character', options.ownerName);
    }
    if (Array.isArray(options.owners)) {
        for (const owner of options.owners) {
            if (owner && typeof owner === 'object' && owner.name) {
                pushOwner(owner.type || 'character', owner.name);
            }
        }
    }

    const res = upsertSkillRace(settingsOrRegistry, {
        id,
        name: cleanName,
        kind,
        compiled: false,
        source: cleanStr(options.source, 20) || 'memo',
        owners,
        updatedAt: Number(options.now) || Date.now(),
    }, { force: false });

    return res?.entry || null;
}

/**
 * Awaken the subject's active racial bloodline, updating `raceHistory` and
 * re-evaluating `raceAmbition`.
 *
 * @param {object} subject
 * @param {string} [reason]
 * @param {{ level?: number, registry?: object, now?: number }} [options]
 * @returns {{ ok: boolean, awakened: boolean, subject: object }}
 */
export function awakenCharacterBloodline(subject, reason = '', options = {}) {
    if (!subject || typeof subject !== 'object') {
        return { ok: false, awakened: false, subject };
    }
    const now = Number(options.now) || Date.now();
    subject.bloodlineAwakened = true;

    if (subject.raceId || subject.raceName) {
        const hist = ensureRaceHistoryEntry(
            subject,
            subject.raceId || subject.raceName,
            subject.raceName || subject.raceId,
            { awakened: true, now },
        );
        if (hist) {
            hist.awakened = true;
            hist.awakenedAt = hist.awakenedAt || now;
            hist.lastActiveAt = now;
        }
    }

    subject.updatedAt = now;
    pushEvent(subject, {
        type: 'bloodline_awakened',
        raceId: subject.raceId || '',
        raceName: subject.raceName || '',
        reason: cleanStr(reason, 200),
        at: now,
    });

    evaluateLineageAmbitionStatus(subject, { level: options.level, registry: options.registry });

    return { ok: true, awakened: true, subject };
}

/**
 * Evolve `subject` cleanly from their current race to `toRaceName` (no passive
 * stacking from prior races), updating `raceHistory`, pruning stale evolutions,
 * seeding new evolution options, clearing `forcedRaceArc`, and re-evaluating `raceAmbition`.
 *
 * @param {object} subject
 * @param {string} toRaceName
 * @param {object|null} [registry]
 * @param {{ cureForced?: boolean, evolutionsEnabled?: boolean, awakened?: boolean, level?: number, reason?: string, now?: number }} [options]
 * @returns {{ ok: boolean, oldRaceId: string, oldRaceName: string, newRaceId: string, newRaceName: string, ambitionFulfilled: boolean, subject: object }}
 */
export function evolveCharacterRace(subject, toRaceName, registry = null, options = {}) {
    if (!subject || typeof subject !== 'object' || !cleanStr(toRaceName, 80)) {
        return {
            ok: false,
            oldRaceId: subject?.raceId || '',
            oldRaceName: subject?.raceName || '',
            newRaceId: '',
            newRaceName: '',
            ambitionFulfilled: false,
            subject,
        };
    }

    const now = Number(options.now) || Date.now();
    const oldRaceId = subject.raceId || '';
    const oldRaceName = subject.raceName || '';
    const rawNewName = cleanStr(toRaceName, 80);
    const sanitizedNewName = sanitizeClassDisplayName(rawNewName, 80) || rawNewName;
    const matchedHist = findRaceHistoryEntry(subject, sanitizedNewName);
    const newRaceName = matchedHist?.name || sanitizedNewName;
    const newRaceId = matchedHist?.raceId || slugifySkill(sanitizedNewName, 'race');
    if (!newRaceId || !newRaceName) {
        return {
            ok: false,
            oldRaceId,
            oldRaceName,
            newRaceId: '',
            newRaceName: '',
            ambitionFulfilled: false,
            subject,
        };
    }

    if (oldRaceId) {
        const oldHist = ensureRaceHistoryEntry(subject, oldRaceId, oldRaceName, { now });
        if (oldHist) {
            if (subject.bloodlineAwakened === true) oldHist.awakened = true;
            oldHist.lastActiveAt = now;
        }
    }

    subject.raceId = newRaceId;
    subject.raceName = newRaceName;
    const newHist = ensureRaceHistoryEntry(subject, newRaceId, newRaceName, {
        kind: 'evolution',
        now,
    });
    if (newHist) {
        newHist.name = newRaceName;
        newHist.kind = 'evolution';
        newHist.reclaimLocked = false;
        newHist.reclaimSealedBy = '';
        newHist.reclaimReason = '';
        newHist.reclaimUnlocked = false;
        newHist.lastActiveAt = now;
        if (options.awakened === true) {
            newHist.awakened = true;
            newHist.awakenedAt = newHist.awakenedAt || now;
        }
    }
    subject.bloodlineAwakened = options.awakened === true || newHist?.awakened === true;

    if (subject.forcedRaceArc && options.cureForced !== false) {
        subject.forcedRaceArc = null;
    }

    const droppedEvolutionIds = dropStaleEvolutionsForTransition(
        subject,
        oldRaceId,
        newRaceId,
        newRaceName,
        sanitizedNewName,
        registry,
    );
    if (options.evolutionsEnabled !== false && registry) {
        seedEvolutionsFromRegistry(subject, newRaceId, newRaceName, registry);
    }

    let ambitionFulfilled = false;
    if (subject.raceAmbition) {
        const ambTargetId = getAmbitionTargetId(subject.raceAmbition);
        const targetKey = normalizeSkillKey(subject.raceAmbition.targetName);
        const newKey = normalizeSkillKey(newRaceName);
        if (ambTargetId === newRaceId
            || (targetKey && targetKey === newKey)
            || areClassNamesEquivalent(subject.raceAmbition.targetName, newRaceName)) {
            subject.raceAmbition = null;
            ambitionFulfilled = true;
        } else if (droppedEvolutionIds.has(ambTargetId)) {
            subject.raceAmbition.status = 'blocked';
            subject.raceAmbition.blockedReason = `Evolved away from prerequisite species ${oldRaceName} — needs an alternate path.`;
        } else {
            evaluateLineageAmbitionStatus(subject, { level: options.level, registry });
        }
    }

    subject.updatedAt = now;
    pushEvent(subject, {
        type: 'race_evolution',
        oldRaceId,
        oldRaceName,
        newRaceId,
        newRaceName,
        reason: cleanStr(options.reason, 200),
        ambitionFulfilled,
        at: now,
    });

    return {
        ok: true,
        oldRaceId,
        oldRaceName,
        newRaceId,
        newRaceName,
        ambitionFulfilled,
        subject,
    };
}

/**
 * Apply a forced species transformation (curse, polymorph, ritual, corruption),
 * sealing the outgoing race in `raceHistory` until reclaimed and setting `forcedRaceArc`.
 *
 * @param {object} subject
 * @param {string} toRaceName
 * @param {string} [cause]
 * @param {object|null} [registry]
 * @param {{ evolutionsEnabled?: boolean, level?: number, now?: number }} [options]
 * @returns {{ ok: boolean, oldRaceId: string, oldRaceName: string, newRaceId: string, newRaceName: string, subject: object }}
 */
export function applyForcedRaceChange(subject, toRaceName, cause = '', registry = null, options = {}) {
    if (!subject || typeof subject !== 'object' || !cleanStr(toRaceName, 80)) {
        return {
            ok: false,
            oldRaceId: subject?.raceId || '',
            oldRaceName: subject?.raceName || '',
            newRaceId: '',
            newRaceName: '',
            subject,
        };
    }

    const now = Number(options.now) || Date.now();
    const oldRaceId = subject.raceId || '';
    const oldRaceName = subject.raceName || '';
    const rawNewName = cleanStr(toRaceName, 80);
    const sanitizedNewName = sanitizeClassDisplayName(rawNewName, 80) || rawNewName;
    const matchedHist = findRaceHistoryEntry(subject, sanitizedNewName);
    const newRaceName = matchedHist?.name || sanitizedNewName;
    const newRaceId = matchedHist?.raceId || slugifySkill(sanitizedNewName, 'race');
    const cleanCause = cleanStr(cause, 240);

    if (!newRaceId || !newRaceName) {
        return { ok: false, oldRaceId, oldRaceName, newRaceId: '', newRaceName: '', subject };
    }

    if (oldRaceId) {
        const oldHist = ensureRaceHistoryEntry(subject, oldRaceId, oldRaceName, { now });
        if (oldHist) {
            if (subject.bloodlineAwakened === true) oldHist.awakened = true;
            oldHist.lastActiveAt = now;
            if (oldRaceId !== newRaceId) {
                oldHist.reclaimLocked = true;
                oldHist.reclaimSealedBy = newRaceId;
                oldHist.reclaimReason = cleanCause;
                oldHist.reclaimUnlocked = false;
            }
        }
    }

    subject.forcedRaceArc = {
        raceId: newRaceId,
        raceName: newRaceName,
        priorRaceId: oldRaceId,
        priorRaceName: oldRaceName,
        cause: cleanCause,
        startedAt: now,
    };

    subject.raceId = newRaceId;
    subject.raceName = newRaceName;
    subject.bloodlineAwakened = matchedHist?.awakened === true;

    const newHist = ensureRaceHistoryEntry(subject, newRaceId, newRaceName, {
        kind: 'forced',
        now,
    });
    if (newHist) {
        newHist.name = newRaceName;
        newHist.kind = 'forced';
        newHist.reclaimLocked = false;
        newHist.reclaimSealedBy = '';
        newHist.reclaimReason = '';
        newHist.reclaimUnlocked = false;
        newHist.lastActiveAt = now;
    }

    dropStaleEvolutionsForTransition(subject, oldRaceId, newRaceId, newRaceName, sanitizedNewName, registry);
    if (options.evolutionsEnabled !== false && registry) {
        seedEvolutionsFromRegistry(subject, newRaceId, newRaceName, registry);
    }

    if (subject.raceAmbition) {
        if (getAmbitionTargetId(subject.raceAmbition) === newRaceId
            || normalizeSkillKey(subject.raceAmbition.targetName) === normalizeSkillKey(newRaceName)
            || areClassNamesEquivalent(subject.raceAmbition.targetName, newRaceName)) {
            subject.raceAmbition = null;
        } else {
            evaluateLineageAmbitionStatus(subject, { level: options.level, registry });
        }
    }

    subject.updatedAt = now;
    pushEvent(subject, {
        type: 'forced_race_change',
        oldRaceId,
        oldRaceName,
        newRaceId,
        newRaceName,
        cause: cleanCause,
        at: now,
    });

    return { ok: true, oldRaceId, oldRaceName, newRaceId, newRaceName, subject };
}

/**
 * Unseal a sealed race entry in `subject.raceHistory` (`reclaimUnlocked = true`)
 * and complete matching reclaim `raceAmbition` narrative milestones (resolving their
 * active hooks).
 *
 * @param {object} subject
 * @param {string} raceNameOrId
 * @param {string} [reason]
 * @param {{ level?: number, registry?: object, now?: number }} [options]
 * @returns {{ ok: boolean, unlocked: boolean, history: object|null, subject: object }}
 */
export function unlockReclaimRace(subject, raceNameOrId, reason = '', options = {}) {
    if (!subject || typeof subject !== 'object') {
        return { ok: false, unlocked: false, history: null, subject };
    }
    const hist = findRaceHistoryEntry(subject, raceNameOrId);
    if (!hist || hist.reclaimLocked !== true) {
        return { ok: false, unlocked: false, history: hist || null, subject };
    }

    const now = Number(options.now) || Date.now();
    hist.reclaimUnlocked = true;
    subject.updatedAt = now;

    if (subject.raceAmbition && (
        getAmbitionTargetId(subject.raceAmbition) === hist.raceId
        || areClassNamesEquivalent(subject.raceAmbition.targetName, hist.name)
    )) {
        for (const step of (subject.raceAmbition.steps || [])) {
            if (step.type === 'narrative' && !step.done) {
                step.done = true;
                step.completedNote = cleanStr(reason || 'Reclaimed in story', 200);
                if (Array.isArray(step.hooks)) {
                    for (const hook of step.hooks) {
                        if (hook && hook.status === 'active') {
                            hook.status = 'resolved';
                            hook.closedReason = 'Milestone completed';
                            hook.updatedAt = now;
                        }
                    }
                }
            }
        }
        subject.raceAmbition.blockedReason = '';
        subject.raceAmbition.updatedAt = now;
        evaluateLineageAmbitionStatus(subject, { level: options.level, registry: options.registry });
    }

    pushEvent(subject, {
        type: 'race_reclaimed',
        raceId: hist.raceId,
        raceName: hist.name,
        reason: cleanStr(reason, 200),
        at: now,
    });

    return { ok: true, unlocked: true, history: hist, subject };
}

/**
 * Reclaim a prior race sealed by a forced species change (when unsealed, when a
 * matching reclaim `raceAmbition` is `'ready'`, or when `options.sandboxBypass === true`),
 * restoring saved `awakened` state from history and clearing `forcedRaceArc`.
 *
 * @param {object} subject
 * @param {string} raceNameOrId
 * @param {object|null} [registry]
 * @param {{ sandboxBypass?: boolean, cureForced?: boolean, evolutionsEnabled?: boolean, level?: number, reason?: string, now?: number }} [options]
 * @returns {object}
 */
export function reclaimCharacterRace(subject, raceNameOrId, registry = null, options = {}) {
    if (!subject || typeof subject !== 'object') {
        return { ok: false, blocked: false, subject };
    }
    const hist = findRaceHistoryEntry(subject, raceNameOrId);
    if (!hist) {
        return { ok: false, notFound: true, blocked: false, subject };
    }

    const now = Number(options.now) || Date.now();
    const isPinnedReady = Boolean(
        subject.raceAmbition
        && subject.raceAmbition.status === 'ready'
        && (getAmbitionTargetId(subject.raceAmbition) === hist.raceId
            || areClassNamesEquivalent(subject.raceAmbition.targetName, hist.name)),
    );

    if (hist.reclaimLocked === true) {
        const eligible = hist.reclaimUnlocked === true || isPinnedReady || options.sandboxBypass === true;
        if (!eligible) {
            return {
                ok: false,
                blocked: true,
                reason: `${hist.name} is sealed by a forced transformation — reclaim or unlock it first.`,
                history: hist,
                subject,
            };
        }
    }

    const oldRaceId = subject.raceId || '';
    const oldRaceName = subject.raceName || '';
    if (oldRaceId && oldRaceId !== hist.raceId) {
        const oldHist = ensureRaceHistoryEntry(subject, oldRaceId, oldRaceName, { now });
        if (oldHist) {
            if (subject.bloodlineAwakened === true) oldHist.awakened = true;
            oldHist.lastActiveAt = now;
        }
    }

    subject.raceId = hist.raceId;
    subject.raceName = hist.name;
    subject.bloodlineAwakened = hist.awakened === true;

    hist.reclaimLocked = false;
    hist.reclaimSealedBy = '';
    hist.reclaimReason = '';
    hist.reclaimUnlocked = false;
    hist.lastActiveAt = now;

    if (subject.forcedRaceArc && options.cureForced !== false) {
        subject.forcedRaceArc = null;
    }

    dropStaleEvolutionsForTransition(subject, oldRaceId, hist.raceId, hist.name, hist.name, registry);
    if (options.evolutionsEnabled !== false && registry) {
        seedEvolutionsFromRegistry(subject, hist.raceId, hist.name, registry);
    }

    let ambitionFulfilled = false;
    if (subject.raceAmbition) {
        if (getAmbitionTargetId(subject.raceAmbition) === hist.raceId
            || normalizeSkillKey(subject.raceAmbition.targetName) === normalizeSkillKey(hist.name)
            || areClassNamesEquivalent(subject.raceAmbition.targetName, hist.name)) {
            subject.raceAmbition = null;
            ambitionFulfilled = true;
        } else {
            evaluateLineageAmbitionStatus(subject, { level: options.level, registry });
        }
    }

    subject.updatedAt = now;
    pushEvent(subject, {
        type: 'race_reclaimed',
        oldRaceId,
        oldRaceName,
        newRaceId: hist.raceId,
        newRaceName: hist.name,
        awakened: subject.bloodlineAwakened,
        reason: cleanStr(options.reason, 200),
        ambitionFulfilled,
        at: now,
    });

    return {
        ok: true,
        raceId: hist.raceId,
        raceName: hist.name,
        awakened: subject.bloodlineAwakened,
        ambitionFulfilled,
        subject,
    };
}

/**
 * Deduplicated upsert on `subject.raceRoster.evolutions`.
 * Never adds the currently active race to `evolutions`.
 *
 * @param {object} subject
 * @param {object} rawItem
 * @returns {object|null}
 */
export function upsertEvolutionOption(subject, rawItem) {
    if (!subject || typeof subject !== 'object') return null;
    const roster = ensureRaceRoster(subject);
    const rawName = cleanStr(rawItem?.name, 80);
    const name = sanitizeClassDisplayName(rawName, 80) || rawName;
    const raceId = slugifySkill(rawItem?.raceId ? (sanitizeClassDisplayName(rawItem.raceId, 80) || rawItem.raceId) : name, '');
    if (!name || !raceId) return null;

    if (matchesActiveRace(subject, name) || matchesActiveRace(subject, raceId)) {
        return null;
    }

    const hit = findRaceRosterEntry(subject, name, 'evolutions') || findRaceRosterEntry(subject, raceId, 'evolutions');
    const existing = hit?.item || null;
    if (existing) {
        const cleanExistingName = sanitizeClassDisplayName(existing.name, 80);
        if (cleanExistingName && cleanExistingName !== existing.name) {
            existing.name = cleanExistingName;
            const cleanSlug = slugifySkill(cleanExistingName, '');
            if (cleanSlug) {
                existing.raceId = cleanSlug;
                existing.id = cleanSlug;
            }
        }
        if (rawItem.condition) existing.condition = cleanStr(rawItem.condition, 240);
        if (rawItem.status) {
            if (rawItem.status === 'ready') existing.status = 'ready';
            else if (rawItem.status === 'lost') existing.status = 'lost';
            else if (existing.status !== 'ready' || rawItem.forceStatus === true) existing.status = rawItem.status;
        }
        if (typeof rawItem.gmReady === 'boolean') {
            existing.gmReady = rawItem.gmReady || (existing.gmReady === true && rawItem.status !== 'lost');
        }
        if (rawItem.reason != null && (rawItem.reason !== '' || rawItem.status === 'available')) {
            existing.reason = cleanStr(rawItem.reason, 240);
        }
        if (rawItem.fromRaceId) existing.fromRaceId = slugifySkill(rawItem.fromRaceId, '');
        return existing;
    }

    const entry = {
        id: raceId,
        raceId,
        name,
        condition: cleanStr(rawItem?.condition, 240),
        fromRaceId: rawItem?.fromRaceId ? slugifySkill(rawItem.fromRaceId, '') : '',
        status: rawItem?.status || 'available',
        gmReady: rawItem?.gmReady === true,
        reason: cleanStr(rawItem?.reason, 240),
        addedAt: Number(rawItem?.addedAt) || Date.now(),
    };
    roster.evolutions.push(entry);
    return entry;
}

/**
 * Deduplicated upsert on `subject.raceRoster.transformations`.
 *
 * @param {object} subject
 * @param {object} rawItem
 * @returns {object|null}
 */
export function upsertTransformationOption(subject, rawItem) {
    if (!subject || typeof subject !== 'object') return null;
    const roster = ensureRaceRoster(subject);
    const rawName = cleanStr(rawItem?.name, 80);
    const name = sanitizeClassDisplayName(rawName, 80) || rawName;
    const formId = slugifySkill(
        rawItem?.formId || rawItem?.id
            ? (sanitizeClassDisplayName(rawItem.formId || rawItem.id, 80) || (rawItem.formId || rawItem.id))
            : name,
        '',
    );
    if (!name || !formId) return null;

    const hit = findRaceRosterEntry(subject, name, 'transformations') || findRaceRosterEntry(subject, formId, 'transformations');
    const existing = hit?.item || null;
    if (existing) {
        const cleanExistingName = sanitizeClassDisplayName(existing.name, 80);
        if (cleanExistingName && cleanExistingName !== existing.name) {
            existing.name = cleanExistingName;
            const cleanSlug = slugifySkill(cleanExistingName, '');
            if (cleanSlug) {
                existing.formId = cleanSlug;
                existing.id = cleanSlug;
            }
        }
        if (rawItem.condition) existing.condition = cleanStr(rawItem.condition, 240);
        if (typeof rawItem.replaceSkills === 'boolean') existing.replaceSkills = rawItem.replaceSkills;
        if (rawItem.status) {
            if (rawItem.status === 'unlocked') {
                existing.status = 'unlocked';
            } else if (rawItem.status === 'ready') {
                if (existing.status !== 'unlocked' || rawItem.forceStatus === true) existing.status = 'ready';
            } else if (rawItem.status === 'lost') {
                existing.status = 'lost';
            } else if ((existing.status !== 'ready' && existing.status !== 'unlocked') || rawItem.forceStatus === true) {
                existing.status = rawItem.status;
            }
        }
        if (typeof rawItem.gmReady === 'boolean') {
            existing.gmReady = rawItem.gmReady || (existing.gmReady === true && rawItem.status !== 'lost');
        }
        if (rawItem.reason != null && (rawItem.reason !== '' || rawItem.status === 'available' || rawItem.status === 'unlocked')) {
            existing.reason = cleanStr(rawItem.reason, 240);
        }
        return existing;
    }

    const entry = {
        id: formId,
        formId,
        name,
        condition: cleanStr(rawItem?.condition, 240),
        status: rawItem?.status || 'available',
        gmReady: rawItem?.gmReady === true,
        ...(typeof rawItem?.replaceSkills === 'boolean' ? { replaceSkills: rawItem.replaceSkills } : {}),
        reason: cleanStr(rawItem?.reason, 240),
        addedAt: Number(rawItem?.addedAt) || Date.now(),
    };
    roster.transformations.push(entry);
    return entry;
}

/**
 * Activate a transformation form on `subject` if unlocked/ready (or when
 * `options.autoUnlock === true` or `options.sandboxBypass === true`).
 *
 * @param {object} subject
 * @param {string} formNameOrId
 * @param {object|null} [registry]
 * @param {{ autoUnlock?: boolean, sandboxBypass?: boolean, level?: number, reason?: string, now?: number }} [options]
 * @returns {{ ok: boolean, blocked?: boolean, reason?: string, formId: string, formName: string, form: object|null, subject: object }}
 */
export function setActiveTransformationForm(subject, formNameOrId, registry = null, options = {}) {
    if (!subject || typeof subject !== 'object') {
        return { ok: false, formId: '', formName: '', form: null, subject };
    }
    const raw = cleanStr(formNameOrId, 80);
    const cleanInput = sanitizeClassDisplayName(raw, 80) || raw;
    if (!cleanInput) {
        return { ok: false, formId: '', formName: '', form: null, subject };
    }

    const now = Number(options.now) || Date.now();
    const rosterHit = findRaceRosterEntry(subject, cleanInput, 'transformations');
    const rosterEntry = rosterHit?.item || null;
    const form = registry ? findSkillForm(registry, cleanInput) : null;

    const formId = form?.id || rosterEntry?.formId || rosterEntry?.id || slugifySkill(cleanInput, 'form');
    const formName = form?.name || rosterEntry?.name || cleanInput;

    if (rosterEntry?.status === 'lost' && options.autoUnlock !== true && options.sandboxBypass !== true) {
        return {
            ok: false,
            blocked: true,
            reason: rosterEntry.reason || `${formName} is lost.`,
            formId,
            formName,
            form: form || null,
            subject,
        };
    }

    const isUnlockedOrReady = rosterEntry?.status === 'unlocked'
        || rosterEntry?.status === 'ready'
        || rosterEntry?.gmReady === true;
    const isAmbitionReady = Boolean(
        subject.raceAmbition
        && subject.raceAmbition.status === 'ready'
        && (getAmbitionTargetId(subject.raceAmbition) === formId
            || areClassNamesEquivalent(subject.raceAmbition.targetName, formName)),
    );

    if (!isUnlockedOrReady && !isAmbitionReady && options.autoUnlock !== true && options.sandboxBypass !== true) {
        return {
            ok: false,
            blocked: true,
            reason: `${formName} is not unlocked yet.`,
            formId,
            formName,
            form: form || null,
            subject,
        };
    }

    subject.activeFormId = formId;
    subject.activeFormName = formName;

    upsertTransformationOption(subject, {
        name: formName,
        formId,
        status: 'unlocked',
        forceStatus: true,
        ...(typeof form?.replaceSkills === 'boolean' ? { replaceSkills: form.replaceSkills } : {}),
        addedAt: now,
    });

    if (subject.raceAmbition && (
        getAmbitionTargetId(subject.raceAmbition) === formId
        || normalizeSkillKey(subject.raceAmbition.targetName) === normalizeSkillKey(formName)
        || areClassNamesEquivalent(subject.raceAmbition.targetName, formName)
    )) {
        subject.raceAmbition = null;
    } else {
        evaluateLineageAmbitionStatus(subject, { level: options.level, registry });
    }

    subject.updatedAt = now;
    pushEvent(subject, {
        type: 'transformation_active',
        formId,
        formName,
        reason: cleanStr(options.reason, 200),
        at: now,
    });

    return {
        ok: true,
        formId,
        formName,
        form: form || null,
        subject,
    };
}

/**
 * Clear any active transformation form on `subject`.
 *
 * @param {object} subject
 * @param {{ reason?: string, now?: number }} [options]
 * @returns {{ ok: boolean, cleared: boolean, previousFormName: string, subject: object }}
 */
export function clearActiveTransformationForm(subject, options = {}) {
    if (!subject || typeof subject !== 'object') {
        return { ok: false, cleared: false, previousFormName: '', subject };
    }
    const now = Number(options.now) || Date.now();
    const previousFormId = subject.activeFormId || '';
    const previousFormName = subject.activeFormName || '';
    const cleared = Boolean(previousFormId || previousFormName);

    subject.activeFormId = '';
    subject.activeFormName = '';
    subject.updatedAt = now;

    if (cleared) {
        pushEvent(subject, {
            type: 'transformation_ended',
            formId: previousFormId,
            formName: previousFormName,
            reason: cleanStr(options.reason, 200),
            at: now,
        });
    }

    return { ok: true, cleared, previousFormName, subject };
}

// ---------------------------------------------------------------------------
// 3. Lineage & Form Ambition + Hidden Hook Engine
// ---------------------------------------------------------------------------

const LINEAGE_CONTENT_STOP_WORDS = new Set([
    'the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'your', 'their',
    'have', 'has', 'had', 'was', 'were', 'are', 'been', 'will', 'would', 'could',
    'should', 'about', 'through', 'over', 'under', 'class', 'race', 'lineage',
    'form', 'bloodline', 'step', 'milestone', 'ambition', 'progress', 'complete',
    'completed', 'finish', 'finished', 'done', 'reach', 'earn', 'become', 'path',
    'trial',
]);

function lineageContentWords(text) {
    const words = String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(word => word.length >= 3 && !LINEAGE_CONTENT_STOP_WORDS.has(word));
    return new Set(words);
}

function lineageContentOverlapStats(a, b) {
    const setA = lineageContentWords(a);
    const setB = lineageContentWords(b);
    if (!setA.size || !setB.size) return { hits: 0, ratio: 0 };
    let hits = 0;
    for (const word of setA) {
        if (setB.has(word)) hits += 1;
    }
    return {
        hits,
        ratio: hits / Math.max(1, Math.min(setA.size, setB.size)),
    };
}

function normalizeSummaryForMatch(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function matchesLineageAmbitionTarget(ambition, targetName) {
    const cleanName = sanitizeClassDisplayName(cleanStr(targetName, 80), 80) || cleanStr(targetName, 80);
    if (!cleanName) return true;
    if (!ambition) return false;
    const targetId = getAmbitionTargetId(ambition);
    const resolvedTargetName = ambition.targetName || '';
    const candId = slugifySkill(cleanName, '');
    const candKey = normalizeSkillKey(cleanName);
    if (candId && targetId && candId === targetId) return true;
    if (candKey && resolvedTargetName && normalizeSkillKey(resolvedTargetName) === candKey) return true;
    if (resolvedTargetName && areClassNamesEquivalent(resolvedTargetName, cleanName)) return true;
    if (targetId && areClassNamesEquivalent(targetId, cleanName)) return true;
    return false;
}

function findAmbitionStepById(steps, stepId) {
    const cleanStepId = cleanStr(stepId, 60);
    if (!cleanStepId || !Array.isArray(steps)) return null;
    const lower = cleanStepId.toLowerCase();
    const slug = slugifySkill(cleanStepId, '');
    return steps.find(step => step && (
        String(step.id || '').toLowerCase() === lower
        || (slug && slugifySkill(step.id, '') === slug)
    )) || null;
}

function buildDefaultLineageAmbitionSteps(subject, targetName, targetRaceId, kind, rosterEntry, registry) {
    const steps = [];
    const activeRaceName = subject?.raceName || '';
    const activeRaceId = subject?.raceId || '';

    if (kind === 'reclaim_race') {
        const hist = findRaceHistoryEntry(subject, targetRaceId) || findRaceHistoryEntry(subject, targetName);
        const sealReason = cleanStr(hist?.reclaimReason || subject?.forcedRaceArc?.cause || '', 180);
        const sealedBy = hist?.reclaimSealedBy || subject?.forcedRaceArc?.raceName || '';
        steps.push({
            id: 'break-forced-seal',
            label: sealReason
                ? cleanStr(`Break or overcome the forced transformation (${sealReason})`, 200)
                : cleanStr(`Break the forced bind${sealedBy ? ` of ${sealedBy}` : ''} sealing ${targetName}`, 200),
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
            hooks: [],
        });
        steps.push({
            id: 'reaffirm-lineage',
            label: cleanStr(`Reclaim your ${targetName} bloodline through cleansing, ritual, or a proving deed`, 200),
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
            hooks: [],
        });
        return steps;
    }

    const raceCard = registry ? findSkillRace(registry, targetRaceId || targetName) : null;
    const activeCard = activeRaceId && registry ? findSkillRace(registry, activeRaceId) : null;
    const condition = cleanStr(
        rosterEntry?.condition
            || activeCard?.evolutionSeeds?.find(s => slugifySkill(s?.name, '') === targetRaceId)?.condition
            || '',
        200,
    );

    if (kind === 'evolution' && activeRaceId) {
        steps.push({
            id: `awaken-${activeRaceId}`,
            label: `Awaken your ${activeRaceName || activeRaceId} bloodline`,
            type: 'mechanical',
            done: false,
            rule: { kind: 'bloodline_awakened', raceId: activeRaceId },
            completedNote: '',
            hooks: [],
        });
        steps.push({
            id: 'evolution-catalyst',
            label: condition || `Complete the evolutionary trial or catalyst to ascend into ${targetName}`,
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
            hooks: [],
        });
        return steps;
    }

    if (kind === 'transformation') {
        steps.push({
            id: 'attune-form',
            label: condition || `Attune to or obtain the catalyst of the ${targetName} transformation`,
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
            hooks: [],
        });
        steps.push({
            id: 'stabilize-form',
            label: `Endure a decisive trial to master and stabilize ${targetName}`,
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
            hooks: [],
        });
        return steps;
    }

    const minLevel = Math.max(2, Math.round(Number(raceCard?.awakened?.minLevel) || 2));
    steps.push({
        id: `reach-level-${minLevel}`,
        label: `Reach Level ${minLevel}+`,
        type: 'mechanical',
        done: false,
        rule: { kind: 'level', min: minLevel },
        completedNote: '',
        hooks: [],
    });
    steps.push({
        id: 'fulfill-lineage-path',
        label: condition || `Uncover a mentor, relic, or catalyst tied to ${targetName}`,
        type: 'narrative',
        done: false,
        rule: null,
        completedNote: '',
        hooks: [],
    });
    steps.push({
        id: 'prove-lineage',
        label: `Complete a defining trial worthy of ${targetName}`,
        type: 'narrative',
        done: false,
        rule: null,
        completedNote: '',
        hooks: [],
    });

    return steps;
}

/**
 * Pin a race evolution, transformation form, or reclaim race target on
 * `subject.raceAmbition` with 2–4 concrete steps.
 *
 * @param {object} subject
 * @param {string} targetName
 * @param {{ kind?: 'evolution'|'transformation'|'reclaim_race'|'custom', steps?: object[], registry?: object, level?: number, now?: number }} [options]
 * @returns {{ ok: boolean, ambition: object|null, subject: object }}
 */
export function setLineageAmbition(subject, targetName, options = {}) {
    if (!subject || typeof subject !== 'object') {
        return { ok: false, ambition: null, subject };
    }
    const cleanTarget = sanitizeClassDisplayName(targetName, 80) || cleanStr(targetName, 80);
    if (!cleanTarget) {
        return { ok: false, ambition: null, subject };
    }

    const now = Number(options.now) || Date.now();
    const sealedHist = findRaceHistoryEntry(subject, cleanTarget);
    const rosterHit = findRaceRosterEntry(subject, cleanTarget);
    const targetRaceId = sealedHist?.raceId
        || rosterHit?.item?.raceId
        || rosterHit?.item?.formId
        || rosterHit?.item?.id
        || slugifySkill(cleanTarget, 'lineage');
    const resolvedTargetName = sealedHist?.name || rosterHit?.item?.name || cleanTarget;

    const rawKind = cleanStr(options.kind, 20).toLowerCase();
    const inferredKind = VALID_LINEAGE_AMBITION_KINDS.has(rawKind)
        ? rawKind
        : (sealedHist?.reclaimLocked === true ? 'reclaim_race'
            : rosterHit?.bucket === 'evolutions' ? 'evolution'
                : rosterHit?.bucket === 'transformations' ? 'transformation'
                    : (options.registry && findSkillForm(options.registry, cleanTarget) ? 'transformation' : 'custom'));

    let steps;
    if (Array.isArray(options.steps) && options.steps.length) {
        steps = options.steps.slice(0, 6).map((step, idx) => ({
            id: cleanStr(step.id || `step-${idx + 1}`, 60),
            label: cleanStr(step.label, 240),
            type: step.type === 'mechanical' ? 'mechanical' : 'narrative',
            done: step.done === true,
            rule: step.type === 'mechanical' && step.rule && typeof step.rule === 'object' ? cloneJson(step.rule) : null,
            completedNote: cleanStr(step.completedNote, 200),
            hooks: Array.isArray(step.hooks) ? cloneJson(step.hooks) : [],
        })).filter(step => step.label);
    } else {
        steps = buildDefaultLineageAmbitionSteps(
            subject,
            resolvedTargetName,
            targetRaceId,
            inferredKind,
            rosterHit?.item || null,
            options.registry,
        );
    }

    subject.raceAmbition = {
        targetName: resolvedTargetName,
        targetRaceId,
        targetClassId: targetRaceId,
        kind: inferredKind,
        steps,
        hooks: [],
        status: 'active',
        blockedReason: '',
        setAt: now,
        updatedAt: now,
    };
    subject.updatedAt = now;

    evaluateLineageAmbitionStatus(subject, { level: options.level, registry: options.registry });
    pushEvent(subject, {
        type: 'lineage_ambition_set',
        targetName: resolvedTargetName,
        targetRaceId,
        kind: inferredKind,
        status: subject.raceAmbition.status,
        at: now,
    });

    return { ok: true, ambition: subject.raceAmbition, subject };
}

/**
 * Clear the currently pinned `subject.raceAmbition`.
 *
 * @param {object} subject
 * @returns {{ ok: boolean, cleared: boolean, subject: object }}
 */
export function clearLineageAmbition(subject) {
    if (!subject || typeof subject !== 'object') {
        return { ok: false, cleared: false, subject };
    }
    const had = !!subject.raceAmbition;
    const prevName = subject.raceAmbition?.targetName || '';
    subject.raceAmbition = null;
    subject.updatedAt = Date.now();
    if (had) {
        pushEvent(subject, {
            type: 'lineage_ambition_cleared',
            targetName: prevName,
            at: subject.updatedAt,
        });
    }
    return { ok: true, cleared: had, subject };
}

function evaluateLineageMechanicalRule(subject, step, context = {}) {
    const rule = step.rule && typeof step.rule === 'object' ? step.rule : null;
    if (rule) {
        const kind = String(rule.kind || '').trim().toLowerCase();
        if (kind === 'level') {
            if (!Number.isFinite(Number(context.level))) return step.done === true;
            const min = Number.isFinite(Number(rule.min)) ? Number(rule.min) : 1;
            return Number(context.level) >= min;
        }
        if (kind === 'has_race') {
            const targetId = slugifySkill(rule.raceId || rule.classId || '', '');
            if (!targetId) return Boolean(subject?.raceId);
            return Boolean(subject?.raceId === targetId || subject?.raceHistory?.[targetId]);
        }
        if (kind === 'bloodline_awakened') {
            if (subject?.bloodlineAwakened === true) return true;
            const targetId = slugifySkill(rule.raceId || subject?.raceId || '', '');
            if (targetId && subject?.raceHistory?.[targetId]?.awakened === true) return true;
            return false;
        }
        if (kind === 'mastered_count') {
            const min = Number.isFinite(Number(rule.min)) ? Number(rule.min) : 1;
            const masteredCount = Object.values(subject?.history || {})
                .filter(entry => entry?.mastered && !entry?.suppressed).length;
            return masteredCount >= min;
        }
    }

    const levelMatch = String(step.label || '').match(/\blevel\s*(?:>=?\s*)?(\d+)/i);
    if (levelMatch && Number.isFinite(Number(context.level))) {
        return Number(context.level) >= Number(levelMatch[1]);
    }
    if (/\bawaken(?:ed)?\b.*\bbloodline\b/i.test(String(step.label || ''))) {
        return subject?.bloodlineAwakened === true;
    }
    return step.done === true;
}

/**
 * Auto-evaluate all mechanical Lineage Ambition steps (`level`, `has_race`,
 * `bloodline_awakened`, `mastered_count`) and update `raceAmbition.status`
 * (`'active'`, `'ready'`, or `'blocked'`).
 *
 * @param {object} subject
 * @param {{ level?: number, registry?: object }} [context]
 * @returns {{ status: string, completed: number, total: number, blockedReason: string }|null}
 */
export function evaluateLineageAmbitionStatus(subject, context = {}) {
    if (!subject?.raceAmbition) return null;
    const ambition = subject.raceAmbition;
    const steps = Array.isArray(ambition.steps) ? ambition.steps : [];

    for (const step of steps) {
        if (step && step.type === 'mechanical') {
            step.done = evaluateLineageMechanicalRule(subject, step, context);
        }
    }

    const rosterHit = findRaceRosterEntry(subject, getAmbitionTargetId(ambition))
        || findRaceRosterEntry(subject, ambition.targetName);
    let blocked = false;
    let blockedReason = '';

    if (rosterHit?.item?.status === 'lost') {
        blocked = true;
        blockedReason = rosterHit.item.reason || `${ambition.targetName} is no longer available — needs an alternate path.`;
    } else if (ambition.status === 'blocked' && !rosterHit && ambition.blockedReason) {
        blocked = true;
        blockedReason = ambition.blockedReason;
    }

    const completed = steps.filter(step => step && step.done).length;
    const total = steps.length;

    if (blocked) {
        ambition.status = 'blocked';
        ambition.blockedReason = blockedReason;
    } else if (total > 0 && completed >= total) {
        ambition.status = 'ready';
        ambition.blockedReason = '';
        if (rosterHit?.item && rosterHit.item.status === 'available') {
            rosterHit.item.status = 'ready';
        }
    } else {
        ambition.status = 'active';
        ambition.blockedReason = '';
        if (rosterHit?.item && rosterHit.item.status === 'ready' && rosterHit.item.gmReady !== true) {
            rosterHit.item.status = 'available';
        }
    }

    return {
        status: ambition.status,
        completed,
        total,
        blockedReason: ambition.blockedReason,
    };
}

function scoreLineageStepAgainstNeedle(step, needle) {
    if (!step || !needle) return 0;
    const label = cleanStr(step.label, 240).toLowerCase();
    const note = cleanStr(step.completedNote, 200).toLowerCase();
    if ((label && label === needle) || (note && note === needle)) {
        return 1000;
    }
    if (needle.length >= 6 && (
        (label && (label.includes(needle) || needle.includes(label)))
        || (note && (note.includes(needle) || needle.includes(note)))
    )) {
        return 500;
    }
    const activeHookSummaries = (Array.isArray(step.hooks) ? step.hooks : [])
        .filter(h => h && h.status === 'active')
        .map(h => cleanStr(h.summary, 240))
        .filter(Boolean);
    const combinedStepText = [step.label, step.completedNote, ...activeHookSummaries].filter(Boolean).join(' ');
    const { hits, ratio } = lineageContentOverlapStats(needle, combinedStepText);
    return hits > 0 ? hits * 10 + Math.round(ratio * 10) : 0;
}

/**
 * Mark a Lineage Ambition milestone complete by `stepId` or narrative
 * `milestoneText`, resolving active step hooks and re-evaluating status.
 *
 * @param {object} subject
 * @param {string} [milestoneText]
 * @param {string} [stepId]
 * @param {{ level?: number, registry?: object, targetName?: string, raceName?: string, className?: string, now?: number }} [options]
 * @returns {{ ok: boolean, mismatchedClass?: boolean, alreadyDone?: boolean, mechanicalStep?: boolean, unmatched?: boolean, step: object|null, status: string|null, ambition: object|null }}
 */
export function advanceLineageAmbitionStep(subject, milestoneText = '', stepId = '', options = {}) {
    if (!subject?.raceAmbition || !Array.isArray(subject.raceAmbition.steps)) {
        return { ok: false, step: null, status: null, ambition: subject?.raceAmbition || null };
    }
    const targetRef = cleanStr(options.targetName || options.raceName || options.className, 80);
    if (targetRef && !matchesLineageAmbitionTarget(subject.raceAmbition, targetRef)) {
        return {
            ok: false,
            mismatchedClass: true,
            step: null,
            status: subject.raceAmbition.status,
            ambition: subject.raceAmbition,
        };
    }

    const now = Number(options.now) || Date.now();
    const steps = subject.raceAmbition.steps;
    const unmetNarrative = steps.filter(step => step && !step.done && step.type !== 'mechanical');
    const doneSteps = steps.filter(step => step && step.done);
    const cleanStepId = cleanStr(stepId, 60);
    const needle = cleanStr(milestoneText, 240).toLowerCase();

    let matched = null;

    if (cleanStepId) {
        const byId = findAmbitionStepById(steps, cleanStepId);
        if (byId) {
            if (byId.done === true) {
                return { ok: false, alreadyDone: true, step: byId, status: subject.raceAmbition.status, ambition: subject.raceAmbition };
            }
            if (byId.type === 'mechanical') {
                return { ok: false, mechanicalStep: true, step: byId, status: subject.raceAmbition.status, ambition: subject.raceAmbition };
            }
            matched = byId;
        }
    }

    if (!matched && needle) {
        let bestDone = null;
        let bestDoneScore = 0;
        for (const step of doneSteps) {
            const score = scoreLineageStepAgainstNeedle(step, needle);
            if (score > bestDoneScore) {
                bestDoneScore = score;
                bestDone = step;
            }
        }

        let bestUnmet = null;
        let bestUnmetScore = 0;
        for (const step of unmetNarrative) {
            const score = scoreLineageStepAgainstNeedle(step, needle);
            if (score > bestUnmetScore) {
                bestUnmetScore = score;
                bestUnmet = step;
            }
        }

        if (bestDone && bestDoneScore > 0 && bestDoneScore >= bestUnmetScore) {
            return { ok: false, alreadyDone: true, step: bestDone, status: subject.raceAmbition.status, ambition: subject.raceAmbition };
        }
        if (bestUnmet && bestUnmetScore > 0) {
            matched = bestUnmet;
        } else if (unmetNarrative.length === 1 && bestDoneScore === 0) {
            matched = unmetNarrative[0];
        } else {
            return { ok: false, unmatched: true, step: null, status: subject.raceAmbition.status, ambition: subject.raceAmbition };
        }
    }

    if (!matched && !cleanStepId && !needle) {
        if (unmetNarrative.length === 1) {
            matched = unmetNarrative[0];
        } else {
            return { ok: false, unmatched: true, step: null, status: subject.raceAmbition.status, ambition: subject.raceAmbition };
        }
    }

    if (!matched) {
        return { ok: false, unmatched: true, step: null, status: subject.raceAmbition.status, ambition: subject.raceAmbition };
    }

    matched.done = true;
    if (milestoneText) matched.completedNote = cleanStr(milestoneText, 200);
    if (Array.isArray(matched.hooks)) {
        for (const hook of matched.hooks) {
            if (hook && hook.status === 'active') {
                hook.status = 'resolved';
                hook.closedReason = 'Milestone completed';
                hook.updatedAt = now;
            }
        }
    }
    subject.raceAmbition.updatedAt = now;
    subject.updatedAt = now;

    evaluateLineageAmbitionStatus(subject, options);
    pushEvent(subject, {
        type: 'lineage_ambition_progress',
        targetName: subject.raceAmbition.targetName,
        stepId: matched.id,
        milestone: cleanStr(milestoneText || matched.label, 200),
        status: subject.raceAmbition.status,
        at: now,
    });

    return {
        ok: true,
        step: matched,
        status: subject.raceAmbition.status,
        ambition: subject.raceAmbition,
    };
}

/**
 * Record or deduplicate a Lineage Ambition lead/hook on the best-matching unmet
 * narrative step (or general `subject.raceAmbition.hooks` when ambiguous).
 *
 * @param {object} subject
 * @param {string} summary
 * @param {{ targetName?: string, raceName?: string, className?: string, stepId?: string, now?: number }} [options]
 * @returns {{ ok: boolean, deduplicated?: boolean, mismatchedClass?: boolean, alreadyDone?: boolean, mechanicalStep?: boolean, hook: object|null, step: object|null }}
 */
export function recordLineageHook(subject, summary, options = {}) {
    const cleanedSummary = cleanStr(summary, 240);
    if (!subject?.raceAmbition || !cleanedSummary) {
        return { ok: false, hook: null, step: null };
    }
    const targetRef = cleanStr(options.targetName || options.raceName || options.className, 80);
    if (targetRef && !matchesLineageAmbitionTarget(subject.raceAmbition, targetRef)) {
        return { ok: false, mismatchedClass: true, hook: null, step: null };
    }

    const now = Number(options.now) || Date.now();
    if (!Array.isArray(subject.raceAmbition.steps)) subject.raceAmbition.steps = [];
    if (!Array.isArray(subject.raceAmbition.hooks)) subject.raceAmbition.hooks = [];
    const steps = subject.raceAmbition.steps;
    const cleanStepId = cleanStr(options.stepId, 60);

    let targetStep = null;
    if (cleanStepId) {
        const found = findAmbitionStepById(steps, cleanStepId);
        if (found) {
            if (found.done === true) {
                return { ok: false, alreadyDone: true, hook: null, step: found };
            }
            if (found.type === 'mechanical') {
                return { ok: false, mechanicalStep: true, hook: null, step: found };
            }
            targetStep = found;
        }
    } else {
        const unmetNarrative = steps.filter(step => step && !step.done && step.type !== 'mechanical');
        let bestStep = null;
        let bestHits = 0;
        let bestRatio = 0;
        for (const step of unmetNarrative) {
            const stats = lineageContentOverlapStats(cleanedSummary, step.label);
            if (stats.hits > bestHits || (stats.hits === bestHits && stats.hits >= 1 && stats.ratio > bestRatio)) {
                bestHits = stats.hits;
                bestRatio = stats.ratio;
                bestStep = step;
            }
        }
        if (bestHits >= 1) {
            targetStep = bestStep;
        } else if (unmetNarrative.length === 1) {
            targetStep = unmetNarrative[0];
        } else {
            targetStep = null;
        }
    }

    if (targetStep) {
        if (!Array.isArray(targetStep.hooks)) targetStep.hooks = [];
    }
    const list = targetStep ? targetStep.hooks : subject.raceAmbition.hooks;

    const summaryLower = cleanedSummary.toLowerCase();
    const summaryNorm = normalizeSummaryForMatch(cleanedSummary);
    const matchesActiveDedupe = (hook) => {
        const hLower = cleanStr(hook.summary, 240).toLowerCase();
        if (!hLower) return false;
        if (hLower === summaryLower) return true;
        if (Math.min(hLower.length, summaryLower.length) >= 12 && (hLower.includes(summaryLower) || summaryLower.includes(hLower))) {
            return true;
        }
        const stats = lineageContentOverlapStats(hook.summary, cleanedSummary);
        return stats.ratio >= 0.65 && stats.hits >= 2;
    };

    const existing = list.find(h => h && h.status === 'active' && matchesActiveDedupe(h))
        || list.find(h => h && (
            cleanStr(h.summary, 240).toLowerCase() === summaryLower
            || (summaryNorm && normalizeSummaryForMatch(h.summary) === summaryNorm)
        ))
        || null;

    if (existing) {
        existing.summary = cleanedSummary;
        existing.status = 'active';
        existing.closedReason = '';
        existing.updatedAt = now;
        subject.raceAmbition.updatedAt = now;
        subject.updatedAt = now;
        return { ok: true, deduplicated: true, hook: existing, step: targetStep };
    }

    const maxActive = targetStep ? CLASS_AMBITION_MAX_HOOKS_PER_STEP : CLASS_AMBITION_MAX_GENERAL_HOOKS;
    const getActiveSorted = () => list
        .filter(h => h && h.status === 'active')
        .sort((a, b) => (a.plantedAt || 0) - (b.plantedAt || 0));
    let activeHooks = getActiveSorted();
    while (activeHooks.length >= maxActive) {
        const oldest = activeHooks[0];
        if (!oldest) break;
        oldest.status = 'closed';
        oldest.closedReason = 'Superseded by newer lead';
        oldest.updatedAt = now;
        activeHooks = getActiveSorted();
    }

    let seq = list.length + 1;
    let hookId = `hook-${now.toString(36)}-${seq}`;
    while (list.some(h => h && h.id === hookId)) {
        seq += 1;
        hookId = `hook-${now.toString(36)}-${seq}`;
    }

    const hook = {
        id: hookId,
        summary: cleanedSummary,
        status: 'active',
        plantedAt: now,
        updatedAt: now,
        closedReason: '',
    };
    list.push(hook);
    subject.raceAmbition.updatedAt = now;
    subject.updatedAt = now;

    return { ok: true, deduplicated: false, hook, step: targetStep };
}

/**
 * Close an active Lineage Ambition hook by hook ID, summary match, or content overlap.
 *
 * @param {object} subject
 * @param {string} [queryOrHookId]
 * @param {{ targetName?: string, raceName?: string, className?: string, stepId?: string, reason?: string, now?: number }} [options]
 * @returns {{ ok: boolean, mismatchedClass?: boolean, hook: object|null, step: object|null }}
 */
export function closeLineageHook(subject, queryOrHookId = '', options = {}) {
    if (!subject?.raceAmbition) {
        return { ok: false, hook: null, step: null };
    }
    const targetRef = cleanStr(options.targetName || options.raceName || options.className, 80);
    if (targetRef && !matchesLineageAmbitionTarget(subject.raceAmbition, targetRef)) {
        return { ok: false, mismatchedClass: true, hook: null, step: null };
    }

    const now = Number(options.now) || Date.now();
    const steps = Array.isArray(subject.raceAmbition.steps) ? subject.raceAmbition.steps : [];
    const cleanStepId = cleanStr(options.stepId, 60);
    const query = cleanStr(queryOrHookId, 240);
    const queryLower = query.toLowerCase();

    const candidates = [];
    let targetStep = null;
    if (cleanStepId) {
        targetStep = findAmbitionStepById(steps, cleanStepId);
        if (targetStep && Array.isArray(targetStep.hooks)) {
            for (const hook of targetStep.hooks) {
                if (hook && hook.status === 'active') candidates.push({ hook, step: targetStep });
            }
        }
    } else {
        for (const step of steps) {
            if (!step || !Array.isArray(step.hooks)) continue;
            for (const hook of step.hooks) {
                if (hook && hook.status === 'active') candidates.push({ hook, step });
            }
        }
        if (Array.isArray(subject.raceAmbition.hooks)) {
            for (const hook of subject.raceAmbition.hooks) {
                if (hook && hook.status === 'active') candidates.push({ hook, step: null });
            }
        }
    }

    if (!candidates.length) {
        return { ok: false, hook: null, step: null };
    }

    let matched = null;
    if (queryLower) {
        matched = candidates.find(c => String(c.hook.id || '').toLowerCase() === queryLower) || null;
        if (!matched) {
            matched = candidates.find(c => cleanStr(c.hook.summary, 240).toLowerCase() === queryLower) || null;
        }
        if (!matched && queryLower.length >= 3) {
            matched = candidates.find(c => {
                const s = cleanStr(c.hook.summary, 240).toLowerCase();
                return s && (s.includes(queryLower) || queryLower.includes(s));
            }) || null;
        }
        if (!matched) {
            let best = null;
            let bestHits = 0;
            let bestRatio = 0;
            for (const cand of candidates) {
                const stats = lineageContentOverlapStats(query, cand.hook.summary);
                if (stats.hits > bestHits || (stats.hits === bestHits && stats.hits >= 1 && stats.ratio > bestRatio)) {
                    best = cand;
                    bestHits = stats.hits;
                    bestRatio = stats.ratio;
                }
            }
            if (bestHits >= 1) matched = best;
        }
    }

    if (!matched && cleanStepId && targetStep && candidates.length === 1) {
        matched = candidates[0];
    }

    if (!matched) {
        return { ok: false, hook: null, step: null };
    }

    matched.hook.status = 'closed';
    matched.hook.closedReason = cleanStr(options.reason || queryOrHookId || 'Lead closed', 200);
    matched.hook.updatedAt = now;
    subject.raceAmbition.updatedAt = now;
    subject.updatedAt = now;

    return { ok: true, hook: matched.hook, step: matched.step };
}

/**
 * Remove a Lineage Ambition hook by `hookId` from a step or across all steps + general hooks.
 *
 * @param {object} subject
 * @param {string} hookId
 * @param {string} [stepId]
 * @returns {{ ok: boolean, removed: boolean }}
 */
export function removeLineageHook(subject, hookId, stepId = '') {
    const cleanHookId = cleanStr(hookId, 60);
    if (!subject?.raceAmbition || !cleanHookId) {
        return { ok: false, removed: false };
    }

    const targetLower = cleanHookId.toLowerCase();
    const steps = Array.isArray(subject.raceAmbition.steps) ? subject.raceAmbition.steps : [];
    const cleanStepId = cleanStr(stepId, 60);
    let removed = false;

    const filterList = (list) => {
        if (!Array.isArray(list)) return list;
        const next = list.filter(h => !h || String(h.id || '').toLowerCase() !== targetLower);
        if (next.length !== list.length) removed = true;
        return next;
    };

    if (cleanStepId) {
        const targetStep = findAmbitionStepById(steps, cleanStepId);
        if (targetStep && Array.isArray(targetStep.hooks)) {
            targetStep.hooks = filterList(targetStep.hooks);
        }
    } else {
        for (const step of steps) {
            if (step && Array.isArray(step.hooks)) {
                step.hooks = filterList(step.hooks);
            }
        }
        if (Array.isArray(subject.raceAmbition.hooks)) {
            subject.raceAmbition.hooks = filterList(subject.raceAmbition.hooks);
        }
    }

    if (removed) {
        const now = Date.now();
        subject.raceAmbition.updatedAt = now;
        subject.updatedAt = now;
    }

    return { ok: true, removed };
}

/**
 * Purely evaluate whether transitioning to a race evolution, reclaiming a sealed
 * species, or activating a transformation form is eligible.
 *
 * @param {object} subject
 * @param {{ kind?: string, raceId?: string, raceName?: string, formId?: string, formName?: string, name?: string, status?: string, condition?: string, reason?: string }} [target]
 * @param {{ settings?: object, inCombat?: boolean, sandboxBypass?: boolean, registry?: object, chatId?: string }} [context]
 * @returns {{ allowed: boolean, locked: boolean, bypassActive: boolean, softWarning: string, reasons: string[], missingSummary: string, isSealedRace: boolean, isReclaimReady: boolean }}
 */
export function evaluateRaceTransitionEligibility(subject, target = {}, context = {}) {
    const settings = context?.settings && typeof context.settings === 'object' ? context.settings : null;
    const sandboxBypass = context?.sandboxBypass === true || settings?.classSystemSandboxBypass === true;

    let inCombat = false;
    if (typeof context?.inCombat === 'boolean') {
        inCombat = context.inCombat;
    } else if (settings) {
        const chatId = context?.chatId || subject?.chatId || '';
        if (chatId && (
            settings.tacticalCombatByChat?.[chatId]?.status === 'active'
            || settings.traditionalCombatByChat?.[chatId]?.status === 'active'
        )) {
            inCombat = true;
        } else if (typeof settings.currentMemo === 'string' && settings.currentMemo) {
            const combatMatch = settings.currentMemo.match(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/i);
            if (combatMatch) {
                const blockBody = combatMatch[1] || '';
                if (!/END_COMBAT/i.test(blockBody) && !/COMBAT\s+STATE:\s*DORMANT/i.test(blockBody)) {
                    inCombat = true;
                }
            }
        }
    }

    const rawTargetName = cleanStr(target?.raceName || target?.formName || target?.name || '', 80);
    const targetName = sanitizeClassDisplayName(rawTargetName, 80) || rawTargetName;
    const targetId = slugifySkill(target?.raceId || target?.formId || targetName, '');
    const kindHint = cleanStr(target?.kind, 30).toLowerCase();
    const rosterFilter = kindHint === 'transformation' ? 'transformations' : (kindHint === 'evolution' ? 'evolutions' : null);
    const rosterHit = subject ? findRaceRosterEntryReadonly(subject, targetName || targetId, rosterFilter) : null;
    const rosterEntry = rosterHit?.item || null;
    const targetHist = subject ? (findRaceHistoryEntry(subject, targetId) || findRaceHistoryEntry(subject, targetName)) : null;

    const kind = kindHint
        || (targetHist?.reclaimLocked === true ? 'reclaim_race'
            : rosterHit?.bucket === 'transformations' ? 'transformation'
                : rosterHit?.bucket === 'evolutions' ? 'evolution'
                    : 'change');

    const status = target?.status !== undefined && target?.status !== ''
        ? String(target.status).trim().toLowerCase()
        : String(rosterEntry?.status || 'available').trim().toLowerCase();
    const condition = target?.condition !== undefined
        ? cleanStr(target.condition, 240)
        : cleanStr(rosterEntry?.condition || '', 240);
    const reason = target?.reason !== undefined
        ? cleanStr(target.reason, 240)
        : cleanStr(rosterEntry?.reason || '', 240);

    const targetKey = normalizeSkillKey(targetName || targetId);
    const ambition = subject?.raceAmbition || null;
    const ambTargetId = getAmbitionTargetId(ambition);
    const isPinnedAmbition = Boolean(
        ambition
        && ((targetId && ambTargetId === targetId)
            || (targetHist?.raceId && ambTargetId === targetHist.raceId)
            || (targetKey && normalizeSkillKey(ambition.targetName) === targetKey)
            || areClassNamesEquivalent(ambition.targetName, targetName || targetId)),
    );
    const ambitionSteps = Array.isArray(ambition?.steps) ? ambition.steps : [];
    const doneCount = ambitionSteps.filter(s => s?.done).length;
    const totalCount = ambitionSteps.length;

    const forcedRaceArc = subject?.forcedRaceArc || null;
    const isSealedRace = Boolean(targetHist?.reclaimLocked === true);
    const isReclaimReady = Boolean(
        isSealedRace
        && (targetHist.reclaimUnlocked === true || (isPinnedAmbition && ambition?.status === 'ready')),
    );

    const reasons = [];
    let softWarning = '';

    if (inCombat) {
        reasons.push('Unavailable during active combat');
    }

    if (forcedRaceArc?.raceName && kind !== 'transformation' && !isReclaimReady) {
        reasons.push(
            isSealedRace
                ? `Locked by Forced Species Arc (${forcedRaceArc.raceName}) — reclaim in story or Pin Reclaim Ambition`
                : `Locked by Forced Species Arc (${forcedRaceArc.raceName}) — resolve in story first`,
        );
    }

    if (isSealedRace && !isReclaimReady) {
        const sealedByHist = targetHist?.reclaimSealedBy ? subject?.raceHistory?.[targetHist.reclaimSealedBy] : null;
        const sealedByLabel = sealedByHist?.name || targetHist?.reclaimSealedBy || '';
        if (isPinnedAmbition) {
            reasons.push(`Reclaim Ambition incomplete (${doneCount}/${totalCount})`);
        } else {
            reasons.push(
                sealedByLabel
                    ? `Sealed by forced transformation (${sealedByLabel}) — Pin Reclaim Ambition or unlock in story`
                    : 'Sealed by forced transformation — Pin Reclaim Ambition or unlock in story',
            );
        }
    }

    if (status === 'lost') {
        reasons.push(reason ? `Path lost: ${reason}` : 'Path lost');
    }

    if (kind === 'evolution') {
        if (isPinnedAmbition && ambition.status !== 'ready' && status !== 'ready') {
            reasons.push(`Lineage Ambition incomplete (${doneCount}/${totalCount})`);
        } else if (!isPinnedAmbition && status !== 'ready' && condition) {
            softWarning = condition;
        }
    } else if (kind === 'transformation') {
        const unlockedOrReady = status === 'unlocked' || status === 'ready' || rosterEntry?.gmReady === true;
        if (!unlockedOrReady && !(isPinnedAmbition && ambition.status === 'ready')) {
            if (isPinnedAmbition) {
                reasons.push(`Lineage Ambition incomplete (${doneCount}/${totalCount})`);
            } else {
                reasons.push('Transformation not unlocked — Pin Ambition or unlock in story');
            }
        }
    } else if (kind === 'change') {
        if (condition && status !== 'ready' && !(isPinnedAmbition && ambition.status === 'ready')) {
            if (isPinnedAmbition) {
                reasons.push(`Lineage Ambition incomplete (${doneCount}/${totalCount})`);
            } else {
                reasons.push('Pin Ambition or unlock in story');
            }
        }
    }

    const hasHardReasons = reasons.length > 0;
    const bypassActive = sandboxBypass && (hasHardReasons || Boolean(softWarning));
    const allowed = !hasHardReasons || sandboxBypass;
    const locked = !allowed;
    const missingSummary = reasons[0] || '';

    return {
        allowed,
        locked,
        bypassActive,
        softWarning: sandboxBypass ? '' : softWarning,
        reasons,
        missingSummary,
        isSealedRace,
        isReclaimReady,
    };
}

// ---------------------------------------------------------------------------
// 4. Loadout & Annotation Dispatcher
// ---------------------------------------------------------------------------

function addRacialBonus(rawSaves, rawSkillsMap, skillDisplayNames, bonus) {
    if (!bonus || typeof bonus !== 'object' || !bonus.target) return;
    const typeRaw = cleanStr(bonus.type, 20).toLowerCase();
    const clampedVal = Math.max(0, Math.min(1, Math.round(Number(bonus.value) || 1)));
    if (clampedVal <= 0) return;

    if (typeRaw === 'save' || typeRaw === 'saving_throw' || typeRaw === 'saving throw') {
        const key = String(bonus.target).trim().toLowerCase();
        if (Object.prototype.hasOwnProperty.call(rawSaves, key)) {
            rawSaves[key] += clampedVal;
        }
    } else if (typeRaw === 'skill') {
        const norm = normalizeSkillKey(bonus.target);
        if (!norm) return;
        if (!skillDisplayNames.has(norm)) skillDisplayNames.set(norm, cleanStr(bonus.target, 60));
        rawSkillsMap.set(norm, (rawSkillsMap.get(norm) || 0) + clampedVal);
    }
}

/**
 * Compute the complete active Race, Awakened Bloodline, and Transformation Form
 * loadout for `subject`, shelving inactive prior-race, unawakened bloodline, and
 * non-active transformation skills.
 *
 * @param {object} subject
 * @param {object|null} registry
 * @param {{ level?: number }} [options]
 * @returns {object}
 */
export function computeCharacterRaceAndFormLoadout(subject, registry, options = {}) {
    const empty = {
        raceCard: null,
        innateSkills: [],
        awakenedSkill: null,
        awakenedActive: false,
        activeForm: null,
        formSkills: [],
        formReplacesSkills: false,
        allRaceAndFormSkills: [],
        shelvedRaceAndFormSkills: [],
        bonuses: {
            saves: { fort: 0, ref: 0, will: 0 },
            skills: {},
        },
        traits: null,
    };
    if (!subject || typeof subject !== 'object') return empty;

    const level = Number(options.level) || 1;
    const raceCard = registry && (subject.raceId || subject.raceName)
        ? findSkillRace(registry, subject.raceId || subject.raceName)
        : null;

    const innateSkills = [];
    const allRaceAndFormSkills = [];
    const activeNameSet = new Set();
    const shelvedSet = new Set();
    const shelvedList = [];

    const pushActiveSkill = (tagged, targetList) => {
        if (!tagged?.name) return;
        if (targetList) targetList.push(tagged);
        const key = normalizeSkillKey(tagged.name);
        if (key && !activeNameSet.has(key)) {
            activeNameSet.add(key);
            allRaceAndFormSkills.push(tagged);
        }
    };

    const pushShelvedName = (name) => {
        const clean = cleanStr(name, 80);
        const key = normalizeSkillKey(clean);
        if (!clean || !key || activeNameSet.has(key) || shelvedSet.has(key)) return;
        shelvedSet.add(key);
        shelvedList.push(clean);
    };

    if (raceCard && Array.isArray(raceCard.innateSkills)) {
        for (const sk of raceCard.innateSkills) {
            if (!sk?.name) continue;
            pushActiveSkill({
                ...cloneJson(sk),
                sourceRaceId: raceCard.id,
                sourceRaceName: raceCard.name,
                isRacial: true,
            }, innateSkills);
        }
    }

    const minAwakenLevel = Number(raceCard?.awakened?.minLevel) || Number(CLASS_RACE_DEFAULT_AWAKEN_LEVEL) || 5;
    const awakenedActive = Boolean(
        raceCard?.awakened?.skill?.name
        && (subject.bloodlineAwakened === true || level >= minAwakenLevel),
    );
    let awakenedSkill = null;
    if (raceCard?.awakened?.skill?.name) {
        if (awakenedActive) {
            awakenedSkill = {
                ...cloneJson(raceCard.awakened.skill),
                sourceRaceId: raceCard.id,
                sourceRaceName: raceCard.name,
                isRacial: true,
                isAwakened: true,
            };
            pushActiveSkill(awakenedSkill, null);
        } else {
            pushShelvedName(raceCard.awakened.skill.name);
        }
    }

    const activeForm = registry && (subject.activeFormId || subject.activeFormName)
        ? findSkillForm(registry, subject.activeFormId || subject.activeFormName)
        : null;
    const formSkills = [];
    const formReplacesSkills = activeForm?.replaceSkills === true;
    if (activeForm && Array.isArray(activeForm.skills)) {
        for (const sk of activeForm.skills) {
            if (!sk?.name) continue;
            pushActiveSkill({
                ...cloneJson(sk),
                sourceFormId: activeForm.id,
                sourceFormName: activeForm.name,
                isFormSkill: true,
            }, formSkills);
        }
    }

    // Shelve skills from non-active raceHistory entries
    const activeRaceId = raceCard?.id || subject.raceId || '';
    for (const hist of Object.values(subject.raceHistory || {})) {
        if (!hist || !hist.raceId) continue;
        if (activeRaceId && hist.raceId === activeRaceId) continue;
        if (subject.raceName && areClassNamesEquivalent(hist.name || hist.raceId, subject.raceName)) continue;
        const pastCard = registry ? findSkillRace(registry, hist.raceId || hist.name) : null;
        if (!pastCard) continue;
        for (const sk of (Array.isArray(pastCard.innateSkills) ? pastCard.innateSkills : [])) {
            if (sk?.name) pushShelvedName(sk.name);
        }
        if (pastCard.awakened?.skill?.name) {
            pushShelvedName(pastCard.awakened.skill.name);
        }
    }

    // Shelve skills from non-active unlocked transformations
    const activeFormId = activeForm?.id || subject.activeFormId || '';
    for (const item of (Array.isArray(subject.raceRoster?.transformations) ? subject.raceRoster.transformations : [])) {
        if (!item) continue;
        const itemFormId = item.formId || item.id || slugifySkill(item.name, '');
        if (!itemFormId) continue;
        if (activeFormId && itemFormId === activeFormId) continue;
        if (subject.activeFormName && areClassNamesEquivalent(item.name || itemFormId, subject.activeFormName)) continue;
        const formCard = registry ? findSkillForm(registry, itemFormId || item.name) : null;
        if (!formCard || !Array.isArray(formCard.skills)) continue;
        for (const sk of formCard.skills) {
            if (sk?.name) pushShelvedName(sk.name);
        }
    }

    const finalShelved = shelvedList.filter(name => !activeNameSet.has(normalizeSkillKey(name)));

    const rawSaves = { fort: 0, ref: 0, will: 0 };
    const rawSkillsMap = new Map();
    const skillDisplayNames = new Map();
    if (raceCard?.bonus) {
        const bonusList = Array.isArray(raceCard.bonus) ? raceCard.bonus : [raceCard.bonus];
        for (const b of bonusList) {
            addRacialBonus(rawSaves, rawSkillsMap, skillDisplayNames, b);
        }
    }

    const boundedSaves = {
        fort: Math.min(CLASS_MAX_CUMULATIVE_SAVE_BONUS, rawSaves.fort),
        ref: Math.min(CLASS_MAX_CUMULATIVE_SAVE_BONUS, rawSaves.ref),
        will: Math.min(CLASS_MAX_CUMULATIVE_SAVE_BONUS, rawSaves.will),
    };
    const boundedSkills = {};
    for (const [normKey, sum] of rawSkillsMap.entries()) {
        const displayName = skillDisplayNames.get(normKey) || normKey;
        boundedSkills[displayName] = Math.min(CLASS_MAX_CUMULATIVE_SKILL_BONUS, sum);
    }

    return {
        raceCard: raceCard ? cloneJson(raceCard) : null,
        innateSkills,
        awakenedSkill,
        awakenedActive,
        activeForm: activeForm ? cloneJson(activeForm) : null,
        formSkills,
        formReplacesSkills,
        allRaceAndFormSkills,
        shelvedRaceAndFormSkills: finalShelved,
        bonuses: {
            saves: boundedSaves,
            skills: boundedSkills,
        },
        traits: raceCard?.traits ? cloneJson(raceCard.traits) : null,
    };
}

function completeMatchingLineageAmbitionNarrative(subject, targetName, reason, now, options = {}) {
    if (!subject?.raceAmbition) return;
    const targetId = slugifySkill(targetName, '');
    const targetKey = normalizeSkillKey(targetName);
    if ((targetId && getAmbitionTargetId(subject.raceAmbition) === targetId)
        || (targetKey && normalizeSkillKey(subject.raceAmbition.targetName) === targetKey)
        || areClassNamesEquivalent(subject.raceAmbition.targetName, targetName)) {
        for (const step of (subject.raceAmbition.steps || [])) {
            if (step.type === 'narrative' && !step.done) {
                step.done = true;
                step.completedNote = cleanStr(reason || 'Unlocked in story', 200);
                if (Array.isArray(step.hooks)) {
                    for (const hook of step.hooks) {
                        if (hook && hook.status === 'active') {
                            hook.status = 'resolved';
                            hook.closedReason = 'Milestone completed';
                            hook.updatedAt = now;
                        }
                    }
                }
            }
        }
        subject.raceAmbition.blockedReason = '';
        subject.raceAmbition.updatedAt = now;
        evaluateLineageAmbitionStatus(subject, options);
    }
}

const EVOLUTION_ANNOTATION_TYPES = new Set([
    'race_evolution',
    'evolution_revealed',
    'evolution_ready',
    'evolution_lost',
    'evolution_updated',
]);

const TRANSFORMATION_ANNOTATION_TYPES = new Set([
    'transformation_discovered',
    'transformation_unlocked',
    'transformation_lost',
    'transformation_active',
    'transformation_ended',
]);

/**
 * Dispatch a single parsed race, evolution, transformation, or lineage ambition
 * annotation onto `subject`, honoring `racesEnabled`, `evolutionsEnabled`, and
 * `transformationsEnabled` gates.
 *
 * @param {object} subject
 * @param {object} ann
 * @param {object|null} [registry]
 * @param {{ racesEnabled?: boolean, evolutionsEnabled?: boolean, transformationsEnabled?: boolean, level?: number, now?: number }} [options]
 * @returns {object|null}
 */
export function applyRaceSystemAnnotation(subject, ann, registry = null, options = {}) {
    if (!subject || typeof subject !== 'object' || !ann || typeof ann !== 'object') return null;

    if (options.racesEnabled === false) return null;
    if (EVOLUTION_ANNOTATION_TYPES.has(ann.type) && options.evolutionsEnabled === false) return null;
    if (TRANSFORMATION_ANNOTATION_TYPES.has(ann.type) && options.transformationsEnabled === false) return null;

    const now = Number(options.now) || Date.now();
    const level = options.level;
    const evolutionsEnabled = options.evolutionsEnabled !== false;

    switch (ann.type) {
        case 'race_set': {
            const raceName = ann.raceName || ann.newRace || ann.name || '';
            return setCharacterRace(subject, raceName, registry, {
                evolutionsEnabled,
                now,
            });
        }
        case 'bloodline_awakened': {
            return awakenCharacterBloodline(subject, ann.reason || '', {
                level,
                registry,
                now,
            });
        }
        case 'race_evolution': {
            const toRace = ann.newRace || ann.raceName || ann.toRace || ann.name || '';
            return evolveCharacterRace(subject, toRace, registry, {
                evolutionsEnabled,
                level,
                reason: ann.reason || '',
                now,
            });
        }
        case 'forced_race_change': {
            const toRace = ann.newRace || ann.raceName || ann.toRace || ann.name || '';
            return applyForcedRaceChange(subject, toRace, ann.cause || ann.reason || '', registry, {
                evolutionsEnabled,
                level,
                now,
            });
        }
        case 'race_reclaimed': {
            const raceName = ann.raceName || ann.name || '';
            return unlockReclaimRace(subject, raceName, ann.reason || '', {
                level,
                registry,
                now,
            });
        }
        case 'evolution_revealed': {
            const raceName = ann.raceName || ann.name || '';
            const entry = upsertEvolutionOption(subject, {
                name: raceName,
                condition: ann.condition || '',
                fromRaceId: subject.raceId || '',
                status: 'available',
                addedAt: now,
            });
            return { ok: !!entry, entry };
        }
        case 'evolution_ready': {
            const raceName = ann.raceName || ann.name || '';
            const sealedHist = findRaceHistoryEntry(subject, raceName);
            if (sealedHist?.reclaimLocked === true) {
                return unlockReclaimRace(subject, sealedHist.name, ann.reason || 'Unlocked in story', {
                    level,
                    registry,
                    now,
                });
            }
            const entry = upsertEvolutionOption(subject, {
                name: raceName,
                status: 'ready',
                gmReady: true,
                reason: ann.reason || '',
                fromRaceId: subject.raceId || '',
                addedAt: now,
            });
            if (raceName) {
                completeMatchingLineageAmbitionNarrative(subject, raceName, ann.reason, now, { level, registry });
            }
            pushEvent(subject, {
                type: 'evolution_ready',
                raceName,
                reason: cleanStr(ann.reason, 200),
                at: now,
            });
            return { ok: !!entry, entry };
        }
        case 'evolution_lost': {
            const raceName = ann.raceName || ann.name || '';
            const hit = findRaceRosterEntry(subject, raceName, 'evolutions');
            let entry;
            if (hit) {
                hit.item.status = 'lost';
                hit.item.gmReady = false;
                hit.item.reason = cleanStr(ann.reason || 'Option lost', 240);
                entry = hit.item;
            } else {
                entry = upsertEvolutionOption(subject, {
                    name: raceName,
                    status: 'lost',
                    gmReady: false,
                    reason: ann.reason || 'Option lost',
                    addedAt: now,
                });
            }
            evaluateLineageAmbitionStatus(subject, { level, registry });
            return { ok: !!entry, entry };
        }
        case 'evolution_updated': {
            const raceName = ann.raceName || ann.name || '';
            if (matchesActiveRace(subject, raceName)) {
                return { ok: false, skippedActive: true };
            }
            const hit = findRaceRosterEntry(subject, raceName, 'evolutions');
            if (hit) {
                if (ann.condition) hit.item.condition = cleanStr(ann.condition, 240);
                if (hit.item.status === 'lost') {
                    hit.item.status = 'available';
                    hit.item.reason = '';
                }
                evaluateLineageAmbitionStatus(subject, { level, registry });
                return { ok: true, entry: hit.item };
            }
            const sealedHist = findRaceHistoryEntry(subject, raceName);
            if (sealedHist?.reclaimLocked === true) {
                if (ann.condition) sealedHist.reclaimReason = cleanStr(ann.condition, 240);
                return { ok: true, history: sealedHist };
            }
            const entry = upsertEvolutionOption(subject, {
                name: raceName,
                condition: ann.condition || '',
                fromRaceId: subject.raceId || '',
                status: 'available',
                addedAt: now,
            });
            return { ok: !!entry, entry };
        }
        case 'transformation_discovered': {
            const formName = ann.formName || ann.name || '';
            const entry = upsertTransformationOption(subject, {
                name: formName,
                condition: ann.condition || '',
                status: 'available',
                addedAt: now,
            });
            return { ok: !!entry, entry };
        }
        case 'transformation_unlocked': {
            const formName = ann.formName || ann.name || '';
            const entry = upsertTransformationOption(subject, {
                name: formName,
                status: 'unlocked',
                gmReady: true,
                reason: ann.reason || '',
                forceStatus: true,
                addedAt: now,
            });
            if (formName) {
                completeMatchingLineageAmbitionNarrative(subject, formName, ann.reason, now, { level, registry });
            }
            pushEvent(subject, {
                type: 'transformation_unlocked',
                formName,
                reason: cleanStr(ann.reason, 200),
                at: now,
            });
            return { ok: !!entry, entry };
        }
        case 'transformation_lost': {
            const formName = ann.formName || ann.name || '';
            const hit = findRaceRosterEntry(subject, formName, 'transformations');
            let entry;
            if (hit) {
                hit.item.status = 'lost';
                hit.item.gmReady = false;
                hit.item.reason = cleanStr(ann.reason || 'Transformation lost', 240);
                entry = hit.item;
            } else {
                entry = upsertTransformationOption(subject, {
                    name: formName,
                    status: 'lost',
                    gmReady: false,
                    reason: ann.reason || 'Transformation lost',
                    addedAt: now,
                });
            }
            evaluateLineageAmbitionStatus(subject, { level, registry });
            return { ok: !!entry, entry };
        }
        case 'transformation_active': {
            const formName = ann.formName || ann.name || '';
            return setActiveTransformationForm(subject, formName, registry, {
                autoUnlock: true,
                level,
                reason: ann.reason || '',
                now,
            });
        }
        case 'transformation_ended': {
            return clearActiveTransformationForm(subject, {
                reason: ann.reason || '',
                now,
            });
        }
        case 'lineage_ambition_set': {
            const targetName = ann.targetName || ann.raceName || ann.formName || ann.className || ann.name || '';
            return setLineageAmbition(subject, targetName, {
                kind: ann.kind,
                registry,
                level,
                now,
            });
        }
        case 'lineage_ambition_cleared': {
            return clearLineageAmbition(subject);
        }
        case 'lineage_ambition_progress': {
            const targetName = ann.targetName || ann.raceName || ann.formName || ann.className || '';
            return advanceLineageAmbitionStep(subject, ann.milestone || '', ann.stepId || '', {
                level,
                registry,
                targetName,
                now,
            });
        }
        case 'lineage_hook': {
            const targetName = ann.targetName || ann.raceName || ann.formName || ann.className || '';
            return recordLineageHook(subject, ann.summary || '', {
                targetName,
                stepId: ann.stepId || '',
                now,
            });
        }
        case 'lineage_hook_closed': {
            const targetName = ann.targetName || ann.raceName || ann.formName || ann.className || '';
            return closeLineageHook(subject, ann.summary || '', {
                targetName,
                stepId: ann.stepId || '',
                reason: ann.reason || ann.summary || '',
                now,
            });
        }
        default:
            return null;
    }
}

// ---------------------------------------------------------------------------
// 5. Compile-Once LLM Compilers + Deterministic Fallbacks
// ---------------------------------------------------------------------------

function compilerRequestSettings(settings = {}) {
    const useCustom = !!settings?.classSystemConnectionSource && settings.classSystemConnectionSource !== 'inherit';
    return {
        connectionSource: useCustom ? settings.classSystemConnectionSource : (settings?.connectionSource || 'default'),
        connectionProfileId: useCustom ? (settings.classSystemConnectionProfileId || '') : (settings?.connectionProfileId || ''),
        completionPresetId: useCustom ? (settings.classSystemCompletionPresetId || '') : (settings?.completionPresetId || ''),
        ollamaUrl: useCustom ? (settings.classSystemOllamaUrl || 'http://localhost:11434') : (settings?.ollamaUrl || 'http://localhost:11434'),
        ollamaModel: useCustom ? (settings.classSystemOllamaModel || '') : (settings?.ollamaModel || ''),
        openaiUrl: useCustom ? (settings.classSystemOpenaiUrl || '') : (settings?.openaiUrl || ''),
        openaiKey: useCustom ? (settings.classSystemOpenaiKey || '') : (settings?.openaiKey || ''),
        openaiModel: useCustom ? (settings.classSystemOpenaiModel || '') : (settings?.openaiModel || ''),
        maxTokens: Math.max(1000, Number(settings?.classSystemMaxTokens || settings?.maxTokens) || 3000),
        debugMode: !!settings?.debugMode,
    };
}

function extractCompilerJson(raw) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return { value: raw, error: null };
    }
    const text = String(raw ?? '').trim();
    if (!text) return { value: null, error: 'Empty compiler response.' };

    const stripped = text.replace(/<(?:think|reasoning)>[\s\S]*?<\/(?:think|reasoning)>/gi, '').trim();
    const candidateText = stripped || text;
    let lastError = '';

    for (const match of candidateText.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
        const block = String(match[1] || '').trim();
        if (!block) continue;
        try {
            const parsed = JSON.parse(block);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return { value: parsed, error: null };
            }
        } catch (err) {
            lastError = `Invalid JSON: ${err.message}`;
        }
    }

    try {
        const direct = JSON.parse(candidateText);
        if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
            return { value: direct, error: null };
        }
    } catch (_) { /* scan balanced braces below */ }

    const scanSources = [candidateText];
    if (stripped && stripped !== text) scanSources.push(text);

    for (const source of scanSources) {
        let cursor = 0;
        let sawOpenBrace = false;
        while (cursor < source.length) {
            const start = source.indexOf('{', cursor);
            if (start < 0) break;
            sawOpenBrace = true;
            let depth = 0;
            let inString = false;
            let escaped = false;
            let closed = false;
            for (let i = start; i < source.length; i += 1) {
                const ch = source[i];
                if (inString) {
                    if (escaped) escaped = false;
                    else if (ch === '\\') escaped = true;
                    else if (ch === '"') inString = false;
                    continue;
                }
                if (ch === '"') { inString = true; continue; }
                if (ch === '{') depth += 1;
                else if (ch === '}') {
                    depth -= 1;
                    if (depth === 0) {
                        closed = true;
                        try {
                            const parsed = JSON.parse(source.slice(start, i + 1));
                            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                                return { value: parsed, error: null };
                            }
                            lastError = 'Parsed JSON is not an object.';
                        } catch (err) {
                            lastError = `Invalid JSON: ${err.message}`;
                        }
                        cursor = i + 1;
                        break;
                    }
                }
            }
            if (!closed) {
                if (!lastError) lastError = 'Unbalanced JSON object in compiler response.';
                cursor = start + 1;
            }
        }
        if (sawOpenBrace && lastError) {
            return { value: null, error: lastError };
        }
    }

    return { value: null, error: lastError || 'No JSON object found in compiler response.' };
}

function inferRaceArchetype(raceName, allowLewdClasses = false) {
    const lower = String(raceName || '').toLowerCase();
    if (allowLewdClasses && /\b(succubus|incubus|lilim|demon|vampire|vampiress|dhampir|tiefling|siren|nymph|alraune|lust|pleasure)\b/.test(lower)) {
        if (/\b(succubus|incubus|lilim|demon|vampire|vampiress|dhampir|tiefling)\b/.test(lower)) {
            return 'lewd_fiend';
        }
    }
    if (/\b(dragon|draconic|dragonkin|dragonborn|wyvern|wyrm|drake|lizardfolk)\b/.test(lower)) {
        return 'dragon';
    }
    if (/\b(elf|elven|high\s+elf|wood\s+elf|dark\s+elf|drow|fey|faerie|fairy|sylph|dryad|sidhe|eladrin)\b/.test(lower)) {
        return 'elf';
    }
    if (/\b(beastkin|beastfolk|wolf|lupine|werewolf|kitsune|fox|catfolk|neko|tiger|panther|lion|avian|harpy|rabbit|bunny|therian)\b/.test(lower)) {
        return 'beastkin';
    }
    if (/\b(undead|skeleton|lich|wraith|ghost|zombie|revenant|ghoul|construct|golem|automaton|warforged|android|clockwork)\b/.test(lower)) {
        return 'undead_construct';
    }
    if (/\b(dwarf|dwarven|orc|half-orc|giant|goliath|troll|ogre|minotaur|oni|titan)\b/.test(lower)) {
        return 'dwarf_orc';
    }
    if (/\b(slime|ooze|mimic|monster|goblin|kobold|arachne|lamia|chimera)\b/.test(lower)) {
        return 'slime_monster';
    }
    if (/\b(demon|vampire|dhampir|tiefling|fiend)\b/.test(lower)) {
        return 'dragon';
    }
    return 'human';
}

/**
 * Deterministic local Race Card builder so racial traits, awakened bloodline skills,
 * and evolution seeds work cleanly even when no LLM compiler is available.
 *
 * @param {string} raceName
 * @param {{ kind?: string, allowLewdClasses?: boolean, owners?: object[], brief?: string }} [options]
 * @returns {object}
 */
export function buildFallbackRaceCard(raceName, options = {}) {
    const name = cleanStr(raceName || 'Human', 80);
    const allowLewd = options?.allowLewdClasses === true;
    const archetype = inferRaceArchetype(name, allowLewd);
    const kindRaw = cleanStr(options?.kind, 20).toLowerCase();
    const kind = VALID_RACE_KINDS.has(kindRaw) ? kindRaw : 'base';
    const minLevel = Number(CLASS_RACE_DEFAULT_AWAKEN_LEVEL) || 5;
    const lewdCompatible = allowLewd && archetype === 'lewd_fiend';

    const templates = {
        elf: {
            brief: options.brief || `A graceful ${name} attuned to ancient magic, keen senses, and timeless poise.`,
            tags: ['fey', 'keen-senses'],
            traits: { summary: 'Keen darkvision, fey grace, and natural charm resilience.', affinities: ['arcane', 'nature', 'charm-resistance'], weaknesses: ['iron', 'low-fortitude'] },
            innateSkills: [
                { name: 'Fey Ancestry', type: 'trait', brief: 'Passive: sharpened senses and natural resilience against charm or sleep.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                { name: 'Starlight Step', type: 'ability', brief: 'Utility: slip smoothly across short distances in a shimmer of mist.', utility: true, intent: 'utility', mechanics: { kind: 'special', utility: true, bonusAction: true, maxUses: 2 } },
            ],
            bonus: { type: 'skill', target: 'Perception', value: 1 },
            awakened: {
                minLevel,
                skill: { name: `${name} Highblood Resonance`, type: 'trait', brief: 'Passive: awakened ancient bloodline amplifies arcane clarity and reflexes.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
            },
            evolutionSeeds: [
                { name: `Arch-${name}`, condition: `Awaken your ${name} bloodline and commune with an ancient leyline or sanctum.`, brief: `A radiant apex evolution of the ${name} lineage.` },
                { name: 'Sidhe Noble', condition: `Master fey heritage and earn recognition from an elder court.`, brief: 'An ethereal sovereign of elder magic.' },
            ],
        },
        dragon: {
            brief: options.brief || `A proud ${name} carrying draconic scales, elemental fury, and ancestral majesty.`,
            tags: ['draconic', 'resilient'],
            traits: { summary: 'Armored scales, darkvision, and innate elemental resistance.', affinities: ['fire', 'intimidation', 'scales'], weaknesses: ['cold', 'draconic-pride'] },
            innateSkills: [
                { name: 'Draconic Scales', type: 'trait', brief: 'Passive: hardened scales deflect glancing blows and elemental embers.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                { name: 'Wyrm Breath', type: 'ability', brief: 'Exhale a scorching cone of draconic flame at nearby enemies.', mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 3, area: { shape: 'cone', radius: 2, origin: 'self' }, damage: '1d8+2', save: 'ref', maxUses: 2 } },
            ],
            bonus: { type: 'save', target: 'fort', value: 1 },
            awakened: {
                minLevel,
                skill: { name: `${name} Wyrmheart`, type: 'trait', brief: 'Passive: awakened dragon heart radiates commanding aura and elemental vigor.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
            },
            evolutionSeeds: [
                { name: `True ${name}`, condition: `Awaken your ${name} bloodline and survive a crucible of elemental fire.`, brief: `An apex draconic ascension of ${name}.` },
                { name: 'Elder Wyrmkin', condition: `Claim an ancient hoard-relic or defeat an apex beast.`, brief: 'A formidable inheritor of elder dragonblood.' },
            ],
        },
        beastkin: {
            brief: options.brief || `An instinctive ${name} blessed with predatory reflexes, keen tracking, and untamed agility.`,
            tags: ['beastkin', 'agile'],
            traits: { summary: 'Predatory agility, acute scent, and sharp low-light senses.', affinities: ['agility', 'tracking', 'instinct'], weaknesses: ['loud-sonic', 'sensory-overload'] },
            innateSkills: [
                { name: 'Predator Instincts', type: 'trait', brief: 'Passive: acute scent, balance, and split-second ambush reactions.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                { name: 'Feral Pounce', type: 'ability', brief: 'Lunging claw-or-fang strike that closes distance in a heartbeat.', mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 2, damage: '1d8+1', maxUses: 2 } },
            ],
            bonus: { type: 'skill', target: 'Athletics', value: 1 },
            awakened: {
                minLevel,
                skill: { name: `${name} Alpha Blood`, type: 'trait', brief: 'Passive: awakened primal lineage sharpens speed, ferocity, and pack presence.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
            },
            evolutionSeeds: [
                { name: `Apex ${name}`, condition: `Awaken your ${name} bloodline and triumph in a primal hunt.`, brief: `A supreme predator evolution of the ${name}.` },
                { name: `Nine-Fold ${name}`, condition: `Channel spiritual or lunar energy into your awakened bloodline.`, brief: 'A mythic spirit-touched beastkin ascendant.' },
            ],
        },
        lewd_fiend: {
            brief: options.brief || `An intoxicating ${name} whose dark bloodline weaves allure, glamour, and commanding presence.`,
            tags: ['fiend', 'allure', 'willpower', 'lewd'],
            traits: { summary: 'Supernatural allure, darkvision, and poise against mental compulsion.', affinities: ['willpower', 'glamour', 'charm'], weaknesses: ['radiant', 'sacred-wards'] },
            innateSkills: [
                { name: 'Intoxicating Glamour', type: 'trait', brief: 'Passive: supernatural poise and alluring aura that softens resistance.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                {
                    name: 'Entrancing Gaze',
                    type: 'ability',
                    brief: 'Focus supernatural allure to erode a target\'s willpower.',
                    mechanics: {
                        kind: 'attack',
                        resource: 'willpower',
                        target: 'enemy',
                        range: 4,
                        willpowerDamage: '1d6+2',
                        willpowerOutcome: 'surrender',
                        save: 'will',
                        maxUses: 2,
                    },
                },
            ],
            bonus: { type: 'save', target: 'will', value: 1 },
            awakened: {
                minLevel,
                skill: { name: `${name} Sovereign Allure`, type: 'trait', brief: 'Passive: awakened bloodline grants commanding charisma and resistance to mental domination.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
            },
            evolutionSeeds: [
                { name: `Arch-${name}`, condition: `Awaken your ${name} bloodline and bend a formidable rival's resolve.`, brief: `An exalted sovereign evolution of ${name}.` },
                { name: 'Crimson Noble', condition: `Consume or master a potent dark-blood catalyst.`, brief: 'An aristocratic apex of night and desire.' },
            ],
        },
        undead_construct: {
            brief: options.brief || `An enduring ${name} forged beyond mortal frailty, immune to fatigue and unyielding under pressure.`,
            tags: ['tireless', 'fortified'],
            traits: { summary: 'Tireless vessel resistant to toxins, fatigue, and fear.', affinities: ['poison-immunity', 'endurance'], weaknesses: ['radiant', 'lightning'] },
            innateSkills: [
                { name: 'Tireless Frame', type: 'trait', brief: 'Passive: unnatural vessel shrugs off exhaustion, toxins, and fear.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                { name: 'Reinforced Shell', type: 'ability', brief: 'Harden outer plating or necrotic wards to boost AC for 2 rounds.', mechanics: { kind: 'buff', target: 'self', acBonus: 2, rounds: 2, bonusAction: true, maxUses: 2 } },
            ],
            bonus: { type: 'save', target: 'fort', value: 1 },
            awakened: {
                minLevel,
                skill: { name: `${name} Eternal Core`, type: 'trait', brief: 'Passive: awakened core sustains vitality and unbreakable resolve in grim battle.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
            },
            evolutionSeeds: [
                { name: `Ascendant ${name}`, condition: `Awaken your ${name} core and reconstruct yourself with rare arcana.`, brief: `A perfected mythic evolution of ${name}.` },
                { name: 'Mythril Vessel', condition: `Endure catastrophic damage and reforge your frame.`, brief: 'An unbreakable bastion of soul and form.' },
            ],
        },
        dwarf_orc: {
            brief: options.brief || `A stalwart ${name} built of iron bone, fierce stamina, and indomitable grit.`,
            tags: ['sturdy', 'resilient'],
            traits: { summary: 'Dense physique, stubborn grit, and resistance to toxins.', affinities: ['fortitude', 'poison-resistance', 'stamina'], weaknesses: ['agility-checks'] },
            innateSkills: [
                { name: 'Iron Constitution', type: 'trait', brief: 'Passive: dense muscle and stubborn vitality resist stagger and toxins.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                { name: 'Unyielding Surge', type: 'ability', brief: 'Rally inner grit to shrug off wounds and steady your guard.', mechanics: { kind: 'heal', resource: 'hp', target: 'self', range: 0, heal: '1d6+2', bonusAction: true, maxUses: 2 } },
            ],
            bonus: { type: 'save', target: 'fort', value: 1 },
            awakened: {
                minLevel,
                skill: { name: `${name} Titan Blood`, type: 'trait', brief: 'Passive: awakened ancestral might bolsters strength and endurance under lethal pressure.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
            },
            evolutionSeeds: [
                { name: `Warborn ${name}`, condition: `Awaken your ${name} bloodline and triumph over a towering foe.`, brief: `A titan-blooded evolution of ${name}.` },
                { name: 'Ironblood Elder', condition: `Prove unbreakable endurance in a legendary trial.`, brief: 'A living monument of ancestral strength.' },
            ],
        },
        slime_monster: {
            brief: options.brief || `An adaptable ${name} whose mutable biology reshapes to survive harsh blows and strange environments.`,
            tags: ['mutable', 'monster'],
            traits: { summary: 'Mutable biology resistant to acid and blunt impact.', affinities: ['acid-resistance', 'adaptability'], weaknesses: ['fire', 'frost'] },
            innateSkills: [
                { name: 'Mutable Anatomy', type: 'trait', brief: 'Passive: fluid or monstrous physiology absorbs impact and resists crits.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                { name: 'Corrosive Lash', type: 'ability', brief: 'Extend a caustic appendage or natural weapon at close range.', mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 2, damage: '1d8+1', maxUses: 2 } },
            ],
            bonus: { type: 'save', target: 'ref', value: 1 },
            awakened: {
                minLevel,
                skill: { name: `${name} Adaptive Core`, type: 'trait', brief: 'Passive: awakened core rapidly adapts to elemental hazards and trauma.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
            },
            evolutionSeeds: [
                { name: `Elder ${name}`, condition: `Awaken your ${name} core and absorb a potent monster essence.`, brief: `A sovereign monster evolution of ${name}.` },
                { name: `Mythic ${name}`, condition: `Survive an apex evolution trial without losing selfhood.`, brief: 'A transcendent monstrous lineage.' },
            ],
        },
        human: {
            brief: options.brief || `A versatile ${name} driven by adaptability, quick learning, and defiant willpower.`,
            tags: ['versatile', 'adaptable'],
            traits: { summary: 'Broad adaptability, quick intuition, and resilient willpower.', affinities: ['versatility', 'determination'], weaknesses: ['no-darkvision'] },
            innateSkills: [
                { name: 'Adaptive Grit', type: 'trait', brief: 'Passive: quick intuition and broad adaptability across unfamiliar challenges.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                { name: 'Defiant Rally', type: 'ability', brief: 'Utility: seize momentum in a clutch moment to sharpen accuracy for 2 rounds.', mechanics: { kind: 'buff', target: 'self', attackBonus: 1, rounds: 2, bonusAction: true, maxUses: 2 } },
            ],
            bonus: { type: 'skill', target: 'Persuasion', value: 1 },
            awakened: {
                minLevel,
                skill: { name: 'Indomitable Spark', type: 'trait', brief: 'Passive: awakened potential fuels uncanny resilience against overwhelming odds.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
            },
            evolutionSeeds: [
                { name: `Paragon ${name}`, condition: `Awaken your inner spark and accomplish a legendary deed.`, brief: `An elevated paragon evolution of ${name}.` },
                { name: 'Awakened Mortal', condition: `Attune to a transcendent blessing or bloodline catalyst.`, brief: 'A mortal vessel touched by myth.' },
            ],
        },
    };

    const chosen = templates[archetype] || templates.human;
    return normalizeSkillRace({
        name,
        brief: chosen.brief,
        kind,
        lewdCompatible,
        tags: chosen.tags,
        traits: chosen.traits,
        innateSkills: chosen.innateSkills,
        bonus: chosen.bonus,
        awakened: chosen.awakened,
        evolutionSeeds: chosen.evolutionSeeds,
        compiled: true,
        source: 'fallback',
        owners: Array.isArray(options?.owners) ? options.owners : [],
        updatedAt: Date.now(),
    });
}

/**
 * Deterministic local Transformation Form builder.
 * Aspect/aura/stance/blessing forms preserve original class skills (`replaceSkills: false`),
 * while full-body shapeshifts (werewolf/dragon/beast/slime/true form) set `replaceSkills: true`.
 *
 * @param {string} formName
 * @param {{ replaceSkills?: boolean, allowLewdClasses?: boolean, owners?: object[], brief?: string }} [options]
 * @returns {object}
 */
export function buildFallbackTransformationForm(formName, options = {}) {
    const name = cleanStr(formName || 'Transformed Form', 80);
    const lower = name.toLowerCase();
    const isNonReplacing = /\b(aspect|aura|stance|blessing|veil|shroud|manifestation|halo|mantle)\b/.test(lower);
    const isReplacingBody = /\b(werewolf|wolf|dragon|beast|slime|true\s+form|demon|monster|avatar|giant|bear|fox|kitsune|serpent|form)\b/.test(lower);
    const replaceSkills = typeof options.replaceSkills === 'boolean'
        ? options.replaceSkills
        : (isNonReplacing ? false : (isReplacingBody ? true : true));

    const allowLewd = options?.allowLewdClasses === true;
    const isLewdForm = allowLewd && /\b(succubus|incubus|lust|pleasure|temptress|siren|allure)\b/.test(lower);

    const skills = replaceSkills
        ? [
            {
                name: `${name} Strikes`,
                type: 'ability',
                brief: isLewdForm
                    ? 'Overwhelm an opponent\'s senses and willpower with transformed poise.'
                    : 'Unleash fierce natural attacks empowered by your transformed body.',
                mechanics: isLewdForm
                    ? { kind: 'attack', resource: 'willpower', target: 'enemy', range: 2, willpowerDamage: '1d8+2', willpowerOutcome: 'surrender', save: 'will', maxUses: 3 }
                    : { kind: 'attack', resource: 'hp', target: 'enemy', range: 1, damage: '1d10+2', maxUses: 3 },
            },
            {
                name: `${name} Surge`,
                type: 'ability',
                brief: 'Channel your transformed physique to harden defenses and strike harder for 2 rounds.',
                mechanics: { kind: 'buff', target: 'self', acBonus: 2, attackBonus: 1, rounds: 2, bonusAction: true, maxUses: 2 },
            },
        ]
        : [
            {
                name: `${name} Resonance`,
                type: 'trait',
                brief: 'Passive: radiant aspect empowers reflexes and composure without replacing martial training.',
                passive: true,
                intent: 'passive',
                mechanics: { kind: 'special', passive: true, unlimited: true },
            },
            {
                name: `${name} Burst`,
                type: 'ability',
                brief: 'Project a focused pulse of your awakened aspect against nearby foes.',
                mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 4, damage: '1d8+2', maxUses: 2 },
            },
        ];

    const normalized = normalizeSkillForm({
        name,
        classLabel: name,
        ac: replaceSkills ? 15 : null,
        attackBonus: 2,
        attackRange: replaceSkills ? 1 : 4,
        damage: replaceSkills ? '1d8+2' : '',
        speed: replaceSkills ? 7 : null,
        notes: options.brief || (replaceSkills
            ? `Full transformation into ${name}, replacing ordinary class techniques with innate form instincts.`
            : `Empowering ${name} manifestation layering supernatural traits over existing skills.`),
        replaceSkills,
        skills,
        duration: { rounds: replaceSkills ? 5 : 4, permanent: false },
        compiled: true,
        source: 'fallback',
        status: 'resolved',
        owners: Array.isArray(options?.owners) ? options.owners : [],
        updatedAt: Date.now(),
    });

    if (normalized) {
        normalized.compiled = true;
        normalized.source = 'fallback';
        if (!Array.isArray(normalized.skills) || !normalized.skills.length) {
            normalized.skills = cloneJson(skills);
        }
    }
    return normalized;
}

export const DEFAULT_RACE_COMPILER_PROMPT = `You are the Dynamic Race & Bloodline Card Compiler. Given a species/race name, campaign setting, \`campaignRecords\` (Player Character Card and matching Campaign Records NPCs/lore), \`activeLorebooks\`, \`characterCards\` (selected SillyTavern character cards), and recent narrative context, compile ONE balanced, world-grounded Race Card as a single strict JSON object.

Rules:
- Return ONLY a single valid JSON object. No prose, no markdown fences, no commentary.
- **Grounding & Anti-Contamination:** Ground physiology, physical traits, senses, affinities, weaknesses, and racial abilities primarily in \`campaignRecords\`, \`activeLorebooks\`, and \`characterCards\` entries describing \`raceName\` (or characters belonging to \`raceName\`). Do NOT borrow physical traits or racial lore from unrelated species/characters that happen to appear in \`recentNarrative\`.
- Include ALL required top-level fields: \`name\`, \`brief\`, \`innateSkills\`, and \`awakened\` (plus \`kind\`, \`tags\`, \`traits\`, \`bonus\`, \`evolutionSeeds\`).
- \`innateSkills\`: provide 2–3 innate racial skills (1–2 passive traits + 1 active or utility skill), each as an object with \`name\`, \`type\`, \`brief\`, and \`mechanics\`. Prefix passive briefs with \`Passive:\`, battlefield utility briefs with \`Utility:\`, and social/exploration briefs with \`Noncombat:\`.
- \`bonus\`: include at most ONE bounded bonus object with \`"value": 1\` (NEVER above 1) targeting a saving throw (\`"fort"\`, \`"ref"\`, \`"will"\`) OR a skill name, or omit / set \`null\`.
- \`awakened\`: include \`{ "minLevel": 5, "awakeningTrigger": "<1 sentence trigger>", "skill": { "name", "type", "brief", "passive": true, "intent": "passive", "mechanics": { "kind": "special", "passive": true, "unlimited": true } } }\`.
- \`evolutionSeeds\`: provide 1–2 grounded future evolution paths \`[{ "name", "condition", "brief" }]\` (or \`[]\` for an apex race).
- Strictly honor \`allowLewdClasses\`: if \`false\`, keep \`"lewdCompatible": false\` and avoid adult/seduction themes; if \`true\`, seductive/alluring abilities may use \`"resource": "willpower"\`, \`"willpowerDamage"\`, and \`"willpowerOutcome"\` (\`"surrender"\` | \`"switch_side"\` | \`"incapacitate"\`).

JSON Schema:
{
  "name": "High Elf",
  "brief": "One or two concise sentences describing the species' physiology, heritage, and role in this setting.",
  "kind": "base",
  "parents": [],
  "lewdCompatible": false,
  "tags": ["fey", "arcane", "keen-senses"],
  "traits": {
    "summary": "Darkvision 60ft, agile poise, and natural resistance to charm magic.",
    "affinities": ["arcane", "nature"],
    "weaknesses": ["cold-iron", "low-fortitude"]
  },
  "innateSkills": [
    {
      "name": "Fey Ancestry",
      "type": "trait",
      "brief": "Passive: sharpened senses and advantage against charm and magical sleep.",
      "passive": true,
      "intent": "passive",
      "mechanics": { "kind": "special", "passive": true, "unlimited": true }
    },
    {
      "name": "Starlight Step",
      "type": "ability",
      "brief": "Utility: slip smoothly across short distances in a shimmer of astral mist.",
      "utility": true,
      "intent": "utility",
      "mechanics": { "kind": "special", "utility": true, "bonusAction": true, "maxUses": 2 }
    }
  ],
  "bonus": { "type": "skill", "target": "Perception", "value": 1 },
  "awakened": {
    "minLevel": 5,
    "awakeningTrigger": "Channel ancestral starlight at a leyline or moments of extreme peril.",
    "skill": {
      "name": "Highblood Resonance",
      "type": "trait",
      "brief": "Passive: awakened elder bloodline heightens arcane focus and reflexes.",
      "passive": true,
      "intent": "passive",
      "mechanics": { "kind": "special", "passive": true, "unlimited": true }
    }
  },
  "evolutionSeeds": [
    {
      "name": "Star Elf",
      "condition": "Awaken your High Elf bloodline and attune to a celestial sanctum.",
      "brief": "A luminous astral evolution of the High Elf lineage."
    }
  ]
}`;

export const RACE_CARD_JSON_SCHEMA = Object.freeze({
    type: 'object',
    properties: {
        name: { type: 'string' },
        brief: { type: 'string' },
        kind: { type: 'string' },
        parents: { type: 'array', items: { type: 'string' } },
        lewdCompatible: { type: 'boolean' },
        tags: { type: 'array', items: { type: 'string' } },
        traits: { type: 'object' },
        innateSkills: { type: 'array', items: { type: 'object' } },
        bonus: { type: 'object' },
        awakened: { type: 'object' },
        evolutionSeeds: { type: 'array', items: { type: 'object' } },
    },
    required: ['name', 'brief', 'innateSkills', 'awakened'],
});

export const DEFAULT_FORM_COMPILER_PROMPT = `You are the Transformation Form Compiler. Given a transformation form name, campaign setting, \`campaignRecords\` (Player Character Card and matching Campaign Records), \`activeLorebooks\`, \`characterCards\` (selected SillyTavern character cards), and recent narrative context, compile ONE balanced Transformation Form as a single strict JSON object.

Rules:
- Return ONLY a single valid JSON object. No prose, no markdown fences, no commentary.
- **Grounding & Anti-Contamination:** Ground the form's appearance, mechanics, and abilities primarily in \`campaignRecords\`, \`activeLorebooks\`, and \`characterCards\` entries describing \`formName\` (or characters using it); do NOT borrow traits from unrelated species/characters appearing only in \`recentNarrative\`.
- Set \`"replaceSkills": false\` for partial aspects/auras/stances/blessings, or \`"replaceSkills": true\` for full-body transformations (werewolf, dragon, beast, slime, true form).
- Provide 2 balanced form abilities in \`skills\` (each an object with \`name\`, \`type\`, \`brief\`, \`mechanics\`).
- Keep dice expressions (\`"1d8+2"\`) and combat bonuses modest for d20 progression.
- Strictly honor \`allowLewdClasses\`: if \`false\`, avoid adult/seduction themes.

JSON Schema:
{
  "name": "Werewolf Form",
  "notes": "Savage lupine transformation enhancing speed, claws, and ferocity.",
  "replaceSkills": true,
  "ac": 15,
  "attackBonus": 2,
  "speed": 7,
  "damage": "1d8+2",
  "duration": { "rounds": 5, "permanent": false },
  "skills": [
    {
      "name": "Rending Claws",
      "type": "ability",
      "brief": "Fierce lunging slash with natural fangs and claws.",
      "mechanics": { "kind": "attack", "resource": "hp", "target": "enemy", "range": 1, "damage": "1d8+2", "maxUses": 3 }
    },
    {
      "name": "Predator's Howl",
      "type": "ability",
      "brief": "Bolster resolve and reflexes for 2 rounds.",
      "mechanics": { "kind": "buff", "target": "self", "acBonus": 2, "attackBonus": 1, "rounds": 2, "bonusAction": true, "maxUses": 2 }
    }
  ]
}`;

export const TRANSFORMATION_FORM_JSON_SCHEMA = Object.freeze({
    type: 'object',
    properties: {
        name: { type: 'string' },
        notes: { type: 'string' },
        replaceSkills: { type: 'boolean' },
        ac: { type: 'integer' },
        attackBonus: { type: 'integer' },
        speed: { type: 'integer' },
        damage: { type: 'string' },
        skills: { type: 'array', items: { type: 'object' } },
        duration: { type: 'object' },
    },
    required: ['name', 'replaceSkills', 'skills'],
});

export const DEFAULT_RACE_DISCOVERY_PROMPT = `You are the Lineage & Transformation Discovery Scanner. Given a character's active race, bloodline state, race history, existing roster, setting, \`campaignRecords\` (Player Character Card and Campaign Records), \`activeLorebooks\`, \`characterCards\` (selected SillyTavern character cards), and recent narrative, suggest fitting racial evolutions (if \`evolutionsEnabled\`) and transformation forms (if \`transformationsEnabled\`) as a single strict JSON object.

Rules:
- Return ONLY a single valid JSON object with \`"evolutions"\` and \`"transformations"\` arrays. No prose, no markdown fences, no commentary.
- Return 0–4 grounded evolutions (when \`evolutionsEnabled\`) and 0–4 transformation forms (when \`transformationsEnabled\`), preferring paths consistent with \`campaignRecords\`, \`activeLorebooks\`, \`characterCards\`, and \`activeRace\`.
- Never duplicate \`activeRace\`, existing roster items, or lost options.
- Strictly honor \`allowLewdClasses\`: if \`false\`, do NOT include adult, lewd, seduction, or servitude concepts.

JSON Schema:
{
  "evolutions": [
    {
      "name": "Star Elf",
      "condition": "Awaken your High Elf bloodline beneath an astral leyline convergence.",
      "brief": "Radiant celestial evolution of High Elf heritage."
    }
  ],
  "transformations": [
    {
      "name": "Astral Aspect",
      "condition": "Channel starlight resonance under the open night sky.",
      "brief": "Luminous temporary aspect layering astral grace over existing skills.",
      "replaceSkills": false
    }
  ]
}`;

export const RACE_DISCOVERY_JSON_SCHEMA = Object.freeze({
    type: 'object',
    properties: {
        evolutions: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    name: { type: 'string' },
                    condition: { type: 'string' },
                    brief: { type: 'string' },
                },
                required: ['name', 'condition', 'brief'],
            },
        },
        transformations: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    name: { type: 'string' },
                    condition: { type: 'string' },
                    brief: { type: 'string' },
                    replaceSkills: { type: 'boolean' },
                },
                required: ['name', 'condition', 'brief'],
            },
        },
    },
    required: ['evolutions', 'transformations'],
});

function isPlainObj(v) {
    return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function coerceCompilerSkill(item, { defaultPassive = false } = {}) {
    if (typeof item === 'string') {
        const text = cleanStr(item.replace(/^\s*[-*+•]\s*/, ''), 360);
        if (!text) return null;
        const match = text.match(/^([^:—–\n-]+?)\s*(?::|—|–|\s+-\s+)\s*([\s\S]+)$/);
        const name = cleanStr(match ? match[1] : text, 80);
        if (!name) return null;
        const brief = cleanStr(match ? match[2] : '', 300);
        return {
            name,
            type: defaultPassive ? 'trait' : 'ability',
            brief,
            ...(defaultPassive ? { passive: true, intent: 'passive' } : {}),
        };
    }
    if (!isPlainObj(item)) return null;
    const name = cleanStr(item.name || item.title || item.skillName || item.skill_name || item.label, 80);
    if (!name) return null;
    const brief = cleanStr(item.brief || item.description || item.effect || item.summary, 300);
    const isPassive = item.passive === true
        || item.mechanics?.passive === true
        || String(item.intent || '').toLowerCase() === 'passive'
        || (defaultPassive && item.passive !== false && !item.mechanics?.damage && !item.mechanics?.heal);
    return {
        ...item,
        name,
        ...(brief ? { brief } : {}),
        type: cleanStr(item.type, 24) || (isPassive ? 'trait' : 'ability'),
        ...(isPassive ? { passive: true, intent: item.intent || 'passive' } : {}),
    };
}

function validateCompiledRaceCard(raw, expectedName, options = {}) {
    const errors = [];
    if (!isPlainObj(raw)) {
        return { ok: false, raceCard: null, errors: ['Response must be a JSON object.'] };
    }

    let doc = raw;
    if (!doc.innateSkills && !doc.innate_skills && !doc.racialSkills && !doc.racial_skills && !doc.skills && !doc.awakened) {
        const wrapped = doc.raceCard || doc.race_card || doc.race;
        if (isPlainObj(wrapped)) doc = wrapped;
    }

    const allowLewd = options?.allowLewdClasses === true;
    const name = cleanStr(doc.name || expectedName, 80);

    const rawTraits = doc.traits ?? doc.racialTraits ?? doc.racial_traits;
    const coercedTraits = {
        summary: '',
        affinities: Array.isArray(doc.affinities) ? doc.affinities : [],
        weaknesses: Array.isArray(doc.weaknesses) ? doc.weaknesses : [],
    };
    if (typeof rawTraits === 'string') {
        coercedTraits.summary = cleanStr(rawTraits, 240);
    } else if (Array.isArray(rawTraits)) {
        const traitBits = rawTraits
            .map(item => (typeof item === 'string'
                ? cleanStr(item, 80)
                : cleanStr(item?.summary || item?.brief || item?.description || item?.name, 80)))
            .filter(Boolean);
        coercedTraits.summary = cleanStr(traitBits.join('; '), 240);
    } else if (isPlainObj(rawTraits)) {
        coercedTraits.summary = cleanStr(
            rawTraits.summary || rawTraits.description || rawTraits.overview || doc.traitSummary,
            240,
        );
        if (Array.isArray(rawTraits.affinities)) coercedTraits.affinities = rawTraits.affinities;
        if (Array.isArray(rawTraits.weaknesses)) coercedTraits.weaknesses = rawTraits.weaknesses;
    }

    const brief = cleanStr(
        doc.brief || doc.description || doc.summary || doc.overview || doc.lore || doc.flavor || coercedTraits.summary,
        400,
    );

    const rawInnateSource = doc.innateSkills ?? doc.innate_skills ?? doc.racialSkills ?? doc.racial_skills ?? doc.skills;
    const coercedInnate = (Array.isArray(rawInnateSource) ? rawInnateSource : [])
        .map(sk => coerceCompilerSkill(sk, { defaultPassive: false }))
        .filter(Boolean);

    const rawAwakened = doc.awakened
        ?? doc.bloodlineAwakening
        ?? doc.bloodline_awakening
        ?? doc.awakenedBloodline
        ?? doc.awakenedSkill
        ?? doc.awakened_skill;
    let coercedAwakened = null;
    const fallbackAwakenLevel = Number(CLASS_RACE_DEFAULT_AWAKEN_LEVEL) || 5;
    if (isPlainObj(rawAwakened)) {
        const nestedSkill = coerceCompilerSkill(rawAwakened.skill, { defaultPassive: true });
        const flatSkill = !nestedSkill
            ? coerceCompilerSkill(rawAwakened, { defaultPassive: true })
            : null;
        const skill = nestedSkill || flatSkill;
        if (skill?.name) {
            coercedAwakened = {
                minLevel: Number(rawAwakened.minLevel ?? rawAwakened.min_level ?? rawAwakened.level) || fallbackAwakenLevel,
                skill,
                awakeningTrigger: cleanStr(
                    rawAwakened.awakeningTrigger || rawAwakened.awakening_trigger || rawAwakened.trigger || doc.awakeningTrigger,
                    240,
                ),
            };
        }
    } else if (typeof rawAwakened === 'string') {
        const skill = coerceCompilerSkill(rawAwakened, { defaultPassive: true });
        if (skill?.name) {
            coercedAwakened = {
                minLevel: fallbackAwakenLevel,
                skill,
                awakeningTrigger: cleanStr(doc.awakeningTrigger, 240),
            };
        }
    }

    if (!name) errors.push('Missing required top-level string field "name".');
    if (!brief) errors.push('Missing required top-level string field "brief".');
    if (!coercedInnate.length) {
        errors.push('Missing required array "innateSkills" with at least 1 valid skill object.');
    }
    if (!coercedAwakened?.skill?.name) {
        errors.push('Missing required object "awakened" containing "skill": { "name", "brief", ... }.');
    }
    if (errors.length) {
        return { ok: false, raceCard: null, errors };
    }

    let sanitizedBonus = null;
    if (isPlainObj(doc.bonus)) {
        let bonusType = cleanStr(doc.bonus.type, 20).toLowerCase();
        let bonusTarget = cleanStr(doc.bonus.target, 60);
        if (!bonusTarget && doc.bonus.save) {
            bonusType = 'save';
            bonusTarget = cleanStr(doc.bonus.save, 60);
        } else if (!bonusTarget && doc.bonus.skill) {
            bonusType = 'skill';
            bonusTarget = cleanStr(doc.bonus.skill, 60);
        }
        if (bonusTarget) {
            if (!bonusType) {
                bonusType = /^(?:fort|fortitude|con|ref|reflex|dex|will|willpower|wis)$/i.test(bonusTarget)
                    ? 'save'
                    : 'skill';
            }
            sanitizedBonus = {
                type: bonusType,
                target: bonusTarget,
                value: 1,
            };
        }
    }

    const sanitizedInnate = coercedInnate
        .filter(sk => allowLewd || !LEWD_RACE_DISCOVERY_RE.test(`${sk.name} ${sk.brief || ''}`))
        .slice(0, 4);

    if (!sanitizedInnate.length) {
        return { ok: false, raceCard: null, errors: ['No valid innateSkills remained after content filtering.'] };
    }

    const rawSeedsSource = doc.evolutionSeeds ?? doc.evolution_seeds ?? doc.evolutions;
    const coercedSeeds = (Array.isArray(rawSeedsSource) ? rawSeedsSource : [])
        .map(s => {
            if (typeof s === 'string') {
                const seedName = cleanStr(s, 80);
                return seedName ? { name: seedName, condition: '', brief: '' } : null;
            }
            if (!isPlainObj(s)) return null;
            const seedName = cleanStr(s.name || s.title, 80);
            if (!seedName) return null;
            return {
                name: seedName,
                condition: cleanStr(s.condition || s.unlockCondition || s.unlock_condition || s.requirement || s.trigger, 240),
                brief: cleanStr(s.brief || s.description || s.summary, 240),
            };
        })
        .filter(Boolean);

    const sanitizedSeeds = coercedSeeds
        .filter(s => allowLewd || !LEWD_RACE_DISCOVERY_RE.test(`${s.name} ${s.condition || ''} ${s.brief || ''}`))
        .slice(0, 2);

    const normalized = normalizeSkillRace({
        ...doc,
        id: slugifySkill(doc.id || expectedName || name, 'race'),
        name: expectedName ? cleanStr(expectedName, 80) : name,
        brief,
        traits: coercedTraits,
        kind: options?.kind && !doc.kind ? options.kind : doc.kind,
        lewdCompatible: allowLewd ? doc.lewdCompatible === true : false,
        innateSkills: sanitizedInnate,
        bonus: sanitizedBonus,
        awakened: coercedAwakened,
        evolutionSeeds: sanitizedSeeds,
        compiled: true,
        source: 'compiler',
        owners: Array.isArray(options?.owners) ? options.owners : (doc.owners || []),
        updatedAt: Date.now(),
    });

    if (!normalized) {
        return { ok: false, raceCard: null, errors: ['Failed to normalize race card.'] };
    }
    return { ok: true, raceCard: normalized, errors: [] };
}

function validateCompiledTransformationForm(raw, expectedName, options = {}) {
    const errors = [];
    if (!isPlainObj(raw)) {
        return { ok: false, form: null, errors: ['Response must be a JSON object.'] };
    }
    let doc = raw;
    if (!doc.skills && !doc.abilities && !doc.formSkills && !doc.form_skills) {
        const wrapped = doc.form || doc.transformationForm || doc.transformation_form || doc.transformation;
        if (isPlainObj(wrapped)) doc = wrapped;
    }

    const allowLewd = options?.allowLewdClasses === true;
    const name = cleanStr(doc.name || expectedName, 80);
    if (!name) errors.push('Missing required top-level string field "name".');
    const rawSkillList = doc.skills ?? doc.abilities ?? doc.formSkills ?? doc.form_skills;
    const rawSkills = (Array.isArray(rawSkillList) ? rawSkillList : [])
        .map(sk => coerceCompilerSkill(sk, { defaultPassive: false }))
        .filter(Boolean)
        .filter(sk => allowLewd || !LEWD_RACE_DISCOVERY_RE.test(`${sk.name} ${sk.brief || ''}`));
    if (!rawSkills.length) {
        errors.push('Missing required array "skills" with at least 1 valid ability object.');
    }
    if (errors.length) {
        return { ok: false, form: null, errors };
    }

    const replaceSkills = typeof doc.replaceSkills === 'boolean'
        ? doc.replaceSkills
        : (typeof doc.replace_skills === 'boolean' ? doc.replace_skills : true);
    const notes = cleanStr(doc.notes || doc.brief || doc.description || doc.summary, 500);
    const attackBonus = doc.attackBonus ?? doc.attack_bonus;
    const normalized = normalizeSkillForm({
        ...doc,
        id: slugifySkill(doc.id || expectedName || name, 'form'),
        name: expectedName ? cleanStr(expectedName, 80) : name,
        notes,
        brief: cleanStr(doc.brief || doc.description || doc.summary || notes, 400),
        attackBonus,
        replaceSkills,
        skills: rawSkills.slice(0, 6),
        compiled: true,
        source: 'compiler',
        status: 'resolved',
        owners: Array.isArray(options?.owners) ? options.owners : (doc.owners || []),
        updatedAt: Date.now(),
    });

    if (!normalized) {
        return { ok: false, form: null, errors: ['Failed to normalize transformation form.'] };
    }
    normalized.compiled = true;
    normalized.source = 'compiler';
    if (!Array.isArray(normalized.skills) || !normalized.skills.length) {
        normalized.skills = cloneJson(rawSkills.slice(0, 6));
    }
    return { ok: true, form: normalized, errors: [] };
}

/**
 * Compile a full Race Card once via the LLM compiler (with validation, retry,
 * and deterministic local fallback), caching the result in `registry.races`.
 * Strictly controlled by `settings.classSystemAllowLewdClasses === true` (never
 * checks `lewdCombatEnabled`).
 *
 * @param {string} raceName
 * @param {{ chatId?: string, setting?: string, campaignRecords?: string, lorebooks?: string, activeLorebooks?: string, recentNarrative?: string, kind?: string, owners?: object[], includePlayerCard?: boolean }} [context]
 * @param {Record<string, any>} [settings]
 * @param {{ chatId?: string, includePlayerCard?: boolean, force?: boolean, cache?: boolean, signal?: AbortSignal, skipLorebooks?: boolean, skipCampaignRecords?: boolean, skipCharacterCards?: boolean, stCtx?: object, loadWorldInfo?: Function, getWorldInfoNames?: Function, characters?: Array<object>, hydrateCharacterCards?: Function }} [options]
 * @returns {Promise<{ ok: boolean, raceCard: object|null, fromCache: boolean, fallback: boolean, lorebookBooksUsed?: string[], campaignSourcesUsed?: string[], characterCardsUsed?: string[], warnings: string[] }>}
 */
export async function compileRaceCardWithAgent(raceName, context = {}, settings = {}, options = {}) {
    const cleanName = cleanStr(raceName, 80);
    if (!cleanName) {
        return { ok: false, raceCard: null, fromCache: false, fallback: true, campaignSourcesUsed: [], characterCardsUsed: [], warnings: ['Race name is required.'] };
    }

    if (options.force !== true) {
        const cached = findSkillRace(settings, cleanName);
        if (cached?.compiled === true) {
            return { ok: true, raceCard: cached, fromCache: true, fallback: false, campaignSourcesUsed: [], characterCardsUsed: [], warnings: [] };
        }
    }

    // Strictly controlled by classSystemAllowLewdClasses — NEVER checks lewdCombatEnabled.
    const allowLewdClasses = settings?.classSystemAllowLewdClasses === true;
    const systemPrompt = String(settings?.classSystemRaceCompilerPrompt || '').trim() || DEFAULT_RACE_COMPILER_PROMPT;
    const explicitLore = cleanMultilineStr(context?.lorebooks || context?.activeLorebooks, 6000);
    let lorebookBooksUsed = [];
    let combinedLorebooks = explicitLore;
    if (settings?.classSystemInjectLorebooks === true && options.skipLorebooks !== true) {
        const loaded = await loadClassCodexLorebooks(settings, {
            queryTerms: [cleanName, 'race', 'species', 'bloodline'],
            maxChars: 6000,
            stCtx: options.stCtx,
            loadWorldInfo: options.loadWorldInfo,
            getWorldInfoNames: options.getWorldInfoNames,
        });
        if (loaded.text) {
            lorebookBooksUsed = loaded.loadedBooks;
            combinedLorebooks = explicitLore ? `${explicitLore}\n\n${loaded.text}` : loaded.text;
        }
    }

    const explicitCampaignRecords = cleanMultilineStr(context?.campaignRecords, 3600);
    const ownerNames = (Array.isArray(context?.owners) ? context.owners : [])
        .filter(o => o && (!o.type || o.type === 'character') && o.name)
        .map(o => o.name);
    let campaignSourcesUsed = [];
    let combinedCampaignRecords = explicitCampaignRecords;
    if (options.skipCampaignRecords !== true) {
        const campaignLoaded = await loadCampaignRecordsForRaceCompiler(settings, {
            chatId: options.chatId || context?.chatId || '',
            targetName: cleanName,
            ownerNames,
            includePlayerCard: options.includePlayerCard === true || context?.includePlayerCard === true,
            mode: 'compile',
            maxChars: 3600,
            stCtx: options.stCtx,
            loadWorldInfo: options.loadWorldInfo,
            getWorldInfoNames: options.getWorldInfoNames,
        });
        if (campaignLoaded.sourcesUsed?.length) {
            campaignSourcesUsed = campaignLoaded.sourcesUsed;
        }
        if (campaignLoaded.text) {
            combinedCampaignRecords = explicitCampaignRecords
                ? `${explicitCampaignRecords}\n\n${campaignLoaded.text}`
                : campaignLoaded.text;
        }
    }

    const explicitCharacterCards = cleanMultilineStr(context?.characterCards, 4500);
    let characterCardsUsed = [];
    let combinedCharacterCards = explicitCharacterCards;
    if (settings?.classSystemInjectCharacterCards === true && options.skipCharacterCards !== true) {
        const loadedCards = await loadClassCodexCharacterCards(settings, {
            maxChars: 4500,
            stCtx: options.stCtx,
            characters: options.characters,
            hydrateCharacterCards: options.hydrateCharacterCards,
        });
        if (loadedCards.loadedCards?.length) {
            characterCardsUsed = loadedCards.loadedCards;
        }
        if (loadedCards.text) {
            combinedCharacterCards = explicitCharacterCards
                ? `${explicitCharacterCards}\n\n${loadedCards.text}`
                : loadedCards.text;
        }
    }

    const basePayload = {
        raceName: cleanName,
        kind: context?.kind || 'base',
        allowLewdClasses,
        setting: cleanStr(context?.setting, 1200),
        campaignRecords: cleanMultilineStr(combinedCampaignRecords, 4000),
        activeLorebooks: cleanMultilineStr(combinedLorebooks, 6500),
        ...(combinedCharacterCards ? { characterCards: cleanMultilineStr(combinedCharacterCards, 5000) } : {}),
        recentNarrative: cleanStr(context?.recentNarrative, 1500),
    };

    const reqSettings = compilerRequestSettings(settings);
    const warnings = [];
    let lastError = '';

    for (let attempt = 0; attempt <= MAX_COMPILER_RETRIES; attempt += 1) {
        const userPrompt = attempt === 0
            ? `Compile the Race Card for "${cleanName}".\n\nContext:\n\`\`\`json\n${JSON.stringify(basePayload, null, 2)}\n\`\`\``
            : `Your previous JSON had validation errors: ${lastError}\nReturn ONLY a corrected single JSON object matching the schema for "${cleanName}".\n\nContext:\n\`\`\`json\n${JSON.stringify(basePayload, null, 2)}\n\`\`\``;
        try {
            const raw = await sendStateRequest(reqSettings, systemPrompt, userPrompt, options.signal || null, {
                jsonSchema: RACE_CARD_JSON_SCHEMA,
                debugSource: 'Race Compiler',
            });
            const extracted = extractCompilerJson(raw);
            if (!extracted.value) {
                lastError = extracted.error || 'Could not parse JSON.';
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            const validated = validateCompiledRaceCard(extracted.value, cleanName, {
                allowLewdClasses,
                kind: basePayload.kind,
                owners: context?.owners,
            });
            if (!validated.ok) {
                lastError = validated.errors.join(' ');
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            if (options.cache !== false && settings && typeof settings === 'object') {
                upsertSkillRace(settings, validated.raceCard, { force: options.force === true });
            }
            return {
                ok: true,
                raceCard: validated.raceCard,
                fromCache: false,
                fallback: false,
                lorebookBooksUsed,
                campaignSourcesUsed,
                characterCardsUsed,
                warnings,
            };
        } catch (err) {
            lastError = err?.message || String(err);
            warnings.push(`Attempt ${attempt + 1} failed: ${lastError}`);
            break;
        }
    }

    if (warnings.length) {
        console.warn('[RPG Tracker] Race Compiler fell back to local template for', cleanName, warnings);
    }

    const fallbackCard = buildFallbackRaceCard(cleanName, {
        kind: basePayload.kind,
        allowLewdClasses,
        owners: context?.owners,
    });
    if (options.cache !== false && settings && typeof settings === 'object') {
        upsertSkillRace(settings, fallbackCard, { force: options.force === true });
    }
    return {
        ok: true,
        raceCard: fallbackCard,
        fromCache: false,
        fallback: true,
        lorebookBooksUsed,
        campaignSourcesUsed,
        characterCardsUsed,
        warnings,
    };
}

/**
 * Compile a Transformation Form once via the LLM compiler (with validation,
 * retry, and deterministic local fallback), caching via `upsertSkillForm`.
 *
 * @param {string} formName
 * @param {{ chatId?: string, setting?: string, campaignRecords?: string, lorebooks?: string, activeLorebooks?: string, characterCards?: string, recentNarrative?: string, owners?: object[], includePlayerCard?: boolean }} [context]
 * @param {Record<string, any>} [settings]
 * @param {{ chatId?: string, includePlayerCard?: boolean, force?: boolean, cache?: boolean, signal?: AbortSignal, skipLorebooks?: boolean, skipCampaignRecords?: boolean, skipCharacterCards?: boolean, stCtx?: object, loadWorldInfo?: Function, getWorldInfoNames?: Function, characters?: Array<object>, hydrateCharacterCards?: Function }} [options]
 * @returns {Promise<{ ok: boolean, form: object|null, fromCache: boolean, fallback: boolean, lorebookBooksUsed?: string[], campaignSourcesUsed?: string[], characterCardsUsed?: string[], warnings: string[] }>}
 */
export async function compileTransformationFormWithAgent(formName, context = {}, settings = {}, options = {}) {
    const cleanName = cleanStr(formName, 80);
    if (!cleanName) {
        return { ok: false, form: null, fromCache: false, fallback: true, campaignSourcesUsed: [], characterCardsUsed: [], warnings: ['Form name is required.'] };
    }

    if (options.force !== true) {
        const cached = findSkillForm(settings, cleanName);
        if (cached?.compiled === true && Array.isArray(cached.skills) && cached.skills.length) {
            return { ok: true, form: cached, fromCache: true, fallback: false, campaignSourcesUsed: [], characterCardsUsed: [], warnings: [] };
        }
    }

    // Strictly controlled by classSystemAllowLewdClasses — NEVER checks lewdCombatEnabled.
    const allowLewdClasses = settings?.classSystemAllowLewdClasses === true;
    const systemPrompt = String(settings?.classSystemFormCompilerPrompt || '').trim() || DEFAULT_FORM_COMPILER_PROMPT;
    const explicitLore = cleanMultilineStr(context?.lorebooks || context?.activeLorebooks, 5000);
    let lorebookBooksUsed = [];
    let combinedLorebooks = explicitLore;
    if (settings?.classSystemInjectLorebooks === true && options.skipLorebooks !== true) {
        const loaded = await loadClassCodexLorebooks(settings, {
            queryTerms: [cleanName, 'transformation', 'form'],
            maxChars: 5000,
            stCtx: options.stCtx,
            loadWorldInfo: options.loadWorldInfo,
            getWorldInfoNames: options.getWorldInfoNames,
        });
        if (loaded.text) {
            lorebookBooksUsed = loaded.loadedBooks;
            combinedLorebooks = explicitLore ? `${explicitLore}\n\n${loaded.text}` : loaded.text;
        }
    }

    const explicitCampaignRecords = cleanMultilineStr(context?.campaignRecords, 3600);
    const ownerNames = (Array.isArray(context?.owners) ? context.owners : [])
        .filter(o => o && (!o.type || o.type === 'character') && o.name)
        .map(o => o.name);
    let campaignSourcesUsed = [];
    let combinedCampaignRecords = explicitCampaignRecords;
    if (options.skipCampaignRecords !== true) {
        const campaignLoaded = await loadCampaignRecordsForRaceCompiler(settings, {
            chatId: options.chatId || context?.chatId || '',
            targetName: cleanName,
            ownerNames,
            includePlayerCard: options.includePlayerCard === true || context?.includePlayerCard === true,
            mode: 'compile',
            maxChars: 3600,
            stCtx: options.stCtx,
            loadWorldInfo: options.loadWorldInfo,
            getWorldInfoNames: options.getWorldInfoNames,
        });
        if (campaignLoaded.sourcesUsed?.length) {
            campaignSourcesUsed = campaignLoaded.sourcesUsed;
        }
        if (campaignLoaded.text) {
            combinedCampaignRecords = explicitCampaignRecords
                ? `${explicitCampaignRecords}\n\n${campaignLoaded.text}`
                : campaignLoaded.text;
        }
    }

    const explicitCharacterCards = cleanMultilineStr(context?.characterCards, 4500);
    let characterCardsUsed = [];
    let combinedCharacterCards = explicitCharacterCards;
    if (settings?.classSystemInjectCharacterCards === true && options.skipCharacterCards !== true) {
        const loadedCards = await loadClassCodexCharacterCards(settings, {
            maxChars: 4500,
            stCtx: options.stCtx,
            characters: options.characters,
            hydrateCharacterCards: options.hydrateCharacterCards,
        });
        if (loadedCards.loadedCards?.length) {
            characterCardsUsed = loadedCards.loadedCards;
        }
        if (loadedCards.text) {
            combinedCharacterCards = explicitCharacterCards
                ? `${explicitCharacterCards}\n\n${loadedCards.text}`
                : loadedCards.text;
        }
    }

    const basePayload = {
        formName: cleanName,
        allowLewdClasses,
        setting: cleanStr(context?.setting, 1200),
        campaignRecords: cleanMultilineStr(combinedCampaignRecords, 4000),
        activeLorebooks: cleanMultilineStr(combinedLorebooks, 5500),
        ...(combinedCharacterCards ? { characterCards: cleanMultilineStr(combinedCharacterCards, 5000) } : {}),
        recentNarrative: cleanStr(context?.recentNarrative, 1500),
    };

    const reqSettings = compilerRequestSettings(settings);
    const warnings = [];
    let lastError = '';

    for (let attempt = 0; attempt <= MAX_COMPILER_RETRIES; attempt += 1) {
        const userPrompt = attempt === 0
            ? `Compile the Transformation Form for "${cleanName}".\n\nContext:\n\`\`\`json\n${JSON.stringify(basePayload, null, 2)}\n\`\`\``
            : `Your previous JSON had validation errors: ${lastError}\nReturn ONLY a corrected single JSON object matching the schema for "${cleanName}".\n\nContext:\n\`\`\`json\n${JSON.stringify(basePayload, null, 2)}\n\`\`\``;
        try {
            const raw = await sendStateRequest(reqSettings, systemPrompt, userPrompt, options.signal || null, {
                jsonSchema: TRANSFORMATION_FORM_JSON_SCHEMA,
                debugSource: 'Transformation Form Compiler',
            });
            const extracted = extractCompilerJson(raw);
            if (!extracted.value) {
                lastError = extracted.error || 'Could not parse JSON.';
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            const validated = validateCompiledTransformationForm(extracted.value, cleanName, {
                allowLewdClasses,
                owners: context?.owners,
            });
            if (!validated.ok) {
                lastError = validated.errors.join(' ');
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            if (options.cache !== false && settings && typeof settings === 'object') {
                upsertSkillForm(settings, validated.form, { force: options.force === true });
            }
            return {
                ok: true,
                form: validated.form,
                fromCache: false,
                fallback: false,
                lorebookBooksUsed,
                campaignSourcesUsed,
                characterCardsUsed,
                warnings,
            };
        } catch (err) {
            lastError = err?.message || String(err);
            warnings.push(`Attempt ${attempt + 1} failed: ${lastError}`);
            break;
        }
    }

    if (warnings.length) {
        console.warn('[RPG Tracker] Transformation Form Compiler fell back to local template for', cleanName, warnings);
    }

    const fallbackForm = buildFallbackTransformationForm(cleanName, {
        allowLewdClasses,
        owners: context?.owners,
    });
    if (options.cache !== false && settings && typeof settings === 'object') {
        upsertSkillForm(settings, fallbackForm, { force: options.force === true });
    }
    return {
        ok: true,
        form: fallbackForm,
        fromCache: false,
        fallback: true,
        lorebookBooksUsed,
        campaignSourcesUsed,
        characterCardsUsed,
        warnings,
    };
}

function addExcludedLineageName(excluded, value) {
    const clean = sanitizeClassDisplayName(value, 120) || cleanStr(value, 120);
    if (!clean) return;
    const slug = slugifySkill(clean, '');
    const key = normalizeSkillKey(clean);
    if (slug) excluded.keys.add(slug);
    if (key) excluded.keys.add(key);
    excluded.names.push(clean);
}

function isExcludedLineageName(excluded, value) {
    const clean = sanitizeClassDisplayName(value, 120) || cleanStr(value, 120);
    if (!clean) return true;
    const slug = slugifySkill(clean, '');
    const key = normalizeSkillKey(clean);
    if ((slug && excluded.keys.has(slug)) || (key && excluded.keys.has(key))) return true;
    return excluded.names.some(existing => areClassNamesEquivalent(existing, clean));
}

function collectLineageDiscoveryExcludedSet(subject = null, context = {}) {
    const excluded = { keys: new Set(), names: [] };
    if (subject && typeof subject === 'object') {
        addExcludedLineageName(excluded, subject.raceName);
        addExcludedLineageName(excluded, subject.raceId);
        addExcludedLineageName(excluded, subject.activeFormName);
        addExcludedLineageName(excluded, subject.activeFormId);
        const roster = subject.raceRoster && typeof subject.raceRoster === 'object' ? subject.raceRoster : {};
        for (const bucket of ['evolutions', 'transformations']) {
            for (const item of Array.isArray(roster[bucket]) ? roster[bucket] : []) {
                if (!item) continue;
                addExcludedLineageName(excluded, item.name);
                addExcludedLineageName(excluded, item.raceId || item.formId || item.id);
            }
        }
        if (subject.raceHistory && typeof subject.raceHistory === 'object') {
            for (const hist of Object.values(subject.raceHistory)) {
                if (!hist) continue;
                if (hist.reclaimLocked === true) {
                    addExcludedLineageName(excluded, hist.name);
                    addExcludedLineageName(excluded, hist.raceId);
                }
            }
        }
    }
    for (const extra of [
        ...(Array.isArray(context?.existingRaces) ? context.existingRaces : []),
        ...(Array.isArray(context?.lostRaces) ? context.lostRaces : []),
    ]) {
        addExcludedLineageName(excluded, typeof extra === 'string' ? extra : (extra?.name || extra?.raceName));
    }
    return excluded;
}

/**
 * Deterministic offline discovery fallback mining loaded lorebooks, active race
 * archetype, and narrative context for fitting evolutions and transformation forms.
 *
 * @param {object|null} [subject]
 * @param {object} [context]
 * @param {{ allowLewdClasses?: boolean, evolutionsEnabled?: boolean, transformationsEnabled?: boolean }} [options]
 * @returns {{ evolutions: Array<{ name: string, condition: string, brief: string }>, transformations: Array<{ name: string, condition: string, brief: string, replaceSkills: boolean }> }}
 */
export function buildFallbackRaceDiscoveries(subject = null, context = {}, options = {}) {
    const allowLewd = options?.allowLewdClasses === true || context?.allowLewdClasses === true;
    const evolutionsEnabled = options?.evolutionsEnabled !== false;
    const transformationsEnabled = options?.transformationsEnabled !== false;
    const excluded = collectLineageDiscoveryExcludedSet(subject, context);

    const evolutions = [];
    const transformations = [];

    const pushEvolution = (name, condition, brief) => {
        if (!evolutionsEnabled || evolutions.length >= 4) return false;
        const cleanName = sanitizeClassDisplayName(name, 80) || cleanStr(name, 80);
        const cleanCondition = cleanStr(condition, 200);
        const cleanBrief = cleanStr(brief, 200);
        if (!cleanName || !cleanCondition) return false;
        if (isExcludedLineageName(excluded, cleanName)) return false;
        if (!allowLewd && LEWD_RACE_DISCOVERY_RE.test(`${cleanName} ${cleanCondition} ${cleanBrief}`)) return false;
        addExcludedLineageName(excluded, cleanName);
        evolutions.push({
            name: cleanName,
            condition: cleanCondition,
            brief: cleanBrief || `Evolved ${cleanName} lineage shaped by world lore.`,
        });
        return true;
    };

    const pushTransformation = (name, condition, brief, replaceSkills = true) => {
        if (!transformationsEnabled || transformations.length >= 4) return false;
        const cleanName = sanitizeClassDisplayName(name, 80) || cleanStr(name, 80);
        const cleanCondition = cleanStr(condition, 200);
        const cleanBrief = cleanStr(brief, 200);
        if (!cleanName || !cleanCondition) return false;
        if (isExcludedLineageName(excluded, cleanName)) return false;
        if (!allowLewd && LEWD_RACE_DISCOVERY_RE.test(`${cleanName} ${cleanCondition} ${cleanBrief}`)) return false;
        addExcludedLineageName(excluded, cleanName);
        transformations.push({
            name: cleanName,
            condition: cleanCondition,
            brief: cleanBrief || `Transformative ${cleanName} state.`,
            replaceSkills: Boolean(replaceSkills),
        });
        return true;
    };

    const loreEntries = Array.isArray(context?.lorebookEntries) ? context.lorebookEntries : [];
    for (const entry of loreEntries) {
        if (!entry || typeof entry !== 'object') continue;
        const keysText = Array.isArray(entry.keys) ? entry.keys.join(' ') : '';
        const text = `${entry.title || ''} ${keysText} ${entry.content || ''}`;
        if (!allowLewd && LEWD_RACE_DISCOVERY_RE.test(text)) continue;

        const title = cleanStr(entry.title || entry.keys?.[0], 80)
            .replace(/\s+(?:species|race|form|transformation|evolution|bloodline)$/i, '')
            .trim();
        if (!title) continue;

        if (/\b(form|transform|shapeshift|aspect|beast\s+mode|avatar|curse|werewolf)\b/i.test(text)) {
            const isAspect = /\b(aspect|aura|stance|blessing)\b/i.test(title);
            pushTransformation(
                title,
                `Discover and attune to the ${title} transformation referenced in lore.`,
                cleanStr(entry.content, 160) || `Lore-grounded ${title} transformation.`,
                !isAspect,
            );
        } else if (/\b(race|species|bloodline|kin|elder|ascend|evolut)\b/i.test(text)) {
            pushEvolution(
                title,
                `Uncover the ${title} bloodline rite or lineage catalyst.`,
                cleanStr(entry.content, 160) || `Lore-grounded ${title} evolutionary path.`,
            );
        }
    }

    const activeRaceName = cleanStr(subject?.raceName, 80);
    if (activeRaceName) {
        const archetype = inferRaceArchetype(activeRaceName, allowLewd);
        if (evolutionsEnabled && !evolutions.length) {
            const evoSeeds = {
                elf: { name: `Elder ${activeRaceName}`, condition: `Awaken your ${activeRaceName} bloodline at a starlit leyline.`, brief: `Radiant elder evolution of ${activeRaceName}.` },
                dragon: { name: `Apex ${activeRaceName}`, condition: `Awaken your ${activeRaceName} heart and overcome an elemental trial.`, brief: `Apex draconic ascension of ${activeRaceName}.` },
                beastkin: { name: `Primal ${activeRaceName}`, condition: `Awaken your ${activeRaceName} bloodline in a moonlit hunt.`, brief: `Fierce alpha evolution of ${activeRaceName}.` },
                lewd_fiend: { name: `Sovereign ${activeRaceName}`, condition: `Awaken your dark bloodline and claim dominion over a rival.`, brief: `Alluring apex evolution of ${activeRaceName}.` },
                undead_construct: { name: `Mythic ${activeRaceName}`, condition: `Reforge your core with rare arcane resonance.`, brief: `Perfected eternal evolution of ${activeRaceName}.` },
                dwarf_orc: { name: `Titanborn ${activeRaceName}`, condition: `Awaken ancestral might against an overwhelming foe.`, brief: `Unbreakable titan-blooded evolution of ${activeRaceName}.` },
                slime_monster: { name: `Sovereign ${activeRaceName}`, condition: `Absorb a rare catalyst and stabilize your awakened core.`, brief: `Apex adaptive evolution of ${activeRaceName}.` },
                human: { name: `Paragon ${activeRaceName}`, condition: `Awaken your inner spark through a legendary proving deed.`, brief: `Transcendent mortal evolution of ${activeRaceName}.` },
            };
            const pick = evoSeeds[archetype] || evoSeeds.human;
            pushEvolution(pick.name, pick.condition, pick.brief);
        }
        if (transformationsEnabled && !transformations.length) {
            const formSeeds = {
                elf: { name: 'Starlight Aspect', condition: 'Channel astral resonance under the open night sky.', brief: 'Luminous fey aspect layering astral grace over existing skills.', replaceSkills: false },
                dragon: { name: 'Draconic True Form', condition: 'Unleash your inner wyrm in a moment of desperate fury.', brief: 'Full draconic transformation replacing ordinary techniques with wyrm might.', replaceSkills: true },
                beastkin: { name: 'Dire Beast Form', condition: 'Surrender to primal instinct under a full moon or fierce battle.', brief: 'Full bestial transformation built for speed and claws.', replaceSkills: true },
                lewd_fiend: { name: 'Crimson Allure Form', condition: 'Embrace your awakened dark bloodline in an intimate confrontation.', brief: 'Intoxicating fiendish form empowering willpower dominance.', replaceSkills: true },
                undead_construct: { name: 'Overdrive Core Stance', condition: 'Unlock emergency core resonance under lethal threat.', brief: 'Fortified combat stance bolstering defenses without erasing skills.', replaceSkills: false },
                dwarf_orc: { name: 'Ancestral Titan Aura', condition: 'Call upon forebear fury when holding the line.', brief: 'Unstoppable ancestral aura reinforcing grit and strikes.', replaceSkills: false },
                slime_monster: { name: 'Abyssal Mimic Form', condition: 'Study and replicate a formidable monster\'s anatomy.', brief: 'Full-body monstrous shapeshift tailored for combat.', replaceSkills: true },
                human: { name: 'Heroic Limit Aspect', condition: 'Break past mortal limits in a defining climax.', brief: 'Focused surge of latent potential layering power over existing abilities.', replaceSkills: false },
            };
            const pick = formSeeds[archetype] || formSeeds.human;
            pushTransformation(pick.name, pick.condition, pick.brief, pick.replaceSkills);
        }
    }

    return {
        evolutions: evolutions.slice(0, 4),
        transformations: transformations.slice(0, 4),
    };
}

function validateRaceDiscoveryOutput(raw, subject, context, { allowLewdClasses = false, evolutionsEnabled = true, transformationsEnabled = true } = {}) {
    if (!isPlainObj(raw)) {
        return { ok: false, evolutions: [], transformations: [], errors: ['Discovery response must be a JSON object.'] };
    }
    let doc = raw;
    if (!Array.isArray(doc.evolutions) && !Array.isArray(doc.transformations)) {
        const wrapped = doc.discoveries || doc.discovery;
        if (isPlainObj(wrapped)) doc = wrapped;
    }
    if (!Array.isArray(doc.evolutions) && !Array.isArray(doc.transformations)) {
        return { ok: false, evolutions: [], transformations: [], errors: ['Missing "evolutions" and "transformations" arrays.'] };
    }

    const excluded = collectLineageDiscoveryExcludedSet(subject, context);
    const evolutions = [];
    const transformations = [];

    if (evolutionsEnabled) {
        for (const item of Array.isArray(doc.evolutions) ? doc.evolutions : []) {
            if (evolutions.length >= 4) break;
            if (!isPlainObj(item)) continue;
            const name = sanitizeClassDisplayName(item.name || item.title, 80) || cleanStr(item.name || item.title, 80);
            const condition = cleanStr(item.condition || item.unlockCondition || item.unlock_condition || item.requirement || item.trigger, 200);
            const brief = cleanStr(item.brief || item.description || item.summary, 200);
            if (!name || !condition) continue;
            if (isExcludedLineageName(excluded, name)) continue;
            if (!allowLewdClasses && LEWD_RACE_DISCOVERY_RE.test(`${name} ${condition} ${brief}`)) continue;
            addExcludedLineageName(excluded, name);
            evolutions.push({
                name,
                condition,
                brief: brief || `Evolutionary ${name} path.`,
            });
        }
    }

    if (transformationsEnabled) {
        for (const item of Array.isArray(doc.transformations) ? doc.transformations : []) {
            if (transformations.length >= 4) break;
            if (!isPlainObj(item)) continue;
            const name = sanitizeClassDisplayName(item.name || item.title, 80) || cleanStr(item.name || item.title, 80);
            const condition = cleanStr(item.condition || item.unlockCondition || item.unlock_condition || item.requirement || item.trigger, 200);
            const brief = cleanStr(item.brief || item.description || item.summary, 200);
            if (!name || !condition) continue;
            if (isExcludedLineageName(excluded, name)) continue;
            if (!allowLewdClasses && LEWD_RACE_DISCOVERY_RE.test(`${name} ${condition} ${brief}`)) continue;
            addExcludedLineageName(excluded, name);
            transformations.push({
                name,
                condition,
                brief: brief || `Transformative ${name} state.`,
                replaceSkills: typeof item.replaceSkills === 'boolean'
                    ? item.replaceSkills
                    : (typeof item.replace_skills === 'boolean' ? item.replace_skills : true),
            });
        }
    }

    if (!evolutions.length && !transformations.length) {
        return {
            ok: false,
            evolutions: [],
            transformations: [],
            errors: ['No valid non-duplicate evolutions or transformations returned.'],
        };
    }

    return {
        ok: true,
        evolutions,
        transformations,
        errors: [],
    };
}

/**
 * Scan active lorebooks, setting, and recent narrative for fitting racial
 * evolutions (`evolutionsEnabled`) and transformation forms (`transformationsEnabled`),
 * honoring `allowLewdClasses` and deduplicating against existing roster/history,
 * with deterministic local fallback.
 *
 * @param {object|null} subject
 * @param {{ chatId?: string, setting?: string, campaignRecords?: string, lorebooks?: string, activeLorebooks?: string, characterCards?: string, lorebookEntries?: Array<object>, recentNarrative?: string, existingRaces?: string[], lostRaces?: string[], owners?: object[], includePlayerCard?: boolean }} [context]
 * @param {Record<string, any>} [settings]
 * @param {{ chatId?: string, includePlayerCard?: boolean, signal?: AbortSignal, skipLorebooks?: boolean, skipCampaignRecords?: boolean, skipCharacterCards?: boolean, evolutionsEnabled?: boolean, transformationsEnabled?: boolean, stCtx?: object, loadWorldInfo?: Function, getWorldInfoNames?: Function, characters?: Array<object>, hydrateCharacterCards?: Function }} [options]
 * @returns {Promise<{ ok: boolean, evolutions: Array<object>, transformations: Array<object>, fallback: boolean, lorebookBooksUsed: string[], campaignSourcesUsed: string[], characterCardsUsed: string[], warnings: string[] }>}
 */
export async function discoverRaceOptionsWithAgent(subject, context = {}, settings = {}, options = {}) {
    const evolutionsEnabled = options.evolutionsEnabled !== undefined
        ? options.evolutionsEnabled === true
        : (settings?.classSystemRaceEvolutionsEnabled !== undefined ? settings.classSystemRaceEvolutionsEnabled === true : true);
    const transformationsEnabled = options.transformationsEnabled !== undefined
        ? options.transformationsEnabled === true
        : (settings?.classSystemTransformationsEnabled !== undefined ? settings.classSystemTransformationsEnabled === true : true);

    if (!evolutionsEnabled && !transformationsEnabled) {
        return {
            ok: true,
            evolutions: [],
            transformations: [],
            fallback: false,
            lorebookBooksUsed: [],
            campaignSourcesUsed: [],
            characterCardsUsed: [],
            warnings: [],
        };
    }

    // Strictly controlled by classSystemAllowLewdClasses — NEVER checks lewdCombatEnabled.
    const allowLewdClasses = settings?.classSystemAllowLewdClasses === true;
    const systemPrompt = String(settings?.classSystemRaceDiscoveryPrompt || '').trim() || DEFAULT_RACE_DISCOVERY_PROMPT;

    const explicitLore = cleanMultilineStr(context?.lorebooks || context?.activeLorebooks, 6000);
    let lorebookBooksUsed = [];
    let loadedEntries = Array.isArray(context?.lorebookEntries) ? [...context.lorebookEntries] : [];
    let combinedLorebooks = explicitLore;

    if (settings?.classSystemInjectLorebooks === true && options.skipLorebooks !== true) {
        const loaded = await loadClassCodexLorebooks(settings, {
            queryTerms: [subject?.raceName, 'race', 'species', 'evolution', 'transformation', 'bloodline'].filter(Boolean),
            maxChars: 8000,
            stCtx: options.stCtx,
            loadWorldInfo: options.loadWorldInfo,
            getWorldInfoNames: options.getWorldInfoNames,
        });
        if (loaded.loadedBooks?.length) {
            lorebookBooksUsed = loaded.loadedBooks;
        }
        if (Array.isArray(loaded.entries) && loaded.entries.length) {
            loadedEntries = [...loadedEntries, ...loaded.entries];
        }
        if (loaded.text) {
            combinedLorebooks = explicitLore ? `${explicitLore}\n\n${loaded.text}` : loaded.text;
        }
    }

    const explicitCampaignRecords = cleanMultilineStr(context?.campaignRecords, 3600);
    const ownerNames = [
        ...(Array.isArray(context?.owners) ? context.owners : [])
            .filter(o => o && (!o.type || o.type === 'character') && o.name)
            .map(o => o.name),
        ...(subject?.name ? [subject.name] : []),
    ];
    let campaignSourcesUsed = [];
    let combinedCampaignRecords = explicitCampaignRecords;
    if (options.skipCampaignRecords !== true) {
        const campaignLoaded = await loadCampaignRecordsForRaceCompiler(settings, {
            chatId: options.chatId || context?.chatId || '',
            targetName: cleanStr(subject?.raceName, 80),
            ownerNames,
            includePlayerCard: options.includePlayerCard === true || context?.includePlayerCard === true,
            mode: 'discovery',
            maxChars: 3600,
            stCtx: options.stCtx,
            loadWorldInfo: options.loadWorldInfo,
            getWorldInfoNames: options.getWorldInfoNames,
        });
        if (campaignLoaded.sourcesUsed?.length) {
            campaignSourcesUsed = campaignLoaded.sourcesUsed;
        }
        if (Array.isArray(campaignLoaded.entries) && campaignLoaded.entries.length) {
            const seenEntryKeys = new Set(
                loadedEntries.map(e => `${String(e?.bookName || '').toLowerCase()}::${String(e?.title || '').toLowerCase()}`),
            );
            for (const entry of campaignLoaded.entries) {
                const key = `${String(entry?.bookName || '').toLowerCase()}::${String(entry?.title || '').toLowerCase()}`;
                if (seenEntryKeys.has(key)) continue;
                seenEntryKeys.add(key);
                loadedEntries.push(entry);
            }
        }
        if (campaignLoaded.text) {
            combinedCampaignRecords = explicitCampaignRecords
                ? `${explicitCampaignRecords}\n\n${campaignLoaded.text}`
                : campaignLoaded.text;
        }
    }

    const explicitCharacterCards = cleanMultilineStr(context?.characterCards, 4500);
    let characterCardsUsed = [];
    let combinedCharacterCards = explicitCharacterCards;
    if (settings?.classSystemInjectCharacterCards === true && options.skipCharacterCards !== true) {
        const loadedCards = await loadClassCodexCharacterCards(settings, {
            maxChars: 4500,
            stCtx: options.stCtx,
            characters: options.characters,
            hydrateCharacterCards: options.hydrateCharacterCards,
        });
        if (loadedCards.loadedCards?.length) {
            characterCardsUsed = loadedCards.loadedCards;
        }
        if (loadedCards.text) {
            combinedCharacterCards = explicitCharacterCards
                ? `${explicitCharacterCards}\n\n${loadedCards.text}`
                : loadedCards.text;
        }
    }

    const roster = subject?.raceRoster && typeof subject.raceRoster === 'object' ? subject.raceRoster : {};
    const payload = {
        activeRace: cleanStr(subject?.raceName, 80),
        bloodlineAwakened: subject?.bloodlineAwakened === true,
        evolutionsEnabled,
        transformationsEnabled,
        existingRoster: {
            evolutions: (Array.isArray(roster.evolutions) ? roster.evolutions : []).map(i => ({ name: i.name, status: i.status })),
            transformations: (Array.isArray(roster.transformations) ? roster.transformations : []).map(i => ({ name: i.name, status: i.status })),
        },
        allowLewdClasses,
        setting: cleanStr(context?.setting, 1200),
        campaignRecords: cleanMultilineStr(combinedCampaignRecords, 4000),
        activeLorebooks: cleanMultilineStr(combinedLorebooks, 8500),
        ...(combinedCharacterCards ? { characterCards: cleanMultilineStr(combinedCharacterCards, 5000) } : {}),
        recentNarrative: cleanStr(context?.recentNarrative, 1500),
    };

    const reqSettings = compilerRequestSettings(settings);
    const warnings = [];
    let lastError = '';

    for (let attempt = 0; attempt <= MAX_COMPILER_RETRIES; attempt += 1) {
        const userPrompt = attempt === 0
            ? `Scan active lorebooks, setting, and recent narrative to discover fitting racial evolutions and transformation forms.\n\nContext:\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``
            : `Your previous JSON had validation errors: ${lastError}\nReturn ONLY a corrected single JSON object matching { "evolutions": [...], "transformations": [...] }.\n\nContext:\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
        try {
            const raw = await sendStateRequest(reqSettings, systemPrompt, userPrompt, options.signal || null, {
                jsonSchema: RACE_DISCOVERY_JSON_SCHEMA,
                debugSource: 'Race Discovery',
            });
            const extracted = extractCompilerJson(raw);
            if (!extracted.value) {
                lastError = extracted.error || 'Could not parse JSON.';
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            const validated = validateRaceDiscoveryOutput(extracted.value, subject, context, {
                allowLewdClasses,
                evolutionsEnabled,
                transformationsEnabled,
            });
            if (!validated.ok) {
                lastError = validated.errors.join(' ');
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            return {
                ok: true,
                evolutions: validated.evolutions,
                transformations: validated.transformations,
                fallback: false,
                lorebookBooksUsed,
                campaignSourcesUsed,
                characterCardsUsed,
                warnings,
            };
        } catch (err) {
            lastError = err?.message || String(err);
            warnings.push(`Attempt ${attempt + 1} failed: ${lastError}`);
            break;
        }
    }

    if (warnings.length) {
        console.warn('[RPG Tracker] Race Discovery fell back to local template:', warnings);
    }

    const fallback = buildFallbackRaceDiscoveries(
        subject,
        {
            ...context,
            lorebookEntries: loadedEntries,
        },
        {
            allowLewdClasses,
            evolutionsEnabled,
            transformationsEnabled,
        },
    );

    return {
        ok: true,
        evolutions: fallback.evolutions,
        transformations: fallback.transformations,
        fallback: true,
        lorebookBooksUsed,
        campaignSourcesUsed,
        characterCardsUsed,
        warnings,
    };
}
