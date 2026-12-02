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
