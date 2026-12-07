/**
 * class-system-annotations.js — deterministic parser for inline GM narrative
 * annotations used by the Dynamic Class System and Race / Lineage System.
 *
 * Extracts all annotation event types in exact order of appearance while
 * tolerating italic wrappers, arrow variants (`→`, `->`, `=>`), dash variants
 * (`—`, `–`, `-`), optional `[CharName]` target tags, `[step-id]` tokens,
 * hidden HTML comment ambition/lineage hooks (`<!-- Ambition hook: ... -->`,
 * `<!-- Lineage hook: ... -->`), and minor punctuation differences.
 */

import {
    CLASS_MASTERY_TICK_AMOUNTS,
    extractCategoryAndCleanName,
    sanitizeClassDisplayName,
} from './class-system-constants.js';

function clean(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function stripTrailingPunctuation(value) {
    return clean(value).replace(/[.,;:]+$/, '').trim();
}

function stripOuterFormatting(value) {
    let text = clean(value);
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

function cleanTargetCharacter(raw) {
    return stripOuterFormatting(raw).slice(0, 80).trim();
}

function cleanStepId(raw) {
    return String(raw ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
}

function extractStepIdFromTarget(rawClassPart) {
    const source = stripOuterFormatting(rawClassPart);
    if (!source) return { className: '', stepId: '' };
    const match = source.match(/^(.*?)\s*\[\s*([^\]]+?)\s*\]\s*$/);
    if (!match) {
        return { className: sanitizeClassDisplayName(source), stepId: '' };
    }
    const beforeBracket = clean(match[1]);
    const stepId = cleanStepId(match[2]);
    return {
        className: beforeBracket ? sanitizeClassDisplayName(beforeBracket) : '',
        stepId,
    };
}

/**
 * Scan balanced parenthesized segments line-by-line so nested parentheses inside
 * a reason or condition stay intact while unmatched prose parens never swallow
 * subsequent lines.
 * @param {string} text
 * @returns {Array<{ inner: string, raw: string, index: number }>}
 */
function extractParenthesizedSpans(text) {
    const source = String(text || '');
    const spans = [];
    let offset = 0;
    const lines = source.split('\n');

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const line = lines[lineIdx];
        let i = 0;
        while (i < line.length) {
            if (line[i] !== '(') {
                i += 1;
                continue;
            }
            let depth = 0;
            let end = -1;
            for (let j = i; j < line.length; j += 1) {
                if (line[j] === '(') depth += 1;
                else if (line[j] === ')') {
                    depth -= 1;
                    if (depth === 0) {
                        end = j;
                        break;
                    }
                }
            }
            if (end > i + 1) {
                let rawStart = i;
                let rawEnd = end + 1;
                // Include optional surrounding markdown italics/bold markers (* or _)
                while (rawStart > 0 && (line[rawStart - 1] === '*' || line[rawStart - 1] === '_')) {
                    rawStart -= 1;
                }
                while (rawEnd < line.length && (line[rawEnd] === '*' || line[rawEnd] === '_')) {
                    rawEnd += 1;
                }
                const inner = line.slice(i + 1, end).trim();
                if (inner) {
                    spans.push({
                        inner,
                        raw: line.slice(rawStart, rawEnd),
                        index: offset + rawStart,
                    });
                }
                i = end + 1;
            } else {
                i += 1;
            }
        }
        offset += line.length + 1;
    }

    return spans;
}

/**
 * Scan HTML comment segments (`<!-- ... -->`) across lines.
 * @param {string} text
 * @returns {Array<{ inner: string, raw: string, index: number, source: 'comment' }>}
 */
function extractHtmlCommentSpans(text) {
    const source = String(text || '');
    const spans = [];
    const rx = /<!--([\s\S]*?)-->/g;
    let match;
    while ((match = rx.exec(source)) !== null) {
        const inner = match[1].trim();
        if (inner) {
            spans.push({
                inner,
                raw: match[0],
                index: match.index,
                source: 'comment',
            });
        }
    }
    return spans;
}

/**
 * Split `<Name><delimiter><Detail>` while preserving hyphenated names like
 * `Battle-Maid` (only splits on spaces around dashes or explicit sentence/label boundaries).
 * @param {string} text
 * @param {string[]} labels
 * @returns {{ name: string, detail: string }}
 */
function splitNameAndDetail(text, labels = []) {
    const source = clean(text);
    if (!source) return { name: '', detail: '' };

    if (labels.length) {
        const labelAlt = labels
            .map(label => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
            .join('|');
        const labeledRx = new RegExp(`^(.+?)(?:\\.|\\s+[—–-]\\s+|;|,)\\s*(?:${labelAlt})\\s*:\\s*(.+)$`, 'i');
        const labeledMatch = source.match(labeledRx);
        if (labeledMatch) {
            return {
                name: stripTrailingPunctuation(labeledMatch[1]),
                detail: clean(labeledMatch[2]),
            };
        }
        const bareLabelRx = new RegExp(`^(.+?)\\s+(?:${labelAlt})\\s*:\\s*(.+)$`, 'i');
        const bareMatch = source.match(bareLabelRx);
        if (bareMatch) {
            return {
                name: stripTrailingPunctuation(bareMatch[1]),
                detail: clean(bareMatch[2]),
            };
        }
    }

    const dashMatch = source.match(/^(.+?)\s+[—–-]\s+(.+)$/);
    if (dashMatch) {
        return {
            name: stripTrailingPunctuation(dashMatch[1]),
            detail: clean(dashMatch[2]),
        };
    }

    const periodMatch = source.match(/^(.+?)\.\s+(.+)$/);
    if (periodMatch) {
        return {
            name: stripTrailingPunctuation(periodMatch[1]),
            detail: clean(periodMatch[2]),
        };
    }

    return {
        name: stripTrailingPunctuation(source),
        detail: '',
    };
}

function parseParentsClause(clause) {
    const cleaned = stripTrailingPunctuation(clause);
    if (!cleaned) return [];
    const parts = cleaned
        .split(/\s+(?:and|&|\+)\s+|\s*[&+]\s*/i)
        .map(part => stripTrailingPunctuation(part))
        .filter(Boolean);
    return parts.slice(0, 4);
}

function resolveMasteryAmount(token) {
    const lower = String(token || '').trim().toLowerCase();
    if (lower === 'minor') return { amount: CLASS_MASTERY_TICK_AMOUNTS.minor, amountLabel: 'minor' };
    if (lower === 'moderate') return { amount: CLASS_MASTERY_TICK_AMOUNTS.moderate, amountLabel: 'moderate' };
    if (lower === 'major') return { amount: CLASS_MASTERY_TICK_AMOUNTS.major, amountLabel: 'major' };
    const numeric = parseInt(lower, 10);
    if (Number.isFinite(numeric) && numeric > 0) {
        const clamped = Math.max(1, Math.min(100, numeric));
        return { amount: clamped, amountLabel: `+${clamped}` };
    }
    return null;
}

function normalizeRevealCategory(raw) {
    const lower = String(raw || '').trim().toLowerCase();
    if (/promotion/.test(lower)) return 'promotion';
    if (/hybrid/.test(lower)) return 'hybrid';
    if (/discover/.test(lower)) return 'discoverable';
    return 'discoverable';
}

function parseAmbitionHookAnnotations(body, span) {
    // 13b. Ambition hook closed:
    // <!-- Ambition hook closed [Char]: <ClassName> [<step-id>] — <summary> -->
    let match = body.match(/^ambition\s+hook\s+(?:closed|resolved|retired|expired|dismissed|dropped)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawHead, detail } = splitNameAndDetail(match[2], ['reason', 'lead', 'hook', 'summary']);
        const { className, stepId } = extractStepIdFromTarget(rawHead);
        if (detail || stepId) {
            return {
                type: 'ambition_hook_closed',
                targetCharacter,
                className,
                stepId,
                summary: detail,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 13a. Ambition hook planted:
    // <!-- Ambition hook [Char]: <ClassName> [<step-id>] — <summary> -->
    match = body.match(/^ambition\s+hook(?:\s+planted)?(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawHead, detail } = splitNameAndDetail(match[2], ['lead', 'hook', 'note', 'summary', 'detail']);
        const { className, stepId } = extractStepIdFromTarget(rawHead);
        if (detail) {
            return {
                type: 'ambition_hook',
                targetCharacter,
                className,
                stepId,
                summary: detail,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    return null;
}

function parseLineageHookAnnotations(body, span) {
    // Lineage hook closed:
    // <!-- Lineage hook closed [Char]: <Target> [<step-id>] — <reason> -->
    let match = body.match(/^(?:lineage|race\s+ambition|evolution)\s+hook\s+(?:closed|resolved|retired|expired|dismissed|dropped)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawHead, detail } = splitNameAndDetail(match[2], ['reason', 'lead', 'hook', 'summary']);
        const { className: targetName, stepId } = extractStepIdFromTarget(rawHead);
        if (detail || stepId) {
            return {
                type: 'lineage_hook_closed',
                targetCharacter,
                targetName,
                stepId,
                summary: detail,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // Lineage hook planted:
    // <!-- Lineage hook [Char]: <Target> [<step-id>] — <summary> -->
    match = body.match(/^(?:lineage|race\s+ambition|evolution)\s+hook(?:\s+planted)?(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawHead, detail } = splitNameAndDetail(match[2], ['lead', 'hook', 'note', 'summary', 'detail']);
        const { className: targetName, stepId } = extractStepIdFromTarget(rawHead);
        if (detail) {
            return {
                type: 'lineage_hook',
                targetCharacter,
                targetName,
                stepId,
                summary: detail,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    return null;
}

function parseSingleAnnotation(span) {
    const body = clean(span.inner);
    if (!body) return null;

    // HTML comments only parse ambition/lineage hook and hook-closed tags.
    if (span.source === 'comment') {
        return parseAmbitionHookAnnotations(body, span) || parseLineageHookAnnotations(body, span);
    }

    // 1. Mastery progress:
    // *(Class mastery progress: <ClassName> +<minor|moderate|major|N> — <reason>)*
    let match = body.match(/^class\s+mastery\s+progress(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+?)\s+\+?(minor|moderate|major|\d+)\b(?:\s*(?:[—–:]|\s-\s|\.)\s*(.+))?$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const resolved = resolveMasteryAmount(match[3]);
        const className = sanitizeClassDisplayName(stripTrailingPunctuation(match[2]));
        if (className && resolved) {
            return {
                type: 'mastery_progress',
                targetCharacter,
                className,
                amount: resolved.amount,
                amountLabel: resolved.amountLabel,
                reason: clean(match[4] || ''),
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 2. Mastery achieved:
    // *(Class mastery: <ClassName>. Mastery achieved)*
    // *(Class mastery achieved: <ClassName>)*
    match = body.match(/^class\s+mastery(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+?)\s*(?:[.—–]|\s-\s)\s*mastery\s+achieved\b(?:\s*[—–\-:.]\s*(.+))?$/i)
        || body.match(/^class\s+mastery\s+achieved(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+?)(?:\s*(?:[—–:]|\s-\s|\.)\s*(.+))?$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const className = sanitizeClassDisplayName(stripTrailingPunctuation(match[2]));
        if (className) {
            return {
                type: 'mastery_achieved',
                targetCharacter,
                className,
                reason: clean(match[3] || ''),
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 3. Forced class change:
    // *(Forced class change: <OldClass> → <NewClass>. Cause: <...>)*
    match = body.match(/^forced\s+class\s+change(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+?)\s*(?:→|->|=>)\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const oldClass = sanitizeClassDisplayName(stripTrailingPunctuation(match[2]));
        const { name: rawNewClass, detail: cause } = splitNameAndDetail(match[3], ['cause', 'reason']);
        const newClass = sanitizeClassDisplayName(rawNewClass);
        if (oldClass && newClass) {
            return {
                type: 'forced_class_change',
                targetCharacter,
                oldClass,
                newClass,
                cause,
                reason: cause,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 3b. Class reclaimed / unsealed (unlocks a past class sealed by a forced class change):
    // *(Class reclaimed: <ClassName>. Reason: <...>)*
    // *(Class unsealed: <ClassName>)*
    // *(Class seal broken: <ClassName>)*
    match = body.match(/^class\s+(?:reclaimed|unsealed|restored|seal\s+broken)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawClassName, detail: reason } = splitNameAndDetail(match[2], ['reason', 'cause']);
        const className = sanitizeClassDisplayName(rawClassName);
        if (className) {
            return {
                type: 'class_reclaimed',
                targetCharacter,
                className,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 4. Class change:
    // *(Class change: <OldClass> → <NewClass>. Reason: <...>)*
    match = body.match(/^class\s+change(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+?)\s*(?:→|->|=>)\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const oldClass = sanitizeClassDisplayName(stripTrailingPunctuation(match[2]));
        const { name: rawNewClass, detail: reason } = splitNameAndDetail(match[3], ['reason', 'cause']);
        const newClass = sanitizeClassDisplayName(rawNewClass);
        if (oldClass && newClass) {
            return {
                type: 'class_change',
                targetCharacter,
                oldClass,
                newClass,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 5. Hybrid class formed:
    // *(Hybrid class formed: <HybridName> — combines <ClassA> and <ClassB>. Reason: <...>)*
    match = body.match(/^hybrid\s+class\s+formed(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const rest = match[2];
        const { name: beforeReason, detail: reason } = splitNameAndDetail(rest, ['reason', 'cause']);
        const combineMatch = beforeReason.match(/^(.+?)\s*(?:[—–:]|\s-\s)\s*combines\s+(.+)$/i)
            || rest.match(/^(.+?)\s*(?:[—–:]|\s-\s)\s*combines\s+(.+?)(?:\.\s*(?:reason\s*:\s*)?(.+))?$/i);
        if (combineMatch) {
            const className = sanitizeClassDisplayName(stripTrailingPunctuation(combineMatch[1]));
            const parents = parseParentsClause(combineMatch[2]).map(p => sanitizeClassDisplayName(p)).filter(Boolean);
            const finalReason = reason || clean(combineMatch[3] || '');
            if (className) {
                return {
                    type: 'hybrid_formed',
                    targetCharacter,
                    className,
                    parents,
                    reason: finalReason,
                    raw: span.raw,
                    index: span.index,
                };
            }
        }
        const className = sanitizeClassDisplayName(stripTrailingPunctuation(beforeReason));
        if (className) {
            return {
                type: 'hybrid_formed',
                targetCharacter,
                className,
                parents: [],
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 6. Potential hybrid discovered:
    // *(Potential hybrid discovered: <HybridName> — combines <ClassA> and <ClassB>. Condition: <...>)*
    match = body.match(/^potential\s+hybrid\s+discovered(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: beforeCond, detail: condition } = splitNameAndDetail(match[2], ['condition', 'requirement', 'description']);
        const combineMatch = beforeCond.match(/^(.+?)\s*(?:[—–:]|\s-\s)\s*combines\s+(.+)$/i);
        if (combineMatch) {
            const className = sanitizeClassDisplayName(stripTrailingPunctuation(combineMatch[1]));
            const parents = parseParentsClause(combineMatch[2]).map(p => sanitizeClassDisplayName(p)).filter(Boolean);
            if (className) {
                return {
                    type: 'potential_hybrid',
                    targetCharacter,
                    className,
                    parents,
                    condition,
                    raw: span.raw,
                    index: span.index,
                };
            }
        }
        const className = sanitizeClassDisplayName(stripTrailingPunctuation(beforeCond));
        if (className) {
            return {
                type: 'potential_hybrid',
                targetCharacter,
                className,
                parents: [],
                condition,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 7. Class option revealed:
    // *(Class option revealed: <ClassName> — <Promotion Path|Hybrid|Discoverable>. Condition: <...>)*
    match = body.match(/^class\s+option\s+revealed(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: head, detail: condition } = splitNameAndDetail(match[2], ['condition', 'requirement', 'description']);
        const extracted = extractCategoryAndCleanName(head);
        let className = extracted.name;
        let category = extracted.category;
        if (!category) {
            const catMatch = head.match(/^(.+?)\s*(?:[—–]|\s-\s)\s*(.+)$/);
            if (catMatch) {
                className = sanitizeClassDisplayName(stripTrailingPunctuation(catMatch[1]));
                category = normalizeRevealCategory(catMatch[2]);
            }
        }
        category = category || 'discoverable';
        if (className) {
            return {
                type: 'option_revealed',
                targetCharacter,
                className,
                category,
                condition,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 8. Class option lost:
    // *(Class option lost: <ClassName>. Reason: <...>)*
    match = body.match(/^class\s+option\s+lost(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawClassName, detail: reason } = splitNameAndDetail(match[2], ['reason', 'cause']);
        const className = sanitizeClassDisplayName(rawClassName);
        if (className) {
            return {
                type: 'option_lost',
                targetCharacter,
                className,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 9. Class option updated:
    // *(Class option updated: <ClassName>. New condition: <...>)*
    match = body.match(/^class\s+option\s+updated(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawClassName, detail: condition } = splitNameAndDetail(
            match[2],
            ['new condition', 'updated condition', 'condition', 'requirement', 'new description', 'description'],
        );
        const className = sanitizeClassDisplayName(rawClassName);
        if (className) {
            return {
                type: 'option_updated',
                targetCharacter,
                className,
                condition,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 9b. Class option ready / unlocked:
    // *(Class option ready: <ClassName>)*
    // *(Class option ready: <ClassName>. Reason: <...>)*
    // *(Class option ready: <ClassName> — <reason>)*
    // *(Class option unlocked: <ClassName>)*
    match = body.match(/^class\s+option\s+(?:ready|unlocked)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawClassName, detail: reason } = splitNameAndDetail(match[2], ['reason', 'cause']);
        const className = sanitizeClassDisplayName(rawClassName);
        if (className) {
            return {
                type: 'option_ready',
                targetCharacter,
                className,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 10. Ambition set:
    // *(Ambition set: <ClassName>)*
    match = body.match(/^ambition\s+set(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawClassName, detail: note } = splitNameAndDetail(match[2], ['note', 'reason']);
        const className = sanitizeClassDisplayName(rawClassName);
        if (className) {
            return {
                type: 'ambition_set',
                targetCharacter,
                className,
                note,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 11. Ambition cleared:
    // *(Ambition cleared: <ClassName>)* or *(Ambition cleared)* or *(Ambition cleared [Lyra])*
    match = body.match(/^ambition\s+cleared(?:\s*\[\s*([^\]]+?)\s*\])?(?:\s*:\s*(.+))?$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawClassName, detail: reason } = splitNameAndDetail(match[2] || '', ['reason']);
        const className = sanitizeClassDisplayName(rawClassName);
        return {
            type: 'ambition_cleared',
            targetCharacter,
            className,
            reason,
            raw: span.raw,
            index: span.index,
        };
    }

    // 12. Ambition progress:
    // *(Ambition progress: <ClassName> [<step-id>]. Milestone: <...>)*
    match = body.match(/^ambition\s+progress(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawClassPart, detail: milestone } = splitNameAndDetail(match[2], ['milestone', 'step', 'progress']);
        const { className, stepId } = extractStepIdFromTarget(rawClassPart);
        if (className || stepId) {
            return {
                type: 'ambition_progress',
                targetCharacter,
                className,
                stepId,
                milestone,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 13. Bloodline awakened:
    // *(Bloodline awakened: <RaceName> — <reason>)* / *(Bloodline awakened [Lyra]: <RaceName>. Reason: <...>)*
    match = body.match(/^bloodline\s+(?:awakened|awakening)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawRaceName, detail: reason } = splitNameAndDetail(match[2], ['reason', 'cause']);
        const raceName = sanitizeClassDisplayName(rawRaceName);
        if (raceName) {
            return {
                type: 'bloodline_awakened',
                targetCharacter,
                raceName,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 14. Forced race / species change:
    // *(Forced race change: <OldRace> → <NewRace>. Cause: <...>)*
    match = body.match(/^forced\s+(?:race\s+change|species\s+change|species\s+transformation|transformation)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+?)\s*(?:→|->|=>)\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const oldRace = sanitizeClassDisplayName(stripTrailingPunctuation(match[2]));
        const { name: rawNewRace, detail: cause } = splitNameAndDetail(match[3], ['cause', 'reason']);
        const newRace = sanitizeClassDisplayName(rawNewRace);
        if (oldRace && newRace) {
            return {
                type: 'forced_race_change',
                targetCharacter,
                oldRace,
                newRace,
                cause,
                reason: cause,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 15. Race reclaimed / unsealed:
    // *(Race reclaimed: <RaceName>. Reason: <...>)*
    match = body.match(/^(?:race|species)\s+(?:reclaimed|unsealed|restored|seal\s+broken)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawRaceName, detail: reason } = splitNameAndDetail(match[2], ['reason', 'cause']);
        const raceName = sanitizeClassDisplayName(rawRaceName);
        if (raceName) {
            return {
                type: 'race_reclaimed',
                targetCharacter,
                raceName,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 16. Race evolution:
    // *(Race evolution: <OldRace> → <NewRace>. Reason: <...>)*
    match = body.match(/^(?:race|racial|species)\s+evolution(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+?)\s*(?:→|->|=>)\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const oldRace = sanitizeClassDisplayName(stripTrailingPunctuation(match[2]));
        const { name: rawNewRace, detail: reason } = splitNameAndDetail(match[3], ['reason', 'cause']);
        const newRace = sanitizeClassDisplayName(rawNewRace);
        if (oldRace && newRace) {
            return {
                type: 'race_evolution',
                targetCharacter,
                oldRace,
                newRace,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 17. Evolution option revealed:
    // *(Evolution option revealed: <RaceName>. Condition: <...>)*
    match = body.match(/^(?:evolution(?:\s+option)?|race\s+evolution(?:\s+option)?)\s+(?:revealed|discovered)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawRaceName, detail: condition } = splitNameAndDetail(
            match[2],
            ['condition', 'requirement', 'description'],
        );
        const raceName = sanitizeClassDisplayName(rawRaceName);
        if (raceName) {
            return {
                type: 'evolution_revealed',
                targetCharacter,
                raceName,
                condition,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 18. Evolution option ready / unlocked:
    // *(Evolution option ready: <RaceName>. Reason: <...>)*
    match = body.match(/^(?:evolution(?:\s+option)?|race\s+evolution(?:\s+option)?)\s+(?:ready|unlocked)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawRaceName, detail: reason } = splitNameAndDetail(match[2], ['reason', 'cause']);
        const raceName = sanitizeClassDisplayName(rawRaceName);
        if (raceName) {
            return {
                type: 'evolution_ready',
                targetCharacter,
                raceName,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 19. Evolution option lost:
    // *(Evolution option lost: <RaceName>. Reason: <...>)*
    match = body.match(/^(?:evolution(?:\s+option)?|race\s+evolution(?:\s+option)?)\s+lost(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawRaceName, detail: reason } = splitNameAndDetail(match[2], ['reason', 'cause']);
        const raceName = sanitizeClassDisplayName(rawRaceName);
        if (raceName) {
            return {
                type: 'evolution_lost',
                targetCharacter,
                raceName,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 20. Evolution option updated:
    // *(Evolution option updated: <RaceName>. New condition: <...>)*
    match = body.match(/^(?:evolution(?:\s+option)?|race\s+evolution(?:\s+option)?)\s+updated(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawRaceName, detail: condition } = splitNameAndDetail(
            match[2],
            ['new condition', 'updated condition', 'condition', 'requirement', 'new description', 'description'],
        );
        const raceName = sanitizeClassDisplayName(rawRaceName);
        if (raceName) {
            return {
                type: 'evolution_updated',
                targetCharacter,
                raceName,
                condition,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 21. Transformation discovered:
    // *(Transformation discovered: <FormName>. Condition: <...>)*
    match = body.match(/^(?:transformation(?:\s+form)?|form)\s+(?:discovered|revealed)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawFormName, detail: condition } = splitNameAndDetail(
            match[2],
            ['condition', 'requirement', 'description'],
        );
        const formName = sanitizeClassDisplayName(rawFormName);
        if (formName) {
            return {
                type: 'transformation_discovered',
                targetCharacter,
                formName,
                condition,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 22. Transformation unlocked:
    // *(Transformation unlocked: <FormName>. Reason: <...>)*
    match = body.match(/^(?:transformation(?:\s+form)?|form)\s+(?:unlocked|ready)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawFormName, detail: reason } = splitNameAndDetail(match[2], ['reason', 'cause']);
        const formName = sanitizeClassDisplayName(rawFormName);
        if (formName) {
            return {
                type: 'transformation_unlocked',
                targetCharacter,
                formName,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 23. Transformation lost:
    // *(Transformation lost: <FormName>. Reason: <...>)*
    match = body.match(/^(?:transformation(?:\s+form)?|form)\s+lost(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawFormName, detail: reason } = splitNameAndDetail(match[2], ['reason', 'cause']);
        const formName = sanitizeClassDisplayName(rawFormName);
        if (formName) {
            return {
                type: 'transformation_lost',
                targetCharacter,
                formName,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 24. Transformation active:
    // *(Transformation active: <FormName>)*
    match = body.match(/^(?:transformation(?:\s+form)?|form)\s+(?:active|shifted|activated)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawFormName, detail: reason } = splitNameAndDetail(match[2], ['reason', 'cause']);
        const formName = sanitizeClassDisplayName(rawFormName);
        if (formName) {
            return {
                type: 'transformation_active',
                targetCharacter,
                formName,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 25. Transformation ended:
    // *(Transformation ended: <FormName>)* / *(Transformation ended)*
    match = body.match(/^(?:transformation(?:\s+form)?|form)\s+(?:ended|reverted|deactivated)(?:\s*\[\s*([^\]]+?)\s*\])?(?:\s*(?::\s*(.+)|(?:\.|[—–]|\s-\s)\s*(?:(?:reason|cause)\s*:\s*)?(.+)))?$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        let formName = '';
        let reason = '';
        if (match[2]) {
            const split = splitNameAndDetail(match[2], ['reason', 'cause']);
            formName = sanitizeClassDisplayName(split.name);
            reason = split.detail;
        } else if (match[3]) {
            reason = clean(match[3]);
        }
        return {
            type: 'transformation_ended',
            targetCharacter,
            formName,
            reason,
            raw: span.raw,
            index: span.index,
        };
    }

    // 26. Lineage ambition set:
    // *(Lineage ambition set: <Target>)*
    match = body.match(/^(?:lineage|evolution|race)\s+ambition\s+set(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawTargetName, detail: note } = splitNameAndDetail(match[2], ['note', 'reason']);
        const targetName = sanitizeClassDisplayName(rawTargetName);
        if (targetName) {
            return {
                type: 'lineage_ambition_set',
                targetCharacter,
                targetName,
                note,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 27. Lineage ambition cleared:
    // *(Lineage ambition cleared[: <Target>])*
    match = body.match(/^(?:lineage|evolution|race)\s+ambition\s+cleared(?:\s*\[\s*([^\]]+?)\s*\])?(?:\s*(?::\s*(.+)|(?:\.|[—–]|\s-\s)\s*(?:reason\s*:\s*)?(.+)))?$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        let targetName = '';
        let reason = '';
        if (match[2]) {
            const split = splitNameAndDetail(match[2], ['reason']);
            targetName = sanitizeClassDisplayName(split.name);
            reason = split.detail;
        } else if (match[3]) {
            reason = clean(match[3]);
        }
        return {
            type: 'lineage_ambition_cleared',
            targetCharacter,
            targetName,
            reason,
            raw: span.raw,
            index: span.index,
        };
    }

    // 28. Lineage ambition progress:
    // *(Lineage ambition progress: <Target> [<step-id>]. Milestone: <...>)*
    match = body.match(/^(?:lineage|evolution|race)\s+ambition\s+progress(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const { name: rawTargetPart, detail: milestone } = splitNameAndDetail(match[2], ['milestone', 'step', 'progress']);
        const { className: targetName, stepId } = extractStepIdFromTarget(rawTargetPart);
        if (targetName || stepId) {
            return {
                type: 'lineage_ambition_progress',
                targetCharacter,
                targetName,
                stepId,
                milestone,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 29. Race / Species set:
    // *(Race: <RaceName>)* / *(Race [Lyra]: <RaceName>)* / *(Species: <RaceName>)*
    match = body.match(/^(?:race|species)(?:\s*\[\s*([^\]]+?)\s*\])?\s*:\s*(.+)$/i);
    if (match) {
        const targetCharacter = cleanTargetCharacter(match[1]);
        const rawRace = stripTrailingPunctuation(stripOuterFormatting(match[2]));
        if (rawRace && rawRace.length <= 80 && !/(?:→|->|=>)/.test(rawRace)) {
            const raceName = sanitizeClassDisplayName(rawRace, 80);
            if (raceName && raceName.length <= 80) {
                return {
                    type: 'race_set',
                    targetCharacter,
                    raceName,
                    raw: span.raw,
                    index: span.index,
                };
            }
        }
    }

    // 30. Defensive parenthesized fallback for Ambition / Lineage hook & hook closed:
    return parseAmbitionHookAnnotations(body, span) || parseLineageHookAnnotations(body, span);
}

/**
 * Extract all Dynamic Class System inline annotations from narrative text in
 * exact order of appearance.
 *
 * @param {string} narrativeText
 * @returns {Array<object>}
 */
export function parseClassSystemAnnotations(narrativeText) {
    if (!narrativeText || typeof narrativeText !== 'string') return [];
    const spans = [
        ...extractParenthesizedSpans(narrativeText),
        ...extractHtmlCommentSpans(narrativeText),
    ].sort((a, b) => a.index - b.index);
    const results = [];
    for (const span of spans) {
        const parsed = parseSingleAnnotation(span);
        if (parsed) results.push(parsed);
    }
    return results;
}
