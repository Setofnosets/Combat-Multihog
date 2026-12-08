/**
 * class-system-lorebooks.js — Lorebook discovery, multi-select filtering, and
 * relevance-prioritized context loading for the Dynamic Class Codex and its
 * Class Card & Ambition Checklist compilers.
 *
 * Mirrors the State Tracker's `ctxWorldInfo` + `lorebookFilter` convention:
 * - When `settings.classSystemInjectLorebooks !== true`, nothing is loaded.
 * - When enabled and `settings.classSystemLorebookFilter` has one or more book
 *   names, only those selected lorebooks are loaded.
 * - When enabled and the filter array is empty, all available lorebooks are
 *   loaded automatically.
 */

import { resolveBooksToScan } from '../../state/lorebook-keyring.js';
import { getCharacterCardField, hydrateCharacterCards } from '../../state/character-cards.js';

const DOMAIN_HINTS = [
    'class',
    'classes',
    'promotion',
    'hybrid',
    'archetype',
    'profession',
    'job',
    'order',
    'guild',
    'faction',
    'school',
    'academy',
    'sect',
    'magic',
    'skill',
    'ability',
    'spell',
    'mastery',
    'rank',
    'tier',
    'trial',
    'oath',
    'ritual',
    'transformation',
];

function cleanBookName(value) {
    return String(value ?? '').trim();
}

export function normalizeLorebookFilterList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
        const name = cleanBookName(raw);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push(name);
    }
    return out;
}

function resolveStContext(explicitCtx = null) {
    if (explicitCtx && typeof explicitCtx === 'object') return explicitCtx;
    try {
        if (typeof SillyTavern !== 'undefined' && typeof SillyTavern?.getContext === 'function') {
            return SillyTavern.getContext() || null;
        }
        if (typeof globalThis !== 'undefined' && typeof globalThis.SillyTavern?.getContext === 'function') {
            return globalThis.SillyTavern.getContext() || null;
        }
    } catch (_) { /* non-fatal */ }
    return null;
}

/**
 * Discover all available SillyTavern lorebook names using the same 3-stage
 * fallback chain as the State Tracker's lorebook picker.
 *
 * @param {object|null} [stCtx]
 * @returns {Promise<string[]>}
 */
export async function getAvailableLorebookNames(stCtx = null) {
    const ctx = resolveStContext(stCtx);
    let worldNames = [];
    try {
        worldNames = ctx?.getWorldInfoNames?.() ?? [];

        if (!worldNames.length && typeof ctx?.updateWorldInfoList === 'function') {
            await ctx.updateWorldInfoList();
            worldNames = ctx?.getWorldInfoNames?.() ?? [];
        }

        if (!worldNames.length && typeof globalThis.fetch === 'function' && typeof ctx?.getRequestHeaders === 'function') {
            try {
                const resp = await globalThis.fetch('/api/settings/get', {
                    method: 'POST',
                    headers: ctx.getRequestHeaders(),
                    body: JSON.stringify({}),
                });
                if (resp?.ok) {
                    const data = await resp.json();
                    worldNames = data?.world_names ?? [];
                }
            } catch (_) { /* fallback exhausted */ }
        }
    } catch (_) {
        worldNames = [];
    }

    return normalizeLorebookFilterList(worldNames).sort((a, b) => a.localeCompare(b));
}

function extractEntryKeys(entry) {
    const raw = [];
    if (Array.isArray(entry?.key)) raw.push(...entry.key);
    else if (typeof entry?.key === 'string') raw.push(...entry.key.split(','));
    if (Array.isArray(entry?.keysecondary)) raw.push(...entry.keysecondary);
    else if (typeof entry?.keysecondary === 'string') raw.push(...entry.keysecondary.split(','));
    return [...new Set(raw.map(k => String(k || '').trim()).filter(Boolean))];
}

function scoreEntryRelevance(entry, queryTermsLower = []) {
    const title = String(entry.title || '').toLowerCase();
    const keysText = (entry.keys || []).join(' ').toLowerCase();
    const content = String(entry.content || '').toLowerCase();

    let score = 0;
    for (const term of queryTermsLower) {
        if (!term || term.length < 2) continue;
        if (title.includes(term)) score += 12;
        if (keysText.includes(term)) score += 9;
        if (content.includes(term)) score += 5;
        // Also reward partial token matches for multi-word class names (e.g. "Warrior Maid")
        const tokens = term.split(/[^a-z0-9]+/).filter(t => t.length >= 3);
        if (tokens.length > 1) {
            for (const tok of tokens) {
                if (title.includes(tok)) score += 4;
                else if (keysText.includes(tok)) score += 3;
                else if (content.includes(tok)) score += 1;
            }
        }
    }

    let domainHits = 0;
    for (const hint of DOMAIN_HINTS) {
        if (title.includes(hint) || keysText.includes(hint)) {
            domainHits += 2;
        } else if (content.includes(hint)) {
            domainHits += 1;
        }
        if (domainHits >= 6) break;
    }
    score += Math.min(6, domainHits);
    return score;
}

/**
 * Format loaded lorebook entries into a compact, newline-preserving reference
 * block for Class Card / Ambition compilers. Preserves natural order when all
 * entries fit within `maxChars`; prioritizes query-relevant entries when over
 * budget so class/faction definitions are never crowded out by unrelated lore.
 *
 * @param {Array<{ bookName: string, title: string, keys: string[], content: string }>} entries
 * @param {{ bookNames?: string[], queryTerms?: string[], maxChars?: number }} [options]
 * @returns {{ text: string, includedEntries: number, truncated: boolean }}
 */
export function formatLorebookEntriesForCompiler(entries = [], options = {}) {
    if (!Array.isArray(entries) || !entries.length) {
        return { text: '', includedEntries: 0, truncated: false };
    }
    const maxChars = Math.max(400, Number(options.maxChars) || 6000);
    const bookNames = normalizeLorebookFilterList(
        options.bookNames?.length ? options.bookNames : entries.map(e => e.bookName),
    );
    const header = `## CLASS CODEX LOREBOOKS (${bookNames.join(', ')})\n`;

    const formatBlock = (entry) => {
        const titlePart = entry.title ? entry.title : 'Entry';
        const keyPart = entry.keys?.length ? ` [keys: ${entry.keys.slice(0, 6).join(', ')}]` : '';
        return `### [${entry.bookName}] ${titlePart}${keyPart}\n${entry.content}`;
    };

    const rawBlocks = entries.map((entry, idx) => ({
        entry,
        idx,
        block: formatBlock(entry),
    }));

    const fullJoined = `${header}${rawBlocks.map(item => item.block).join('\n---\n')}`;
    if (fullJoined.length <= maxChars) {
        return {
            text: fullJoined,
            includedEntries: rawBlocks.length,
            truncated: false,
        };
    }

    const queryTermsLower = (Array.isArray(options.queryTerms) ? options.queryTerms : [])
        .map(t => String(t || '').trim().toLowerCase())
        .filter(Boolean);

    const ranked = rawBlocks
        .map(item => ({
            ...item,
            score: scoreEntryRelevance(item.entry, queryTermsLower),
        }))
        .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));

    const chosen = [];
    let usedChars = header.length;
    for (const item of ranked) {
        const sepLen = chosen.length > 0 ? 5 : 0; // "\n---\n"
        if (usedChars + sepLen + item.block.length <= maxChars) {
            chosen.push(item.block);
            usedChars += sepLen + item.block.length;
        } else {
            const remaining = maxChars - usedChars - sepLen;
            if (remaining >= 180) {
                chosen.push(`${item.block.slice(0, remaining - 1).trimEnd()}…`);
                usedChars = maxChars;
            }
            break;
        }
    }

    return {
        text: chosen.length ? `${header}${chosen.join('\n---\n')}` : '',
        includedEntries: chosen.length,
        truncated: chosen.length < rawBlocks.length || usedChars >= maxChars,
    };
}

/**
 * Load all enabled entries from the lorebooks configured for the Class Codex.
 *
 * @param {Record<string, any>} [settings]
 * @param {{ force?: boolean, queryTerms?: string[], maxChars?: number, stCtx?: object, loadWorldInfo?: (bookName: string) => Promise<any>, getWorldInfoNames?: () => Promise<string[]>|string[] }} [options]
 * @returns {Promise<{ enabled: boolean, selectedBooks: string[], loadedBooks: string[], entries: Array<{ bookName: string, title: string, keys: string[], content: string }>, text: string, totalEntries: number, includedEntries: number, truncated: boolean }>}
 */
export async function loadClassCodexLorebooks(settings = {}, options = {}) {
    const empty = {
        enabled: false,
        selectedBooks: [],
        loadedBooks: [],
        entries: [],
        text: '',
        totalEntries: 0,
        includedEntries: 0,
        truncated: false,
    };
    const isEnabled = options.force === true || settings?.classSystemInjectLorebooks === true;
    if (!isEnabled) return empty;

    const stCtx = resolveStContext(options.stCtx);
    const selectedBooks = normalizeLorebookFilterList(settings?.classSystemLorebookFilter);
    let booksToLoad = selectedBooks;
    if (!booksToLoad.length) {
        if (typeof options.getWorldInfoNames === 'function') {
            booksToLoad = normalizeLorebookFilterList(await options.getWorldInfoNames());
        } else {
            booksToLoad = await getAvailableLorebookNames(stCtx);
        }
    }

    if (!booksToLoad.length) {
        return { ...empty, enabled: true, selectedBooks };
    }

    const loader = typeof options.loadWorldInfo === 'function'
        ? options.loadWorldInfo
        : (typeof stCtx?.loadWorldInfo === 'function' ? (name) => stCtx.loadWorldInfo(name) : null);

    if (!loader) {
        return { ...empty, enabled: true, selectedBooks };
    }

    const entries = [];
    const loadedBooks = [];

    for (const bookName of booksToLoad) {
        try {
            const bookData = await loader(bookName);
            if (!bookData?.entries || typeof bookData.entries !== 'object') continue;
            let bookHadEntry = false;
            for (const rawEntry of Object.values(bookData.entries)) {
                if (!rawEntry || rawEntry.disable) continue;
                const content = String(rawEntry.content || '').trim();
                if (!content) continue;
                const keys = extractEntryKeys(rawEntry);
                const title = String(rawEntry.comment || keys[0] || '').trim();
                entries.push({ bookName, title, keys, content });
                bookHadEntry = true;
            }
            if (bookHadEntry) loadedBooks.push(bookName);
        } catch (err) {
            if (settings?.debugMode) {
                console.warn(`[RPG Tracker] Class Codex failed to load lorebook "${bookName}":`, err);
            }
        }
    }

    const formatted = formatLorebookEntriesForCompiler(entries, {
        bookNames: loadedBooks.length ? loadedBooks : booksToLoad,
        queryTerms: options.queryTerms,
        maxChars: options.maxChars,
    });

    return {
        enabled: true,
        selectedBooks,
        loadedBooks,
        entries,
        text: formatted.text,
        totalEntries: entries.length,
        includedEntries: formatted.includedEntries,
        truncated: formatted.truncated,
    };
}

/**
 * Pure summary helper for rendering Class Codex lorebook status labels.
 * @param {Record<string, any>} [settings]
 * @returns {{ enabled: boolean, count: number, books: string[], label: string }}
 */
export function summarizeClassLorebookSelection(settings = {}) {
    const enabled = settings?.classSystemInjectLorebooks === true;
    const books = normalizeLorebookFilterList(settings?.classSystemLorebookFilter);
    if (!enabled) {
        return { enabled: false, count: books.length, books, label: 'Off' };
    }
    if (!books.length) {
        return { enabled: true, count: 0, books: [], label: 'All available' };
    }
    return {
        enabled: true,
        count: books.length,
        books,
        label: books.length === 1 ? books[0] : `${books.length} selected`,
    };
}

const CLASS_HINT_BONUS_TERMS = [
    'class',
    'classes',
    'archetype',
    'order',
    'guild',
    'school',
    'rank',
    'mastery',
];

function scoreClassHintEntry(entry, queryTermsLower = []) {
    const title = String(entry?.title || '').toLowerCase();
    const keysText = (Array.isArray(entry?.keys) ? entry.keys : []).join(' ').toLowerCase();
    const content = String(entry?.content || '').toLowerCase();

    let score = 0;
    for (const hint of DOMAIN_HINTS) {
        if (title.includes(hint) || keysText.includes(hint)) {
            score += 2;
        } else if (content.includes(hint)) {
            score += 1;
        }
    }

    for (const bonus of CLASS_HINT_BONUS_TERMS) {
        if (title.includes(bonus) || keysText.includes(bonus)) {
            score += 3;
        } else if (content.includes(bonus)) {
            score += 2;
        }
    }

    if (queryTermsLower.length) {
        for (const term of queryTermsLower) {
            if (!term || term.length < 2) continue;
            if (title.includes(term)) score += 6;
            else if (keysText.includes(term)) score += 4;
            else if (content.includes(term)) score += 2;
        }
    }

    return score;
}

/**
 * Score and compress loaded lorebook entries into compact one-line bullets for
 * GM class-discovery context without bloating the main prompt.
 *
 * @param {Array<{ bookName?: string, title?: string, keys?: string[], content?: string }>} [entries]
 * @param {{ maxChars?: number, maxEntries?: number, queryTerms?: string[] }} [options]
 * @returns {{ text: string, count: number }}
 */
export function extractClassLorebookHints(entries = [], options = {}) {
    if (!Array.isArray(entries) || !entries.length) {
        return { text: '', count: 0 };
    }

    const maxChars = Math.max(120, Number(options.maxChars) || 1500);
    const maxEntries = Math.max(1, Number(options.maxEntries) || 14);
    const queryTermsLower = (Array.isArray(options.queryTerms) ? options.queryTerms : [])
        .map(t => String(t || '').trim().toLowerCase())
        .filter(Boolean);

    const ranked = entries
        .map((entry, idx) => {
            const rawContent = String(entry?.content || '').replace(/\s+/g, ' ').trim();
            if (!rawContent) return null;
            const score = scoreClassHintEntry(entry, queryTermsLower);
            return { entry, idx, rawContent, score };
        })
        .filter(item => item && item.score > 0)
        .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));

    if (!ranked.length) {
        return { text: '', count: 0 };
    }

    const lines = [];
    let usedChars = 0;

    for (const item of ranked) {
        if (lines.length >= maxEntries) break;
        const bookName = cleanBookName(item.entry?.bookName) || 'Lorebook';
        const title = String(item.entry?.title || item.entry?.keys?.[0] || 'Entry').replace(/\s+/g, ' ').trim();
        const snippet = item.rawContent.length > 120
            ? `${item.rawContent.slice(0, 120).trimEnd()}...`
            : item.rawContent;
        const line = `- [${bookName}] ${title}: ${snippet}`;
        const sepLen = lines.length > 0 ? 1 : 0;

        if (usedChars + sepLen + line.length <= maxChars) {
            lines.push(line);
            usedChars += sepLen + line.length;
        } else if (lines.length === 0 && maxChars >= 24) {
            lines.push(`${line.slice(0, maxChars - 3).trimEnd()}...`);
            break;
        } else {
            break;
        }
    }

    return {
        text: lines.join('\n'),
        count: lines.length,
    };
}

/**
 * Load selected Class Codex lorebooks and return a compact one-line bullet
 * summary for live GM prompt injection, or `''` when disabled or empty.
 *
 * @param {Record<string, any>} [settings]
 * @param {{ maxChars?: number, maxEntries?: number, queryTerms?: string[], stCtx?: object, loadWorldInfo?: Function, getWorldInfoNames?: Function }} [options]
 * @returns {Promise<string>}
 */
export async function loadClassLorebookSummaryForGm(settings = {}, options = {}) {
    if (settings?.classSystemInjectLorebooks !== true) return '';
    const loaded = await loadClassCodexLorebooks(settings, { maxChars: 12000, ...options });
    const hints = extractClassLorebookHints(loaded.entries, {
        maxChars: options.maxChars || 1500,
        maxEntries: options.maxEntries || 14,
        queryTerms: options.queryTerms,
    });
    return hints.text || '';
}

const GENERIC_RACE_STOP_TOKENS = new Set([
    'race', 'species', 'form', 'aspect', 'stance', 'aura', 'bloodline', 'lineage',
    'true', 'elder', 'high', 'dark', 'wood', 'half', 'greater', 'lesser', 'ancient',
    'prime', 'apex', 'primal', 'royal', 'noble', 'hybrid', 'evolved', 'awakened',
    'cursed', 'blessed', 'spirit', 'magic', 'magical', 'monster', 'beast', 'folk',
    'born', 'kind', 'normal', 'standard', 'humanoid',
]);

function sanitizeCampaignPrefix(raw) {
    if (!raw) return '';
    return String(raw).replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function resolveCampaignPrefix(settings = {}, chatId = '', stCtx = null) {
    const ov = String(settings?.routerCampaignPrefixOverride || '').trim();
    const id = String(chatId || '').trim();
    const renamePin = sanitizeCampaignPrefix(settings?.chatStates?.[id]?.renamedCampaignPrefix || '');
    const fallback = renamePin || sanitizeCampaignPrefix(id);
    if (!ov) return fallback;

    const sanitizedOv = sanitizeCampaignPrefix(ov);
    const anchor = String(settings?.routerCampaignPrefixOverrideAnchorChatId || '').trim();
    if (anchor) {
        return id && id === anchor ? sanitizedOv : fallback;
    }
    if (renamePin) return renamePin;

    let activeId = '';
    try {
        activeId = String(
            (typeof globalThis !== 'undefined' && typeof globalThis._rpgCurrentChatId === 'function' ? globalThis._rpgCurrentChatId() : '')
            || stCtx?.getCurrentChatId?.()
            || stCtx?.chatId
            || '',
        ).trim();
    } catch (_) { /* non-fatal */ }

    if (id && activeId && id !== activeId) {
        return fallback;
    }
    return sanitizedOv;
}

function escapeRegex(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholeTerm(haystackLower, termLower) {
    if (!haystackLower || !termLower) return false;
    const rx = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(termLower)}(?=$|[^a-z0-9])`, 'i');
    return rx.test(haystackLower);
}

function getCampaignBookPriority(bookName) {
    const lower = String(bookName || '').toLowerCase();
    if (lower.endsWith('_npcs') || lower.endsWith('_characters') || lower === 'npcs' || lower === 'characters') {
        return 0;
    }
    if (lower.endsWith('_factions') || lower.endsWith('_world') || lower === 'factions' || lower === 'world') {
        return 1;
    }
    return 2;
}

/**
 * Load active-chat Campaign Records (Lorebook Player Character Card bio and
 * prefix-scoped `<prefix>_NPCs` / campaign lorebook entries) relevant to the
 * target race, form, or owners, strictly excluding unrelated NPCs/species and
 * `_Skills`/`_Skeleton` books to prevent cross-species trait contamination.
 *
 * @param {Record<string, any>} [settings]
 * @param {{
 *   chatId?: string,
 *   targetName?: string,
 *   ownerNames?: string[],
 *   includePlayerCard?: boolean,
 *   mode?: 'compile'|'discovery',
 *   maxChars?: number,
 *   stCtx?: object|null,
 *   loadWorldInfo?: (bookName: string) => Promise<any>,
 *   getWorldInfoNames?: () => Promise<string[]>|string[],
 * }} [options]
 * @returns {Promise<{ text: string, sourcesUsed: string[], entries: Array<{ bookName: string, title: string, keys: string[], content: string }>, includedPlayerCard: boolean, loadedBooks: string[] }>}
 */
export async function loadCampaignRecordsForRaceCompiler(settings = {}, options = {}) {
    const empty = {
        text: '',
        sourcesUsed: [],
        entries: [],
        includedPlayerCard: false,
        loadedBooks: [],
    };
    if (!settings || typeof settings !== 'object') return empty;

    const stCtx = resolveStContext(options.stCtx);
    let activeGlobalChatId = '';
    try {
        activeGlobalChatId = typeof globalThis !== 'undefined' && typeof globalThis._rpgCurrentChatId === 'function'
            ? String(globalThis._rpgCurrentChatId() || '')
            : '';
    } catch (_) { /* non-fatal */ }

    const chatId = String(
        options.chatId
        || stCtx?.getCurrentChatId?.()
        || stCtx?.chatId
        || activeGlobalChatId
        || '',
    ).trim();

    const targetName = String(options.targetName || '').replace(/\s+/g, ' ').trim();
    const targetLower = targetName.toLowerCase();
    const toSlug = (val) => String(val || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const targetSlug = toSlug(targetName);
    const targetTokens = targetLower
        ? targetLower.split(/[^a-z0-9]+/).filter(t => t.length >= 4 && !GENERIC_RACE_STOP_TOKENS.has(t))
        : [];

    const ownerNames = (Array.isArray(options.ownerNames) ? options.ownerNames : [])
        .map(n => String(n || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    const ownerNamesLower = new Set(ownerNames.map(n => n.toLowerCase()));
    const searchableOwners = [...ownerNamesLower]
        .filter(n => n.length >= 2 && n !== 'player' && n !== 'user' && n !== 'pc');

    const mode = options.mode === 'discovery' ? 'discovery' : 'compile';
    const maxChars = Math.max(400, Number(options.maxChars) || 3600);
    const header = '## CAMPAIGN RECORDS (Player Card & Campaign NPCs/Lore)\n';

    const sourcesUsed = [];
    const blocks = [];
    let usedChars = header.length;
    let includedPlayerCard = false;

    // 1. Player Character Card (stored per chat in settings.chatStates[chatId].playerCharacter)
    const pc = chatId ? settings?.chatStates?.[chatId]?.playerCharacter : null;
    const pcName = String(pc?.name || '').replace(/\s+/g, ' ').trim();
    const pcBio = String(pc?.bio || '').replace(/\r\n?/g, '\n').trim();
    if (pcBio) {
        const pcRaceName = String(settings?.classSystemByChat?.[chatId]?.raceName || '').trim();
        const matchesPcRace = Boolean(
            targetLower
            && pcRaceName
            && (pcRaceName.toLowerCase() === targetLower || (targetSlug && toSlug(pcRaceName) === targetSlug)),
        );
        const matchesOwner = ownerNamesLower.has('player') || Boolean(pcName && ownerNamesLower.has(pcName.toLowerCase()));
        const pcBioLower = pcBio.toLowerCase();
        const pcNameLower = pcName.toLowerCase();
        const matchesBioOrName = Boolean(
            targetLower && (
                containsWholeTerm(pcBioLower, targetLower)
                || containsWholeTerm(pcNameLower, targetLower)
                || targetTokens.some(tok => containsWholeTerm(pcBioLower, tok) || containsWholeTerm(pcNameLower, tok))
            ),
        );

        if (options.includePlayerCard === true || matchesOwner || matchesPcRace || matchesBioOrName) {
            const pcHeader = `### [Player Character Card] ${pcName || 'Player'}\n`;
            const pcBudget = Math.max(120, Math.min(1800, maxChars - usedChars - pcHeader.length));
            const pcSnippet = pcBio.length > pcBudget ? `${pcBio.slice(0, pcBudget - 1).trimEnd()}…` : pcBio;
            const pcBlock = `${pcHeader}${pcSnippet}`;
            if (usedChars + pcBlock.length <= maxChars) {
                blocks.push(pcBlock);
                usedChars += pcBlock.length;
                sourcesUsed.push('Player Card');
                includedPlayerCard = true;
            }
        }
    }

    // 2. Prefix-scoped campaign lorebooks (<prefix>_NPCs, <prefix>_World, <prefix>_Factions, etc.)
    const prefix = resolveCampaignPrefix(settings, chatId, stCtx);
    const knownBooks = chatId && Array.isArray(settings?.chatStates?.[chatId]?.campaignBooks)
        ? settings.chatStates[chatId].campaignBooks.map(cleanBookName).filter(Boolean)
        : [];
    const loader = typeof options.loadWorldInfo === 'function'
        ? options.loadWorldInfo
        : (typeof stCtx?.loadWorldInfo === 'function' ? (name) => stCtx.loadWorldInfo(name) : null);

    const matchedEntries = [];
    const loadedBooks = [];

    if (loader && (prefix || knownBooks.length)) {
        let registryNames = [];
        try {
            if (typeof options.getWorldInfoNames === 'function') {
                registryNames = normalizeLorebookFilterList(await options.getWorldInfoNames());
            } else {
                registryNames = await getAvailableLorebookNames(stCtx);
            }
        } catch (_) {
            registryNames = [];
        }

        const rawCandidates = prefix
            ? resolveBooksToScan(knownBooks, registryNames, prefix)
            : [...new Set(knownBooks)];

        const booksToScan = rawCandidates
            .filter(bookName => {
                const lower = String(bookName || '').toLowerCase();
                return Boolean(lower) && !lower.endsWith('_skills') && !lower.endsWith('_skeleton');
            })
            .sort((a, b) => (getCampaignBookPriority(a) - getCampaignBookPriority(b)) || a.localeCompare(b));

        const discoveryRx = /\b(?:evolution|evolve|bloodline|ascend|transform|shapeshift|true\s+form|awakened|species|race)\b/i;
        const scoredEntries = [];
        let entryIdx = 0;

        for (const bookName of booksToScan) {
            try {
                const bookData = await loader(bookName);
                if (!bookData?.entries || typeof bookData.entries !== 'object') continue;
                const bookPriority = getCampaignBookPriority(bookName);
                for (const rawEntry of Object.values(bookData.entries)) {
                    if (!rawEntry || rawEntry.disable) continue;
                    const content = String(rawEntry.content || '').trim();
                    if (!content) continue;
                    const keys = extractEntryKeys(rawEntry);
                    const title = String(rawEntry.comment || keys[0] || '').trim();
                    const titleLower = title.toLowerCase();
                    const keysLower = keys.join(' ').toLowerCase();
                    const contentLower = content.toLowerCase();

                    let score = 0;
                    if (targetLower) {
                        if (containsWholeTerm(titleLower, targetLower)) score += 24;
                        if (containsWholeTerm(keysLower, targetLower)) score += 20;
                        if (containsWholeTerm(contentLower, targetLower)) score += 14;
                        for (const tok of targetTokens) {
                            if (containsWholeTerm(titleLower, tok)) score += 8;
                            if (containsWholeTerm(keysLower, tok)) score += 6;
                            if (containsWholeTerm(contentLower, tok)) score += 3;
                        }
                    }
                    for (const owner of searchableOwners) {
                        if (containsWholeTerm(titleLower, owner)) score += 22;
                        if (containsWholeTerm(keysLower, owner)) score += 18;
                        if (containsWholeTerm(contentLower, owner)) score += 8;
                    }
                    if (mode === 'discovery' && (
                        discoveryRx.test(titleLower)
                        || discoveryRx.test(keysLower)
                        || discoveryRx.test(contentLower)
                    )) {
                        score += 3;
                    }

                    if (score <= 0) continue;
                    if (bookPriority === 0) score += 2;

                    const titlePart = title || 'Entry';
                    const keyPart = keys.length ? ` [keys: ${keys.slice(0, 6).join(', ')}]` : '';
                    scoredEntries.push({
                        bookName,
                        title: titlePart,
                        keys,
                        content,
                        block: `### [${bookName}] ${titlePart}${keyPart}\n${content}`,
                        score,
                        bookPriority,
                        idx: entryIdx,
                    });
                    entryIdx += 1;
                }
            } catch (err) {
                if (settings?.debugMode) {
                    console.warn(`[RPG Tracker] Race Compiler failed to load campaign book "${bookName}":`, err);
                }
            }
        }

        scoredEntries.sort((a, b) => (b.score - a.score) || (a.bookPriority - b.bookPriority) || (a.idx - b.idx));

        const seenBooks = new Set();
        for (const item of scoredEntries) {
            const sepLen = blocks.length > 0 ? 5 : 0; // "\n---\n"
            if (usedChars + sepLen + item.block.length <= maxChars) {
                blocks.push(item.block);
                usedChars += sepLen + item.block.length;
                matchedEntries.push({
                    bookName: item.bookName,
                    title: item.title,
                    keys: item.keys,
                    content: item.content,
                });
                if (!seenBooks.has(item.bookName)) {
                    seenBooks.add(item.bookName);
                    loadedBooks.push(item.bookName);
                    sourcesUsed.push(item.bookName);
                }
            } else {
                const remaining = maxChars - usedChars - sepLen;
                if (remaining >= 140) {
                    blocks.push(`${item.block.slice(0, remaining - 1).trimEnd()}…`);
                    usedChars = maxChars;
                    matchedEntries.push({
                        bookName: item.bookName,
                        title: item.title,
                        keys: item.keys,
                        content: item.content,
                    });
                    if (!seenBooks.has(item.bookName)) {
                        seenBooks.add(item.bookName);
                        loadedBooks.push(item.bookName);
                        sourcesUsed.push(item.bookName);
                    }
                }
                break;
            }
        }
    }

    return {
        text: blocks.length ? `${header}${blocks.join('\n---\n')}` : '',
        sourcesUsed,
        entries: matchedEntries,
        includedPlayerCard,
        loadedBooks,
    };
}

// ── Selectable SillyTavern Character Card Injection ──────────────────────────

function cleanCardKey(value) {
    return String(value ?? '').trim();
}

export function normalizeCharacterCardFilterList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
        const key = cleanCardKey(raw);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
    }
    return out;
}

/**
 * Stable selection identifier for a SillyTavern character card: prefers exact
 * `avatar` filename (when non-empty and not `'none'`), falling back to `name`.
 * @param {any} card
 * @returns {string}
 */
export function getCharacterCardSelectionKey(card) {
    if (!card || typeof card !== 'object') return '';
    if (typeof card.avatar === 'string' && card.avatar.trim().length > 0 && card.avatar !== 'none') {
        return card.avatar;
    }
    return String(getCharacterCardField(card, 'name') || card.name || '').trim();
}

function resolveRawCharacterCards(stCtx = null, explicitCharacters = null) {
    if (Array.isArray(explicitCharacters)) return explicitCharacters;
    if (Array.isArray(stCtx?.characters)) return stCtx.characters;
    return [];
}

function resolveActiveCharacterIndex(stCtx = null) {
    const raw = stCtx?.characterId ?? stCtx?.this_chid;
    if (raw === null || raw === undefined || raw === '') return -1;
    const num = Number(raw);
    return Number.isInteger(num) && num >= 0 ? num : -1;
}

/**
 * Discover available SillyTavern character cards for the Class Codex picker,
 * sorting the active chat's character card first and the rest alphabetically.
 *
 * @param {object|null} [stCtx]
 * @param {{ characters?: any[] }} [options]
 * @returns {Promise<Array<{ key: string, name: string, avatar: string, isActive: boolean }>>}
 */
export async function getAvailableCharacterCards(stCtx = null, options = {}) {
    const ctx = resolveStContext(stCtx);
    let rawCards = resolveRawCharacterCards(ctx, options.characters);

    if (!rawCards.length && typeof globalThis.fetch === 'function' && typeof ctx?.getRequestHeaders === 'function') {
        try {
            const resp = await globalThis.fetch('/api/characters/all', {
                method: 'POST',
                headers: ctx.getRequestHeaders(),
                body: JSON.stringify({}),
            });
            if (resp?.ok) {
                const data = await resp.json();
                if (Array.isArray(data)) rawCards = data;
            }
        } catch (_) { /* best-effort fallback */ }
    }

    const activeIdx = resolveActiveCharacterIndex(ctx);
    const seen = new Set();
    const out = [];
    for (let i = 0; i < rawCards.length; i += 1) {
        const card = rawCards[i];
        if (!card || typeof card !== 'object') continue;
        const name = String(getCharacterCardField(card, 'name') || card.name || '').trim();
        const key = getCharacterCardSelectionKey(card);
        if (!name || !key || seen.has(key)) continue;
        seen.add(key);
        out.push({
            key,
            name,
            avatar: typeof card.avatar === 'string' ? card.avatar : '',
            isActive: i === activeIdx,
        });
    }

    out.sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        return a.name.localeCompare(b.name) || a.key.localeCompare(b.key);
    });
    return out;
}

/**
 * Pure summary helper for rendering Class Codex character card status labels.
 * @param {Record<string, any>} [settings]
 * @param {Array<{ key?: string, name?: string }>} [availableCards]
 * @returns {{ enabled: boolean, count: number, keys: string[], labels: string[], label: string }}
 */
export function summarizeClassCharacterCardSelection(settings = {}, availableCards = []) {
    const enabled = settings?.classSystemInjectCharacterCards === true;
    const keys = normalizeCharacterCardFilterList(settings?.classSystemCharacterCardFilter);
    const nameByKey = new Map();
    for (const card of Array.isArray(availableCards) ? availableCards : []) {
        if (card?.key && card?.name) nameByKey.set(card.key, card.name);
    }
    const labels = keys.map(key => nameByKey.get(key) || key.replace(/\.png$/i, ''));
    if (!enabled) {
        return { enabled: false, count: keys.length, keys, labels, label: 'Off' };
    }
    if (!keys.length) {
        return { enabled: true, count: 0, keys: [], labels: [], label: 'Active card' };
    }
    return {
        enabled: true,
        count: keys.length,
        keys,
        labels,
        label: labels.length === 1 ? labels[0] : `${labels.length} selected`,
    };
}

function formatSingleCharacterCardBlock(card, perCardBudget = 2400) {
    const name = String(getCharacterCardField(card, 'name') || card?.name || '').trim();
    if (!name) return '';
    const sections = [];
    const pushField = (label, field) => {
        const val = String(getCharacterCardField(card, field) || '').replace(/\r\n?/g, '\n').trim();
        if (val) sections.push(`${label}: ${val}`);
    };
    pushField('Description', 'description');
    pushField('Personality', 'personality');
    pushField('Scenario', 'scenario');
    pushField('Creator Notes', 'creator_notes');
    if (!sections.length) {
        pushField('Opening', 'first_mes');
    }
    if (!sections.length) return '';

    const heading = `### [Character Card] ${name}\n`;
    const body = sections.join('\n');
    const maxBody = Math.max(120, perCardBudget - heading.length);
    const trimmedBody = body.length > maxBody ? `${body.slice(0, maxBody - 1).trimEnd()}…` : body;
    return `${heading}${trimmedBody}`;
}

/**
 * Load and format selected SillyTavern character cards (hydrating lazy-loaded
 * shallow cards automatically) for Class Card, Ambition, Race Card, Form, and
 * Discovery compilers.
 *
 * When `settings.classSystemInjectCharacterCards === true`:
 * - If `settings.classSystemCharacterCardFilter` has 1+ keys, loads only those
 *   matching cards.
 * - If the filter is empty, loads only the active chat's character card (never
 *   dumping the entire SillyTavern library).
 *
 * @param {Record<string, any>} [settings]
 * @param {{
 *   force?: boolean,
 *   maxChars?: number,
 *   stCtx?: object|null,
 *   characters?: any[],
 *   hydrateCharacterCards?: (cards: any[], opts?: object) => Promise<any[]>,
 * }} [options]
 * @returns {Promise<{ enabled: boolean, selectedKeys: string[], loadedCards: string[], cards: object[], text: string, truncated: boolean }>}
 */
export async function loadClassCodexCharacterCards(settings = {}, options = {}) {
    const empty = {
        enabled: false,
        selectedKeys: [],
        loadedCards: [],
        cards: [],
        text: '',
        truncated: false,
    };
    const isEnabled = options.force === true || settings?.classSystemInjectCharacterCards === true;
    if (!isEnabled) return empty;

    const stCtx = resolveStContext(options.stCtx);
    const selectedKeys = normalizeCharacterCardFilterList(settings?.classSystemCharacterCardFilter);
    const rawCards = resolveRawCharacterCards(stCtx, options.characters);
    if (!rawCards.length) {
        return { ...empty, enabled: true, selectedKeys };
    }

    let matched = [];
    if (selectedKeys.length > 0) {
        const keySet = new Set(selectedKeys);
        const lowerSet = new Set(selectedKeys.map(k => k.toLowerCase()));
        const seenMatched = new Set();
        for (const card of rawCards) {
            if (!card || typeof card !== 'object') continue;
            const key = getCharacterCardSelectionKey(card);
            const name = String(getCharacterCardField(card, 'name') || card.name || '').trim();
            const avatar = typeof card.avatar === 'string' ? card.avatar : '';
            const isMatch = keySet.has(key)
                || (avatar && keySet.has(avatar))
                || (name && (keySet.has(name) || lowerSet.has(name.toLowerCase())));
            if (!isMatch) continue;
            const dedupeKey = key || name.toLowerCase();
            if (seenMatched.has(dedupeKey)) continue;
            seenMatched.add(dedupeKey);
            matched.push(card);
        }
    } else {
        const activeIdx = resolveActiveCharacterIndex(stCtx);
        if (activeIdx >= 0 && rawCards[activeIdx]) {
            matched = [rawCards[activeIdx]];
        }
    }

    if (!matched.length) {
        return { ...empty, enabled: true, selectedKeys };
    }

    const hydrator = typeof options.hydrateCharacterCards === 'function'
        ? options.hydrateCharacterCards
        : hydrateCharacterCards;
    let hydrated = matched;
    try {
        hydrated = await hydrator(matched, {
            getHeaders: () => stCtx?.getRequestHeaders?.() || {},
        });
        if (!Array.isArray(hydrated) || !hydrated.length) hydrated = matched;
    } catch (_) {
        hydrated = matched;
    }

    const maxChars = Math.max(400, Number(options.maxChars) || 5500);
    const loadedCards = [];
    const blocks = [];
    let truncated = false;

    const perCardBudget = Math.max(600, Math.floor((maxChars - 120) / Math.max(1, hydrated.length)));
    let usedChars = 60;

    for (const card of hydrated) {
        const block = formatSingleCharacterCardBlock(card, perCardBudget);
        if (!block) continue;
        const name = String(getCharacterCardField(card, 'name') || card?.name || '').trim();
        const sepLen = blocks.length > 0 ? 5 : 0; // "\n---\n"
        if (usedChars + sepLen + block.length <= maxChars) {
            blocks.push(block);
            usedChars += sepLen + block.length;
            if (name) loadedCards.push(name);
        } else {
            const remaining = maxChars - usedChars - sepLen;
            if (remaining >= 140) {
                blocks.push(`${block.slice(0, remaining - 1).trimEnd()}…`);
                usedChars = maxChars;
                if (name) loadedCards.push(name);
            }
            truncated = true;
            break;
        }
    }

    const header = loadedCards.length
        ? `## SELECTED CHARACTER CARDS (${loadedCards.join(', ')})\n`
        : '';

    return {
        enabled: true,
        selectedKeys,
        loadedCards,
        cards: hydrated,
        text: blocks.length ? `${header}${blocks.join('\n---\n')}` : '',
        truncated,
    };
}
