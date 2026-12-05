/**
 * class-system-annotations.js — deterministic parser for inline GM narrative
 * annotations used by the Dynamic Class System.
 *
 * Extracts all 12 annotation event types in exact order of appearance while
 * tolerating italic wrappers, arrow variants (`→`, `->`, `=>`), dash variants
 * (`—`, `–`, `-`), and minor punctuation differences.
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

function parseSingleAnnotation(span) {
    const body = clean(span.inner);
    if (!body) return null;

    // 1. Mastery progress:
    // *(Class mastery progress: <ClassName> +<minor|moderate|major|N> — <reason>)*
    let match = body.match(/^class\s+mastery\s+progress\s*:\s*(.+?)\s+\+?(minor|moderate|major|\d+)\b(?:\s*(?:[—–:]|\s-\s|\.)\s*(.+))?$/i);
    if (match) {
        const resolved = resolveMasteryAmount(match[2]);
        const className = sanitizeClassDisplayName(stripTrailingPunctuation(match[1]));
        if (className && resolved) {
            return {
                type: 'mastery_progress',
                className,
                amount: resolved.amount,
                amountLabel: resolved.amountLabel,
                reason: clean(match[3] || ''),
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 2. Mastery achieved:
    // *(Class mastery: <ClassName>. Mastery achieved)*
    // *(Class mastery achieved: <ClassName>)*
    match = body.match(/^class\s+mastery\s*:\s*(.+?)\s*(?:[.—–]|\s-\s)\s*mastery\s+achieved\b(?:\s*[—–\-:.]\s*(.+))?$/i)
        || body.match(/^class\s+mastery\s+achieved\s*:\s*(.+?)(?:\s*(?:[—–:]|\s-\s|\.)\s*(.+))?$/i);
    if (match) {
        const className = sanitizeClassDisplayName(stripTrailingPunctuation(match[1]));
        if (className) {
            return {
                type: 'mastery_achieved',
                className,
                reason: clean(match[2] || ''),
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 3. Forced class change:
    // *(Forced class change: <OldClass> → <NewClass>. Cause: <...>)*
    match = body.match(/^forced\s+class\s+change\s*:\s*(.+?)\s*(?:→|->|=>)\s*(.+)$/i);
    if (match) {
        const oldClass = sanitizeClassDisplayName(stripTrailingPunctuation(match[1]));
        const { name: rawNewClass, detail: cause } = splitNameAndDetail(match[2], ['cause', 'reason']);
        const newClass = sanitizeClassDisplayName(rawNewClass);
        if (oldClass && newClass) {
            return {
                type: 'forced_class_change',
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
    match = body.match(/^class\s+(?:reclaimed|unsealed|restored|seal\s+broken)\s*:\s*(.+)$/i);
    if (match) {
        const { name: rawClassName, detail: reason } = splitNameAndDetail(match[1], ['reason', 'cause']);
        const className = sanitizeClassDisplayName(rawClassName);
        if (className) {
            return {
                type: 'class_reclaimed',
                className,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 4. Class change:
    // *(Class change: <OldClass> → <NewClass>. Reason: <...>)*
    match = body.match(/^class\s+change\s*:\s*(.+?)\s*(?:→|->|=>)\s*(.+)$/i);
    if (match) {
        const oldClass = sanitizeClassDisplayName(stripTrailingPunctuation(match[1]));
        const { name: rawNewClass, detail: reason } = splitNameAndDetail(match[2], ['reason', 'cause']);
        const newClass = sanitizeClassDisplayName(rawNewClass);
        if (oldClass && newClass) {
            return {
                type: 'class_change',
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
    match = body.match(/^hybrid\s+class\s+formed\s*:\s*(.+)$/i);
    if (match) {
        const { name: beforeReason, detail: reason } = splitNameAndDetail(match[1], ['reason', 'cause']);
        const combineMatch = beforeReason.match(/^(.+?)\s*(?:[—–:]|\s-\s)\s*combines\s+(.+)$/i)
            || match[1].match(/^(.+?)\s*(?:[—–:]|\s-\s)\s*combines\s+(.+?)(?:\.\s*(?:reason\s*:\s*)?(.+))?$/i);
        if (combineMatch) {
            const className = sanitizeClassDisplayName(stripTrailingPunctuation(combineMatch[1]));
            const parents = parseParentsClause(combineMatch[2]).map(p => sanitizeClassDisplayName(p)).filter(Boolean);
            const finalReason = reason || clean(combineMatch[3] || '');
            if (className) {
                return {
                    type: 'hybrid_formed',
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
    match = body.match(/^potential\s+hybrid\s+discovered\s*:\s*(.+)$/i);
    if (match) {
        const { name: beforeCond, detail: condition } = splitNameAndDetail(match[1], ['condition', 'requirement', 'description']);
        const combineMatch = beforeCond.match(/^(.+?)\s*(?:[—–:]|\s-\s)\s*combines\s+(.+)$/i);
        if (combineMatch) {
            const className = sanitizeClassDisplayName(stripTrailingPunctuation(combineMatch[1]));
            const parents = parseParentsClause(combineMatch[2]).map(p => sanitizeClassDisplayName(p)).filter(Boolean);
            if (className) {
                return {
                    type: 'potential_hybrid',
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
    match = body.match(/^class\s+option\s+revealed\s*:\s*(.+)$/i);
    if (match) {
        const { name: head, detail: condition } = splitNameAndDetail(match[1], ['condition', 'requirement', 'description']);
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
    match = body.match(/^class\s+option\s+lost\s*:\s*(.+)$/i);
    if (match) {
        const { name: rawClassName, detail: reason } = splitNameAndDetail(match[1], ['reason', 'cause']);
        const className = sanitizeClassDisplayName(rawClassName);
        if (className) {
            return {
                type: 'option_lost',
                className,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 9. Class option updated:
    // *(Class option updated: <ClassName>. New condition: <...>)*
    match = body.match(/^class\s+option\s+updated\s*:\s*(.+)$/i);
    if (match) {
        const { name: rawClassName, detail: condition } = splitNameAndDetail(
            match[1],
            ['new condition', 'updated condition', 'condition', 'requirement', 'new description', 'description'],
        );
        const className = sanitizeClassDisplayName(rawClassName);
        if (className) {
            return {
                type: 'option_updated',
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
    match = body.match(/^class\s+option\s+(?:ready|unlocked)\s*:\s*(.+)$/i);
    if (match) {
        const { name: rawClassName, detail: reason } = splitNameAndDetail(match[1], ['reason', 'cause']);
        const className = sanitizeClassDisplayName(rawClassName);
        if (className) {
            return {
                type: 'option_ready',
                className,
                reason,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 10. Ambition set:
    // *(Ambition set: <ClassName>)*
    match = body.match(/^ambition\s+set\s*:\s*(.+)$/i);
    if (match) {
        const { name: rawClassName, detail: note } = splitNameAndDetail(match[1], ['note', 'reason']);
        const className = sanitizeClassDisplayName(rawClassName);
        if (className) {
            return {
                type: 'ambition_set',
                className,
                note,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    // 11. Ambition cleared:
    // *(Ambition cleared: <ClassName>)* or *(Ambition cleared)*
    match = body.match(/^ambition\s+cleared(?:\s*:\s*(.+))?$/i);
    if (match) {
        const { name: rawClassName, detail: reason } = splitNameAndDetail(match[1] || '', ['reason']);
        const className = sanitizeClassDisplayName(rawClassName);
        return {
            type: 'ambition_cleared',
            className,
            reason,
            raw: span.raw,
            index: span.index,
        };
    }

    // 12. Ambition progress:
    // *(Ambition progress: <ClassName>. Milestone: <...>)*
    match = body.match(/^ambition\s+progress\s*:\s*(.+)$/i);
    if (match) {
        const { name: rawClassName, detail: milestone } = splitNameAndDetail(match[1], ['milestone', 'step', 'progress']);
        const className = sanitizeClassDisplayName(rawClassName);
        if (className) {
            return {
                type: 'ambition_progress',
                className,
                milestone,
                raw: span.raw,
                index: span.index,
            };
        }
    }

    return null;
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
    const spans = extractParenthesizedSpans(narrativeText);
    const results = [];
    for (const span of spans) {
        const parsed = parseSingleAnnotation(span);
        if (parsed) results.push(parsed);
    }
    return results;
}
