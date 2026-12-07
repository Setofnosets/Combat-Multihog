export const COMBATANT_HP_RX = /^(.+?):\s*([+-]?[\d,]+|\?+)(?:\/([\d,]+|\?+))?\s*HP\b(.*)$/i;
const RESOLVED_STATUS_RX = /(?:^|\|)\s*Status\s*:\s*(?:(?:\(\([^)]*\)\)|\([^)]*\))\s*)*(?:defeated|dead|fled|retreated|routed|surrendered|incapacitated|subdued|at\s+mercy|captured|restrained|bound)\b/i;
const FLED_STATUS_RX = /(?:^|\|)\s*Status\s*:\s*(?:(?:\(\([^)]*\)\)|\([^)]*\))\s*)*(?:fled|retreated|routed)\b/i;
const COMBAT_SIDE_HEADER_RX = /^(ENEMIES|(?:NON[-\s]+PARTY\s+)?ALLIES)\s*:?\s*$/i;
const COMBAT_STATE_RX = /^\s*COMBAT[ _-]?STATE\s*:\s*([A-Za-z_-]+)\s*$/im;
const COMBAT_ROUND_RX = /^\s*COMBAT ROUND\s+(\d+)\s*$/im;

const DORMANT_COMBAT_STATES = new Set([
    'dormant', 'parley', 'parle', 'negotiation', 'negotiating', 'standoff',
    'social', 'noncombat', 'non-combat', 'precombat', 'pre-combat', 'peaceful',
    'inactive', 'idle', 'staged',
]);

const ENGAGED_COMBAT_STATES = new Set([
    'hostile', 'active', 'engaged', 'combat', 'fighting', 'battle',
]);

const ENDED_COMBAT_STATES = new Set([
    'ended', 'resolved', 'over', 'complete', 'completed', 'closed', 'cleared',
    'none', 'no-combat', 'no_combat', 'victory', 'defeat', 'retreat', 'routed',
]);

/**
 * @param {string} body
 * @returns {boolean}
 */
export function hasActiveEnemyCombatant(body) {
    return parseCombatants(body).some(entity =>
        entity.side === 'enemies' && !entity.lines.some(line => isResolvedCombatantStatusLine(line)));
}

/**
 * Read the explicit engagement state of the memo's [COMBAT] block.
 * @param {string} memo
 * @returns {'absent'|'ended'|'dormant'|'engaged'}
 */
export function getCombatMemoState(memo) {
    const match = String(memo || '').match(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/i);
    if (!match) return 'absent';
    const body = String(match[1] || '').trim();
    if (!body || /^END_COMBAT$/i.test(body)) return 'ended';

    const explicit = body.match(COMBAT_STATE_RX)?.[1]?.toLowerCase();
    if (explicit) {
        if (DORMANT_COMBAT_STATES.has(explicit)) {
            return hasActiveEnemyCombatant(body) ? 'dormant' : 'ended';
        }
        if (ENDED_COMBAT_STATES.has(explicit)) return 'ended';
        if (ENGAGED_COMBAT_STATES.has(explicit)) {
            return hasActiveEnemyCombatant(body) ? 'engaged' : 'ended';
        }
    }

    // Hand-edited / backward-compatible shorthand: round 0 means a staged
    // roster, not a fight. Legacy blocks without any state header remain
    // engaged while they still contain an active enemy, so existing chats keep
    // their current behavior without letting stale rosters keep combat mode on.
    const round = Number(body.match(COMBAT_ROUND_RX)?.[1]);
    if (Number.isFinite(round) && round <= 0) return 'dormant';
    return hasActiveEnemyCombatant(body) ? 'engaged' : 'ended';
}

/**
 * Remove every [COMBAT] block whose effective state is `ended`. This is the
 * deterministic aftermath cleanup: END_COMBAT, ENDED/VICTORY/NONE headers, and
 * header-only blocks with no living enemy all disappear from context and UI.
 *
 * @param {string} memo
 * @returns {string}
 */
export function stripEndedCombatFromMemo(memo) {
    return String(memo || '')
        .replace(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/gi, block => (
            getCombatMemoState(block) === 'ended' ? '' : block
        ))
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

const STANDALONE_HP_RX = /^(?:HP|Hit\s+Points)\s*:\s*([+-]?[\d,]+|\?+)(?:\s*\/\s*([\d,]+|\?+))?/i;
const PLAYER_UNABLE_TO_FIGHT_STATUS_RX = /(?:^|\|)\s*Status\s*:\s*(?:[^|\n]*\b)?(?:defeated|dead|fled|retreated|routed|surrendered|incapacitated|unconscious|dying|willpower\s+broken|subdued|at\s+mercy|captured|restrained|bound)\b/i;

export function isUnableToFightStatusLine(line) {
    return PLAYER_UNABLE_TO_FIGHT_STATUS_RX.test(String(line || ''));
}

function stripRenderMarkers(line) {
    return String(line || '')
        .replace(/\(\([^)]*\)\)/g, ' ')
        .replace(/^[-*+•]\s*/, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeUnitKey(name) {
    return String(name || '')
        .replace(/\{\{user\}\}/gi, '')
        .replace(/\([^)]*\)/g, '')
        .replace(/^[-*+•]\s*/, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function splitMemoEntries(blockBody, singleFallback = false) {
    const lines = String(blockBody || '')
        .split(/\r?\n/)
        .map(stripRenderMarkers)
        .filter(Boolean);
    if (!lines.length) return [];
    const entries = [];
    let current = [];
    for (const line of lines) {
        if (COMBATANT_HP_RX.test(line)) {
            if (current.length) entries.push(current);
            current = [line];
        } else if (current.length) {
            current.push(line);
        } else if (singleFallback) {
            current.push(line);
        }
    }
    if (current.length) entries.push(current);
    return entries;
}

function parseEntryHp(lines) {
    for (const line of lines) {
        const header = line.match(COMBATANT_HP_RX);
        if (header) {
            if (/^\?+$/.test(header[2])) return null;
            const value = Number(String(header[2]).replace(/,/g, ''));
            if (Number.isFinite(value)) return value;
        }
        const standalone = line.match(STANDALONE_HP_RX);
        if (standalone) {
            if (/^\?+$/.test(standalone[1])) return null;
            const value = Number(String(standalone[1]).replace(/,/g, ''));
            if (Number.isFinite(value)) return value;
        }
    }
    return null;
}

function parsePartyUnitEntry(entryLines, isCharacter) {
    const hpHeader = entryLines.find(line => COMBATANT_HP_RX.test(line))?.match(COMBATANT_HP_RX);
    let name = '';
    if (hpHeader) {
        name = hpHeader[1].trim();
    } else if (isCharacter) {
        const firstLine = String(entryLines[0] || '').trim();
        const looksLikeKeyValue = STANDALONE_HP_RX.test(firstLine)
            || /^Status\s*:/i.test(firstLine)
            || /^[A-Za-z][A-Za-z0-9 _-]*\s*:/.test(firstLine);
        name = firstLine && !looksLikeKeyValue ? firstLine : 'Player Character';
    } else {
        name = 'Companion';
    }

    const hp = parseEntryHp(entryLines);
    let status = '';
    for (const line of entryLines) {
        const match = line.match(/(?:^|\|)\s*Status\s*:\s*([^|\n]*)/i);
        if (match) {
            status = match[1].trim();
            break;
        }
    }

    let tier = null;
    if (/\bdead\b/i.test(status)) {
        tier = 'dead';
    } else if (/\b(?:unconscious|dying)\b/i.test(status)) {
        tier = 'unconscious';
    } else if (/\b(?:fled|retreated|routed)\b/i.test(status)) {
        tier = 'fled';
    } else if (
        /\b(?:subdued|at\s+mercy|captured|restrained|bound|defeated|surrendered|incapacitated|willpower\s+broken)\b/i.test(status)
        || (hp !== null && hp <= 0)
    ) {
        tier = 'at_mercy';
    }

    return { name, hp, status, tier };
}

/**
 * Inspect per-unit incapacitation state across [CHARACTER] and [PARTY].
 *
 * @param {string} memo
 * @returns {{
 *   pc: { name: string, hp: number|null, status: string, tier: 'dead'|'unconscious'|'fled'|'at_mercy'|null }|null,
 *   companions: { name: string, hp: number|null, status: string, tier: 'dead'|'unconscious'|'fled'|'at_mercy'|null }[],
 *   hasHealthyCompanion: boolean,
 *   allUnableToFight: boolean,
 * }}
 */
export function inspectPartyIncapacitation(memo) {
    const source = String(memo || '');
    const charMatch = source.match(/\[CHARACTER\]([\s\S]*?)\[\/CHARACTER\]/i);
    const partyMatch = source.match(/\[PARTY\]([\s\S]*?)\[\/PARTY\]/i);

    const charEntries = charMatch
        ? splitMemoEntries(charMatch[1], true).map(lines => parsePartyUnitEntry(lines, true))
        : [];
    const pcEntry = charEntries[0] || null;
    const companionEntries = partyMatch
        ? splitMemoEntries(partyMatch[1], false).map(lines => parsePartyUnitEntry(lines, false))
        : [];

    return {
        pc: pcEntry && pcEntry.tier && pcEntry.tier !== 'fled' ? pcEntry : null,
        companions: companionEntries.filter(entry => entry.tier && entry.tier !== 'fled'),
        hasHealthyCompanion: companionEntries.some(entry => !entry.tier),
        allUnableToFight: !hasFightingPlayerInMemo(memo),
    };
}

/**
 * Returns false only when [CHARACTER]/[PARTY] exist with parseable player
 * entries and EVERY parsed player unit is at <= 0 HP or has an incapacitating
 * status (Defeated, Dead, Unconscious, Dying, Incapacitated, Willpower broken,
 * Subdued, At Mercy, Captured, Restrained, Bound, Fled, Surrendered). Returns
 * true when no roster exists or no HP/status can be determined so new/custom
 * chats are never locked out.
 *
 * @param {string} memo
 * @returns {boolean}
 */
export function hasFightingPlayerInMemo(memo) {
    const source = String(memo || '');
    const charMatch = source.match(/\[CHARACTER\]([\s\S]*?)\[\/CHARACTER\]/i);
    const partyMatch = source.match(/\[PARTY\]([\s\S]*?)\[\/PARTY\]/i);
    if (!charMatch && !partyMatch) return true;

    const entries = [
        ...(charMatch ? splitMemoEntries(charMatch[1], true) : []),
        ...(partyMatch ? splitMemoEntries(partyMatch[1], false) : []),
    ];
    if (!entries.length) return true;

    let parsedCount = 0;
    for (const entryLines of entries) {
        const hp = parseEntryHp(entryLines);
        const unableByStatus = entryLines.some(line => PLAYER_UNABLE_TO_FIGHT_STATUS_RX.test(line));
        if (hp === null && !unableByStatus) continue;
        parsedCount += 1;
        if ((hp === null || hp > 0) && !unableByStatus) return true;
    }
    return parsedCount === 0;
}

/**
 * Normalize an incoming State Tracker [COMBAT] block body:
 * - When `allowActiveState` is false (no tactical/traditional board is active),
 *   downgrades LLM-authored `COMBAT STATE: ACTIVE` to `COMBAT STATE: DORMANT`
 *   and removes stale `COMBAT ROUND N` lines.
 * - When `clampToDormant` is true (immediate post-aftermath State Tracker pass),
 *   clamps any engaged state (ACTIVE/HOSTILE/etc. or headerless) to
 *   `COMBAT STATE: DORMANT` and strips `COMBAT ROUND N`.
 * - When `excludedEnemyNames` is provided, removes those already-resolved enemy
 *   entries so defeated/fled foes from a concluded board cannot be resurrected.
 *
 * @param {string} content
 * @param {{ allowActiveState?: boolean, clampToDormant?: boolean, excludedEnemyNames?: string[] }} [options]
 * @returns {string}
 */
export function clampCombatBlockState(content, options = {}) {
    const raw = String(content || '').trim();
    if (!raw) return '';
    if (getCombatMemoState(`[COMBAT]\n${raw}\n[/COMBAT]`) === 'ended') return raw;

    const allowActiveState = options.allowActiveState === true;
    const clampToDormant = options.clampToDormant === true;
    const excludedSet = new Set(
        (Array.isArray(options.excludedEnemyNames) ? options.excludedEnemyNames : [])
            .map(normalizeUnitKey)
            .filter(Boolean),
    );

    let working = raw;
    if (excludedSet.size > 0) {
        const { tokens } = parseCombatLayout(working);
        working = tokens.flatMap(token => {
            if (token.type === 'line' || token.type === 'header') return [token.line];
            if (token.entity.side === 'enemies' && excludedSet.has(normalizeUnitKey(token.entity.name))) {
                return [];
            }
            return token.entity.lines;
        }).join('\n').trim();
    }

    const explicitMatch = working.match(COMBAT_STATE_RX);
    const explicit = explicitMatch?.[1]?.toLowerCase() || '';
    const shouldDowngradeActive = !allowActiveState && explicit === 'active';
    const shouldClampEngaged = clampToDormant && (!explicit || ENGAGED_COMBAT_STATES.has(explicit));

    if (!shouldDowngradeActive && !shouldClampEngaged) {
        if (clampToDormant) {
            return working
                .split(/\r?\n/)
                .filter(line => !COMBAT_ROUND_RX.test(line))
                .join('\n')
                .trim();
        }
        return working;
    }

    const lines = working.split(/\r?\n/);
    let replacedHeader = false;
    const nextLines = [];
    for (const line of lines) {
        if (COMBAT_STATE_RX.test(line)) {
            if (!replacedHeader) {
                nextLines.push('COMBAT STATE: DORMANT');
                replacedHeader = true;
            }
            continue;
        }
        if (COMBAT_ROUND_RX.test(line)) continue;
        nextLines.push(line);
    }
    if (!replacedHeader) {
        nextLines.unshift('COMBAT STATE: DORMANT');
    }
    return nextLines.join('\n').trim();
}

/**
 * @param {string} line
 * @returns {'enemies'|'allies'|null}
 */
export function parseCombatSideHeader(line) {
    const match = String(line || '').trim().match(COMBAT_SIDE_HEADER_RX);
    if (!match) return null;
    return /\bALLIES\b/i.test(match[1]) ? 'allies' : 'enemies';
}

/**
 * @param {string} line
 * @returns {boolean}
 */
export function isResolvedCombatantStatusLine(line) {
    return RESOLVED_STATUS_RX.test(String(line || '').trim());
}

/**
 * @param {string} line
 * @returns {boolean}
 */
export function isFledCombatantStatusLine(line) {
    return FLED_STATUS_RX.test(String(line || '').trim());
}

/**
 * @param {string} content
 * @returns {{
 *   tokens: ({ type: 'line', line: string }|{ type: 'header', line: string, side: 'enemies'|'allies' }|{ type: 'entity', entity: { name: string, side: 'enemies'|'allies', lines: string[] } })[],
 *   entities: { name: string, side: 'enemies'|'allies', lines: string[] }[]
 * }}
 */
function parseCombatLayout(content) {
    const tokens = [];
    const entities = [];
    let current = null;
    /** Headerless combat remains backward-compatible and defaults to enemies. */
    let currentSide = /** @type {'enemies'|'allies'} */ ('enemies');

    for (const rawLine of String(content || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const side = parseCombatSideHeader(line);
        if (side) {
            current = null;
            currentSide = side;
            tokens.push({
                type: 'header',
                line: side === 'allies' ? 'NON-PARTY ALLIES:' : 'ENEMIES:',
                side,
            });
            continue;
        }
        const hpMatch = line.match(COMBATANT_HP_RX);
        if (hpMatch) {
            current = { name: hpMatch[1].trim(), side: currentSide, lines: [line] };
            entities.push(current);
            tokens.push({ type: 'entity', entity: current });
        } else if (current) {
            current.lines.push(line);
        } else {
            tokens.push({ type: 'line', line });
        }
    }

    return { tokens, entities };
}

/**
 * @param {string} content
 * @returns {{ name: string, side: 'enemies'|'allies', lines: string[] }[]}
 */
export function parseCombatants(content) {
    return parseCombatLayout(content).entities;
}

/**
 * Move explicitly resolved combatants out of memo content and into a UI-only
 * archive. Zero HP alone is intentionally insufficient: dying combatants and
 * creatures with death saves remain active until their Status says Defeated or Dead.
 *
 * @param {string} content
 * @param {{ name: string, content: string }[]} [previousArchive=[]]
 * @returns {{ activeContent: string, defeatedCombatants: { name: string, content: string }[] }}
 */
export function partitionResolvedCombatants(content, previousArchive = []) {
    const { tokens, entities } = parseCombatLayout(content);
    const active = [];
    const resolved = [];

    for (const entity of entities) {
        const entityContent = entity.lines.join('\n');
        // The UI-only archive is specifically for defeated enemies. Temporary
        // allies remain in the active memo even if their status says defeated.
        if (entity.side === 'enemies' && entity.lines.some(isResolvedCombatantStatusLine)) {
            resolved.push({ name: entity.name, content: entityContent });
        } else {
            active.push(entity);
        }
    }

    const activeNames = new Set(active.map(entity => entity.name.toLocaleLowerCase()));
    const archiveByName = new Map();
    for (const entry of Array.isArray(previousArchive) ? previousArchive : []) {
        const name = String(entry?.name || '').trim();
        const archivedContent = String(entry?.content || '').trim();
        if (!name || !archivedContent || activeNames.has(name.toLocaleLowerCase())) continue;
        archiveByName.set(name.toLocaleLowerCase(), { name, content: archivedContent });
    }
    for (const entry of resolved) {
        archiveByName.set(entry.name.toLocaleLowerCase(), entry);
    }

    return {
        activeContent: tokens.flatMap(token => {
            if (token.type === 'line' || token.type === 'header') return [token.line];
            return active.includes(token.entity) ? token.entity.lines : [];
        }).join('\n').trim(),
        defeatedCombatants: [...archiveByName.values()],
    };
}

/**
 * Remove explicitly resolved combatants from every COMBAT block in a memo.
 * This is a fail-closed context filter for legacy saves and manual raw edits;
 * normal tracker merges already move these entries into the UI-only archive.
 *
 * @param {string} memo
 * @returns {string}
 */
export function stripResolvedCombatantsFromMemo(memo) {
    return String(memo || '').replace(
        /\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/gi,
        (fullBlock, content) => {
            if (getCombatMemoState(fullBlock) === 'ended') return '';
            const { activeContent } = partitionResolvedCombatants(content);
            if (!hasActiveEnemyCombatant(activeContent)) return '';
            return `[COMBAT]\n${activeContent}\n[/COMBAT]`;
        },
    ).replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Append the UI-only defeated archive to an active COMBAT block for rendering.
 * The returned string is display-only; the supplied memo remains unchanged.
 *
 * @param {string} memo
 * @param {{ name: string, content: string }[]} archive
 * @returns {string}
 */
export function buildCombatDisplayMemo(memo, archive) {
    const entries = Array.isArray(archive)
        ? archive.filter(entry => String(entry?.name || '').trim() && String(entry?.content || '').trim())
        : [];
    if (!entries.length) return String(memo || '');

    return String(memo || '').replace(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/i, (fullBlock, content) => {
        if (/^\s*END_COMBAT\s*$/i.test(content)) return fullBlock;
        const activeNames = new Set(parseCombatants(content).map(entity => entity.name.toLocaleLowerCase()));
        const uiEntries = entries
            .filter(entry => !activeNames.has(String(entry.name).trim().toLocaleLowerCase()))
            .map(entry => String(entry.content).trim());
        if (!uiEntries.length) return fullBlock;

        const lines = String(content).trim().split(/\r?\n/);
        const firstAlliesHeader = lines.findIndex(line => parseCombatSideHeader(line) === 'allies');
        const insertionIndex = firstAlliesHeader >= 0 ? firstAlliesHeader : lines.length;
        lines.splice(insertionIndex, 0, ...uiEntries.flatMap(entry => entry.split(/\r?\n/)));
        return `[COMBAT]\n${lines.filter(Boolean).join('\n')}\n[/COMBAT]`;
    });
}
