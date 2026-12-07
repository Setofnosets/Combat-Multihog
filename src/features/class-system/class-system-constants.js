/**
 * class-system-constants.js — shared constants, bounded-accuracy caps, and
 * pure mastery-tier helpers for the opt-in Dynamic Class System.
 *
 * Deliberately dependency-free so every class-system module and test can
 * import it without risk of circular dependencies.
 */

export const CLASS_SYSTEM_VERSION = 1;
export const CLASS_SYSTEM_BY_CHAT_KEY = 'classSystemByChat';
export const CLASS_SYSTEM_MAX_SNAPSHOTS = 20;
export const CLASS_SYSTEM_MAX_APPLIED_KEYS = 50;
export const CLASS_SYSTEM_MAX_RECENT_EVENTS = 24;
export const CLASS_AMBITION_MAX_HOOKS_PER_STEP = 3;
export const CLASS_AMBITION_MAX_GENERAL_HOOKS = 4;
export const CLASS_SYSTEM_MAX_COMPANIONS = 24;
export const CLASS_SYSTEM_MAX_NPC_CONTEXT = 6;

export const CLASS_KINDS = Object.freeze([
    'base',
    'promotion',
    'hybrid',
    'discoverable',
    'forced',
]);

export const RACE_KINDS = Object.freeze([
    'base',
    'evolution',
    'forced',
    'hybrid',
]);

export const CLASS_RACE_DEFAULT_AWAKEN_LEVEL = 5;

export const CLASS_MASTERY_TIERS = Object.freeze([
    Object.freeze({ id: 'novice', label: 'Novice', min: 0, max: 24 }),
    Object.freeze({ id: 'apprentice', label: 'Apprentice', min: 25, max: 49 }),
    Object.freeze({ id: 'adept', label: 'Adept', min: 50, max: 74 }),
    Object.freeze({ id: 'expert', label: 'Expert', min: 75, max: 99 }),
    Object.freeze({ id: 'mastered', label: 'Mastered', min: 100, max: 100 }),
]);

export const CLASS_MASTERY_TIER_IDS = Object.freeze(
    CLASS_MASTERY_TIERS.map(tier => tier.id),
);

export const CLASS_MASTERY_TICK_AMOUNTS = Object.freeze({
    minor: 5,
    moderate: 12,
    major: 25,
    combatMinion: 6,
    combatSoldier: 8,
    combatElite: 12,
    combatBoss: 18,
    combatLegendary: 25,
    skillUse: 3,
    skillUseEncounterCap: 9,
    levelUp: 15,
});

/** Bounded accuracy caps for cumulative permanent mastery bonuses across all mastered classes. */
export const CLASS_MAX_CUMULATIVE_SAVE_BONUS = 2;
export const CLASS_MAX_CUMULATIVE_SKILL_BONUS = 3;

/**
 * Resolve the mastery tier descriptor for a numeric mastery score (`0–100`).
 * @param {number} mastery
 * @returns {{ id: string, label: string, min: number, max: number }}
 */
export function getMasteryTier(mastery) {
    const raw = Number(mastery);
    const value = Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 0;
    for (let index = CLASS_MASTERY_TIERS.length - 1; index >= 0; index -= 1) {
        const tier = CLASS_MASTERY_TIERS[index];
        if (value >= tier.min) return tier;
    }
    return CLASS_MASTERY_TIERS[0];
}

/**
 * Return the `0..4` index for either a tier id (`'novice'..'mastered'`) or a numeric mastery value.
 * @param {string|number} tierIdOrMastery
 * @returns {number}
 */
export function getMasteryTierIndex(tierIdOrMastery) {
    if (typeof tierIdOrMastery === 'number') {
        const tier = getMasteryTier(tierIdOrMastery);
        return CLASS_MASTERY_TIER_IDS.indexOf(tier.id);
    }
    const id = String(tierIdOrMastery || '').trim().toLowerCase();
    const idx = CLASS_MASTERY_TIER_IDS.indexOf(id);
    if (idx >= 0) return idx;
    const numeric = Number(tierIdOrMastery);
    if (Number.isFinite(numeric)) {
        return CLASS_MASTERY_TIER_IDS.indexOf(getMasteryTier(numeric).id);
    }
    return 0;
}

/**
 * Clamp a mastery score into `0–100`, honoring the optional Capstone Gate.
 * When `requireCapstone` is true and `!capstoneCompleted`, normal progression
 * holds at `99` and sets `capstonePending = true` until the Capstone Trial is completed.
 *
 * @param {number} value
 * @param {{ requireCapstone?: boolean, capstoneCompleted?: boolean }} [options]
 * @returns {{ mastery: number, capstonePending: boolean, mastered: boolean, tier: { id: string, label: string, min: number, max: number } }}
 */
export function clampMastery(value, options = {}) {
    const requireCapstone = options?.requireCapstone === true;
    const capstoneCompleted = options?.capstoneCompleted === true;
    const numeric = Number(value);
    const bounded = Number.isFinite(numeric)
        ? Math.max(0, Math.min(100, Math.round(numeric)))
        : 0;

    if (requireCapstone && !capstoneCompleted && bounded >= 100) {
        return {
            mastery: 99,
            capstonePending: true,
            mastered: false,
            tier: getMasteryTier(99),
        };
    }

    const mastered = bounded >= 100;
    return {
        mastery: bounded,
        capstonePending: false,
        mastered,
        tier: getMasteryTier(bounded),
    };
}

const CATEGORY_LABEL_RE = '(?:promotion(?:\\s+path|\\s+class)?|hybrid(?:\\s+class)?|discoverable(?:\\s+class)?|base\\s+class|forced(?:\\s+class)?)';
const TRAILING_BRACKET_TAG_RE = new RegExp(
    `\\s*\\[(?:ready|unlocked|available|locked|lost|sealed|reclaim(?:\\s+ready)?|${CATEGORY_LABEL_RE})\\]\\s*$`,
    'i',
);
const TRAILING_PAREN_CATEGORY_RE = new RegExp(`\\s*\\(\\s*(${CATEGORY_LABEL_RE}|class)\\s*\\)\\s*$`, 'i');
const TRAILING_SEP_CATEGORY_RE = new RegExp(`\\s*(?:[—–:,]|\\s-\\s|\\.)\\s*(${CATEGORY_LABEL_RE})\\s*$`, 'i');

function normalizeCategoryToken(raw) {
    const lower = String(raw || '').trim().toLowerCase();
    if (/promotion/.test(lower)) return 'promotion';
    if (/hybrid/.test(lower)) return 'hybrid';
    if (/discover/.test(lower)) return 'discoverable';
    return '';
}

function stripOuterFormatting(value) {
    let text = String(value ?? '').replace(/\s+/g, ' ').trim();
    let prev = '';
    while (text && text !== prev) {
        prev = text;
        text = text
            .replace(/^(\*\*|__|\*|_|`|["'“”‘’])+/, '')
            .replace(/(\*\*|__|\*|_|`|["'“”‘’])+$/, '')
            .trim();
    }
    return text;
}

/**
 * Strip leaked category suffixes (`— Discoverable`, `(Discoverable)`, `, Promotion Path`),
 * status brackets (`[Ready]`), markdown wrappers, and trailing punctuation from a class name,
 * while also returning any detected reveal category (`'promotion' | 'hybrid' | 'discoverable' | ''`).
 *
 * @param {string} raw
 * @returns {{ name: string, category: string }}
 */
export function extractCategoryAndCleanName(raw) {
    let text = stripOuterFormatting(raw);
    let category = '';
    if (!text) return { name: '', category: '' };

    let prev = '';
    while (text && text !== prev) {
        prev = text;
        text = stripOuterFormatting(text).replace(/[.,;:]+$/, '').trim();

        const bracketMatch = text.match(TRAILING_BRACKET_TAG_RE);
        if (bracketMatch) {
            if (!category) category = normalizeCategoryToken(bracketMatch[0]);
            text = text.slice(0, bracketMatch.index).trim();
            continue;
        }

        const parenMatch = text.match(TRAILING_PAREN_CATEGORY_RE);
        if (parenMatch) {
            if (!category) category = normalizeCategoryToken(parenMatch[1]);
            text = text.slice(0, parenMatch.index).trim();
            continue;
        }

        const sepMatch = text.match(TRAILING_SEP_CATEGORY_RE);
        if (sepMatch) {
            if (!category) category = normalizeCategoryToken(sepMatch[1]);
            text = text.slice(0, sepMatch.index).trim();
            continue;
        }
    }

    text = stripOuterFormatting(text).replace(/[.,;:]+$/, '').trim();
    return { name: text, category };
}

/**
 * Return a clean display name for a class, stripping formatting wrappers and
 * leaked roster category/status tags while preserving hyphenated names like `Battle-Maid`.
 *
 * @param {string} raw
 * @param {number} [max=80]
 * @returns {string}
 */
export function sanitizeClassDisplayName(raw, max = 80) {
    return extractCategoryAndCleanName(raw).name.slice(0, max).trim();
}

function stripLeadingArticle(lowerText) {
    return lowerText.replace(/^(?:the|a|an)\s+(?=[a-z0-9])/i, '').trim();
}

function stemSingularToken(word) {
    const w = String(word || '').toLowerCase();
    if (!w || w.length <= 3) return w;
    if (/(?:ss|us|is|os)$/.test(w)) return w;
    if (w.length > 4 && /ies$/.test(w)) return `${w.slice(0, -3)}i`;
    if (w.length > 3 && /ie$/.test(w)) return `${w.slice(0, -2)}i`;
    if (w.length > 3 && /y$/.test(w)) return `${w.slice(0, -1)}i`;
    if (w.length > 4 && /(?:ch|sh|x|z)es$/.test(w)) return w.slice(0, -2);
    if (w.endsWith('s')) return w.slice(0, -1);
    return w;
}

function tokenizeCanonicalWords(raw) {
    const cleaned = sanitizeClassDisplayName(raw, 120)
        .toLowerCase()
        .replace(/[’']/g, '');
    const stripped = stripLeadingArticle(cleaned);
    return stripped.split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Collapsed alphanumeric canonical key for a class name (`"The Shadow-Blade"` -> `"shadowblade"`).
 * @param {string} raw
 * @returns {string}
 */
export function canonicalClassKey(raw) {
    return tokenizeCanonicalWords(raw).join('');
}

/**
 * Singularized stem key for a class name (`"Shadow Blades"` -> `"shadowblade"`, `"Valkyries"` -> `"valkyri"`).
 * @param {string} raw
 * @returns {string}
 */
export function canonicalClassStemKey(raw) {
    return tokenizeCanonicalWords(raw).map(stemSingularToken).join('');
}

function levenshteinDistance(a, b) {
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    const prev = new Array(n + 1);
    const curr = new Array(n + 1);
    for (let j = 0; j <= n; j += 1) prev[j] = j;
    for (let i = 1; i <= m; i += 1) {
        curr[0] = i;
        const ca = a.charCodeAt(i - 1);
        for (let j = 1; j <= n; j += 1) {
            const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
            curr[j] = Math.min(
                prev[j] + 1,
                curr[j - 1] + 1,
                prev[j - 1] + cost,
            );
        }
        for (let j = 0; j <= n; j += 1) prev[j] = curr[j];
    }
    return prev[n];
}

function isNearTypoMatch(stemA, stemB) {
    if (!stemA || !stemB) return false;
    if (stemA === stemB) return true;
    const minLen = Math.min(stemA.length, stemB.length);
    const lenDiff = Math.abs(stemA.length - stemB.length);
    if (minLen < 7 || stemA[0] !== stemB[0]) return false;
    const maxDist = minLen >= 11 ? 2 : 1;
    if (lenDiff > maxDist) return false;
    return levenshteinDistance(stemA, stemB) <= maxDist;
}

/**
 * Determine whether two class names refer to the same class, catching formatting
 * wrappers, leaked category tags, leading articles, spacing/hyphenation variants,
 * singular/plural differences, and minor typos on longer class names while
 * avoiding false merges of short distinct classes (e.g. `Mage` vs `Sage` or
 * `Night Blade` vs `Light Blade`).
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function areClassNamesEquivalent(a, b) {
    const keyA = canonicalClassKey(a);
    const keyB = canonicalClassKey(b);
    if (!keyA || !keyB) return false;
    if (keyA === keyB) return true;

    const wordsA = tokenizeCanonicalWords(a).map(stemSingularToken);
    const wordsB = tokenizeCanonicalWords(b).map(stemSingularToken);
    const stemA = wordsA.join('');
    const stemB = wordsB.join('');
    if (!stemA || !stemB) return false;
    if (stemA === stemB) return true;

    // Multi-word same-length comparison: require every word pair to match or be a safe long-word typo
    // so "Dark Mage" never merges with "Dark Sage" and "Night Blade" never merges with "Light Blade".
    if (wordsA.length > 1 && wordsA.length === wordsB.length) {
        let fuzzyUsed = 0;
        for (let i = 0; i < wordsA.length; i += 1) {
            if (wordsA[i] === wordsB[i]) continue;
            if (isNearTypoMatch(wordsA[i], wordsB[i])) {
                fuzzyUsed += 1;
                continue;
            }
            return false;
        }
        return fuzzyUsed <= 1;
    }

    // Single-word or merged-compound typo match (e.g. "Chronomancer" vs "Chronomanser", "Shadowblade" vs "Shadowblad").
    if (wordsA.length === 1 || wordsB.length === 1) {
        return isNearTypoMatch(stemA, stemB);
    }

    return false;
}

