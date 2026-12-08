/**
 * class-system-compiler.js — compile-once LLM Class Card & Ambition Checklist
 * compiler with strict JSON validation, retry correction, and deterministic
 * local fallbacks so progression never stalls when a model is offline.
 *
 * Adult/seduction/transformation archetype support is gated STRICTLY by
 * `settings.classSystemAllowLewdClasses === true` and is completely
 * independent of `settings.lewdCombatEnabled`.
 */

import { sendStateRequest } from '../../../llm-client.js';
import {
    CLASS_KINDS,
    areClassNamesEquivalent,
    sanitizeClassDisplayName,
} from './class-system-constants.js';
import {
    AMBITION_STEPS_JSON_SCHEMA,
    CLASS_CARD_JSON_SCHEMA,
    CLASS_DISCOVERY_JSON_SCHEMA,
    DEFAULT_AMBITION_COMPILER_PROMPT,
    DEFAULT_CLASS_COMPILER_PROMPT,
    DEFAULT_CLASS_DISCOVERY_PROMPT,
} from './class-system-prompts.js';
import {
    findSkillClass,
    normalizeSkillClass,
    normalizeSkillKey,
    slugifySkill,
    upsertSkillClass,
} from '../skill-registry/skill-registry.js';
import {
    extractClassLorebookHints,
    loadClassCodexCharacterCards,
    loadClassCodexLorebooks,
} from './class-system-lorebooks.js';

const MAX_COMPILER_RETRIES = 1;
const VALID_RULE_KINDS = new Set(['mastery', 'level', 'mastered_count', 'has_class']);
const VALID_CLASS_KINDS = new Set(CLASS_KINDS);

function cleanStr(value, max = 240) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanMultilineStr(value, max = 6500) {
    return String(value ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
}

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

/**
 * Extract the first balanced JSON object from raw LLM output (tolerating
 * markdown code fences and reasoning-model prefatory prose).
 * @param {any} raw
 * @returns {{ value: object|null, error: string|null }}
 */
export function extractCompilerJson(raw) {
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

function inferFallbackArchetype(className, allowLewdClasses = false) {
    const lower = String(className || '').toLowerCase();
    if (allowLewdClasses && /\b(succubus|seductress|temptress|courtesan|harlot|concubine|maid|enchantress|siren|mistress|thrall|pet|doll|incubus)\b/.test(lower)) {
        return 'lewd';
    }
    if (/\b(wizard|mage|sorcerer|warlock|witch|necromancer|arcanist|elementalist|scholar|sage|conjurer|druid)\b/.test(lower)) {
        return 'caster';
    }
    if (/\b(cleric|priest|healer|bard|oracle|medic|apothecary|shaman|monk|dancer)\b/.test(lower)) {
        return 'support';
    }
    if (/\b(rogue|assassin|thief|ranger|archer|scout|hunter|sniper|ninja|gunslinger|shadow|duelist)\b/.test(lower)) {
        return 'skirmisher';
    }
    if (/\b(warrior|knight|paladin|fighter|barbarian|berserker|guardian|warden|vanguard|samurai|templar|gladiator|soldier|squire|blade)\b/.test(lower)) {
        return 'martial';
    }
    return 'general';
}

/**
 * Deterministic local Class Card builder so gameplay never stalls if the LLM
 * is offline or returns unusable JSON.
 *
 * @param {string} className
 * @param {{ kind?: string, parents?: string[], allowLewdClasses?: boolean, owners?: object[], brief?: string }} [options]
 * @returns {object}
 */
export function buildFallbackClassCard(className, options = {}) {
    const name = cleanStr(className || 'Adventurer', 80);
    const allowLewd = options?.allowLewdClasses === true;
    const archetype = inferFallbackArchetype(name, allowLewd);
    const kindRaw = String(options?.kind || '').trim().toLowerCase();
    const kind = VALID_CLASS_KINDS.has(kindRaw)
        ? kindRaw
        : (Array.isArray(options?.parents) && options.parents.length >= 2 ? 'hybrid' : 'base');
    const parents = Array.isArray(options?.parents) ? options.parents.filter(Boolean) : [];
    const lewdCompatible = allowLewd && archetype === 'lewd';

    const templates = {
        martial: {
            brief: options.brief || `A disciplined frontline ${name} forged through steel, stamina, and battlefield command.`,
            tags: ['martial', 'frontline'],
            progression: { combatTier: 'high', hitDie: 'd10', favoredSaves: ['fort', 'will'], preferredRow: 'front', primaryStats: ['STR', 'CON'] },
            unlocks: {
                novice: {
                    skill: { name: `${name} Stance`, type: 'ability', brief: 'Passive: steady frontline footing that sharpens martial focus.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                },
                apprentice: {
                    skill: { name: 'Driving Strike', type: 'ability', brief: 'A forceful blow that pressures the target off-balance.', mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 1, damage: '1d8+2', maxUses: 2 } },
                    bonus: { type: 'skill', target: 'Athletics', value: 1 },
                },
                adept: {
                    skill: { name: 'Iron Guard', type: 'ability', brief: 'Brace weapon and posture to raise AC for 2 rounds.', mechanics: { kind: 'buff', target: 'self', acBonus: 2, rounds: 2, bonusAction: true, maxUses: 2 } },
                },
                expert: {
                    skill: { name: 'Sundering Cleave', type: 'ability', brief: 'A devastating martial technique capable of breaking guarded foes.', mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 1, damage: '2d6+2', maxUses: 1 } },
                    bonus: { type: 'save', target: 'fort', value: 1 },
                },
                mastered: {
                    skill: { name: `Unbroken ${name}`, type: 'trait', brief: 'Passive: veteran composure grants lasting resilience under pressure.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                    capstoneTrial: `Hold the line against a superior foe or triumph in a decisive test of arms as a ${name}.`,
                },
            },
            promotionSeeds: [
                { name: `Veteran ${name}`, condition: `Master ${name} and prove your mettle in a major battle.`, brief: `A battle-hardened evolution of the ${name}.` },
                { name: 'Vanguard Champion', condition: `Master ${name} and earn recognition from a martial order or commander.`, brief: 'An inspiring frontline exemplar.' },
            ],
        },
        caster: {
            brief: options.brief || `A studious ${name} weaving disciplined arcane or mystic arts from the backline.`,
            tags: ['arcane', 'backline'],
            progression: { combatTier: 'low', hitDie: 'd6', favoredSaves: ['will', 'ref'], preferredRow: 'back', primaryStats: ['INT', 'WIS'] },
            unlocks: {
                novice: {
                    skill: { name: `${name} Attunement`, type: 'ability', brief: 'Passive: keen sensitivity to ambient energies and wards.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                },
                apprentice: {
                    skill: { name: 'Arcane Bolt', type: 'spell', brief: 'Focused bolt of eldritch force launched at range.', mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 6, damage: '1d8+1', maxUses: 3 } },
                    bonus: { type: 'skill', target: 'Arcana', value: 1 },
                },
                adept: {
                    skill: { name: 'Aegis Ward', type: 'spell', brief: 'Utility: conjure a shimmering defensive barrier around self or ally.', mechanics: { kind: 'buff', target: 'ally', range: 4, acBonus: 2, rounds: 2, maxUses: 2 } },
                },
                expert: {
                    skill: { name: 'Resonant Surge', type: 'spell', brief: 'Unleash a concentrated burst of mystic energy against a cluster of foes.', mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 6, area: { shape: 'burst', radius: 1, origin: 'target' }, damage: '2d6+1', save: 'ref', maxUses: 1 } },
                    bonus: { type: 'save', target: 'will', value: 1 },
                },
                mastered: {
                    skill: { name: `Arch-${name} Insight`, type: 'trait', brief: 'Passive: effortless mastery of fundamental channeling and focus.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                    capstoneTrial: `Solve an arcane crisis or master a forbidden/advanced treatise worthy of a ${name}.`,
                },
            },
            promotionSeeds: [
                { name: `High ${name}`, condition: `Master ${name} and uncover a major arcane breakthrough.`, brief: `An elevated practitioner of the ${name} tradition.` },
                { name: 'Spellweaver', condition: `Master ${name} and synthesize spellcraft under lethal pressure.`, brief: 'A versatile master of battlefield weaving.' },
            ],
        },
        skirmisher: {
            brief: options.brief || `An agile ${name} specializing in precision, mobility, and exploiting openings.`,
            tags: ['skirmisher', 'precision'],
            progression: { combatTier: 'medium', hitDie: 'd8', favoredSaves: ['ref', 'will'], preferredRow: 'back', primaryStats: ['DEX', 'WIS'] },
            unlocks: {
                novice: {
                    skill: { name: `${name} Instinct`, type: 'ability', brief: 'Passive: sharp situational awareness and swift footwork.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                },
                apprentice: {
                    skill: { name: 'Precision Strike', type: 'ability', brief: 'Exploit a gap in the enemy guard for a clean, accurate hit.', mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 4, damage: '1d8+2', maxUses: 2 } },
                    bonus: { type: 'skill', target: 'Stealth', value: 1 },
                },
                adept: {
                    skill: { name: 'Shadow Step', type: 'ability', brief: 'Utility: slip cleanly out of danger and reposition without provoking.', utility: true, intent: 'utility', mechanics: { kind: 'special', utility: true, bonusAction: true, maxUses: 2 } },
                },
                expert: {
                    skill: { name: 'Executioner Finisher', type: 'ability', brief: 'A ruthless strike targeting a weakened or distracted opponent.', mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 4, damage: '2d6+2', maxUses: 1 } },
                    bonus: { type: 'save', target: 'ref', value: 1 },
                },
                mastered: {
                    skill: { name: `Ghostly ${name}`, type: 'trait', brief: 'Passive: uncanny poise and evasion in both stealth and open combat.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                    capstoneTrial: `Execute an impossible infiltration or outmaneuver a deadly quarry as a ${name}.`,
                },
            },
            promotionSeeds: [
                { name: `Shadow ${name}`, condition: `Master ${name} and complete a high-stakes covert mission.`, brief: `A phantom specialist evolved from ${name}.` },
                { name: 'Master Stalker', condition: `Master ${name} and bring down an apex threat.`, brief: 'A peerless hunter of dangerous marks.' },
            ],
        },
        support: {
            brief: options.brief || `A steadfast ${name} bolstering allies with restoration, guidance, and timely intervention.`,
            tags: ['support', 'backline'],
            progression: { combatTier: 'medium', hitDie: 'd8', favoredSaves: ['will', 'fort'], preferredRow: 'back', primaryStats: ['WIS', 'CHA'] },
            unlocks: {
                novice: {
                    skill: { name: `${name} Grace`, type: 'ability', brief: 'Passive: steadying presence that calms nerves and aids recovery.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                },
                apprentice: {
                    skill: { name: 'Mending Touch', type: 'ability', brief: 'Restore vitality to an injured ally.', mechanics: { kind: 'heal', resource: 'hp', target: 'ally', range: 4, heal: '1d8+2', maxUses: 3 } },
                    bonus: { type: 'skill', target: 'Insight', value: 1 },
                },
                adept: {
                    skill: { name: 'Rallying Word', type: 'ability', brief: 'Inspire an ally with heightened accuracy for 2 rounds.', mechanics: { kind: 'buff', target: 'ally', range: 6, attackBonus: 2, rounds: 2, bonusAction: true, maxUses: 2 } },
                },
                expert: {
                    skill: { name: 'Sanctuary Pulse', type: 'ability', brief: 'Radiate restorative warmth to allies in a tight radius.', mechanics: { kind: 'heal', resource: 'hp', target: 'ally', range: 4, area: { shape: 'aura', radius: 2, origin: 'self' }, heal: '2d6+1', maxUses: 1 } },
                    bonus: { type: 'save', target: 'will', value: 1 },
                },
                mastered: {
                    skill: { name: `Beacon of the ${name}`, type: 'trait', brief: 'Passive: unwavering devotion strengthens allies against despair.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                    capstoneTrial: `Save an ally or community from the brink of ruin through pure ${name} resolve.`,
                },
            },
            promotionSeeds: [
                { name: `High ${name}`, condition: `Master ${name} and perform a miracle or grand act of devotion.`, brief: `An exalted pillar of the ${name} calling.` },
                { name: 'Warden of Resolve', condition: `Master ${name} and shield companions through an overwhelming crisis.`, brief: 'A protective bastion of spirit and body.' },
            ],
        },
        lewd: {
            brief: options.brief || `An alluring ${name} who turns charm, temptation, and poised composure into formidable leverage.`,
            tags: ['seduction', 'willpower', 'social', 'lewd'],
            progression: { combatTier: 'medium', hitDie: 'd8', favoredSaves: ['will', 'ref'], preferredRow: 'back', primaryStats: ['CHA', 'DEX'] },
            unlocks: {
                novice: {
                    skill: { name: `${name}'s Allure`, type: 'ability', brief: 'Passive: magnetic presence and graceful bearing that soften opposition.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                },
                apprentice: {
                    skill: {
                        name: 'Beguiling Feint',
                        type: 'ability',
                        brief: 'Distract and erode a target\'s composure with calculated allure.',
                        mechanics: {
                            kind: 'attack',
                            resource: 'willpower',
                            target: 'enemy',
                            range: 4,
                            willpowerDamage: '1d6+2',
                            willpowerOutcome: 'surrender',
                            save: 'will',
                            maxUses: 3,
                        },
                    },
                    bonus: { type: 'skill', target: 'Persuasion', value: 1 },
                },
                adept: {
                    skill: {
                        name: 'Velvet Disarm',
                        type: 'ability',
                        brief: 'Utility: slip past defenses or defuse hostility through poise and intimate timing.',
                        utility: true,
                        intent: 'utility',
                        mechanics: { kind: 'special', utility: true, bonusAction: true, maxUses: 2 },
                    },
                },
                expert: {
                    skill: {
                        name: 'Captivating Presence',
                        type: 'ability',
                        brief: 'Overwhelm a foe\'s willpower, pushing them toward yielding or switching sides.',
                        mechanics: {
                            kind: 'attack',
                            resource: 'willpower',
                            target: 'enemy',
                            range: 4,
                            willpowerDamage: '2d6+2',
                            willpowerOutcome: 'switch_side',
                            save: 'will',
                            maxUses: 1,
                        },
                    },
                    bonus: { type: 'save', target: 'will', value: 1 },
                },
                mastered: {
                    skill: { name: `Sovereign ${name}`, type: 'trait', brief: 'Passive: unshakable self-possession and irresistible charisma across social and willpower contests.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                    capstoneTrial: `Bend a formidable rival's resolve without shedding blood, or claim total command of your role as ${name}.`,
                },
            },
            promotionSeeds: [
                { name: `Grand ${name}`, condition: `Master ${name} and win over a powerful patron or rival.`, brief: `An apex expression of the ${name} archetype.` },
                { name: 'Heartbreaker Sovereign', condition: `Master ${name} and turn a decisive confrontation through willpower alone.`, brief: 'A peerless master of desire and composure.' },
            ],
        },
        general: {
            brief: options.brief || `A resourceful ${name} whose craft and instincts adapt cleanly to danger and opportunity.`,
            tags: ['versatile'],
            progression: { combatTier: 'medium', hitDie: 'd8', favoredSaves: ['ref', 'will'], preferredRow: 'front', primaryStats: ['DEX', 'CHA'] },
            unlocks: {
                novice: {
                    skill: { name: `${name}'s Knack`, type: 'ability', brief: 'Passive: practical intuition honed through hands-on experience.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                },
                apprentice: {
                    skill: { name: 'Resourceful Strike', type: 'ability', brief: 'An opportunistic maneuver turning preparation into impact.', mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 2, damage: '1d8+1', maxUses: 2 } },
                    bonus: { type: 'skill', target: 'Perception', value: 1 },
                },
                adept: {
                    skill: { name: 'Quick Adaptation', type: 'ability', brief: 'Utility: read the situation and gain a tactical edge for 2 rounds.', mechanics: { kind: 'buff', target: 'self', acBonus: 1, attackBonus: 1, rounds: 2, bonusAction: true, maxUses: 2 } },
                },
                expert: {
                    skill: { name: 'Signature Flourish', type: 'ability', brief: 'A practiced signature move tailored to the class\'s discipline.', mechanics: { kind: 'attack', resource: 'hp', target: 'enemy', range: 2, damage: '2d6+1', maxUses: 1 } },
                    bonus: { type: 'save', target: 'ref', value: 1 },
                },
                mastered: {
                    skill: { name: `Master ${name}`, type: 'trait', brief: 'Passive: enduring mastery and poise born from completing this calling.', passive: true, intent: 'passive', mechanics: { kind: 'special', passive: true, unlimited: true } },
                    capstoneTrial: `Accomplish a defining feat that cements your reputation as a master ${name}.`,
                },
            },
            promotionSeeds: [
                { name: `Master ${name}`, condition: `Master ${name} and complete a renowned undertaking.`, brief: `An accomplished evolution of ${name}.` },
                { name: `Paragon ${name}`, condition: `Master ${name} and forge your own signature style.`, brief: 'A legendary refinement of the craft.' },
            ],
        },
    };

    const chosen = templates[archetype] || templates.general;
    return normalizeSkillClass({
        name,
        brief: chosen.brief,
        kind,
        parents,
        lewdCompatible,
        tags: chosen.tags,
        progression: chosen.progression,
        unlocks: chosen.unlocks,
        promotionSeeds: chosen.promotionSeeds,
        compiled: true,
        source: 'fallback',
        owners: Array.isArray(options?.owners) ? options.owners : [],
        updatedAt: Date.now(),
    });
}

/**
 * Deterministic local Ambition checklist builder (`2–3` concrete steps).
 * @param {string|{ name: string, kind?: string, condition?: string, parents?: string[] }} target
 * @param {string|{ id?: string, name?: string }} [currentClass]
 * @param {{ condition?: string, kind?: string, level?: number }} [options]
 * @returns {Array<object>}
 */
export function buildFallbackAmbitionSteps(target, currentClass = null, options = {}) {
    const targetName = cleanStr(typeof target === 'string' ? target : target?.name, 80) || 'Target Class';
    const currentName = cleanStr(typeof currentClass === 'string' ? currentClass : currentClass?.name, 80);
    const currentId = slugifySkill(typeof currentClass === 'string' ? currentClass : (currentClass?.id || currentClass?.name || ''), '');
    const kind = String(options?.kind || (typeof target === 'object' ? target?.kind : '') || '').toLowerCase();
    const condition = cleanStr(options?.condition || (typeof target === 'object' ? target?.condition : ''), 200);
    const parents = typeof target === 'object' && Array.isArray(target?.parents) ? target.parents : [];

    const steps = [];
    if (kind === 'reclaim') {
        steps.push({
            id: 'break-forced-seal',
            label: condition
                ? cleanStr(`Break or overcome the forced bind (${condition})`, 200)
                : cleanStr(`Break the forced bind${currentName ? ` of ${currentName}` : ''} sealing ${targetName}`, 200),
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
        });
        steps.push({
            id: 'reaffirm-discipline',
            label: cleanStr(`Reclaim your ${targetName} discipline through cleansing, retraining, or a proving deed`, 200),
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
        });
    } else if (kind === 'hybrid' && parents.length >= 2) {
        const firstParentId = slugifySkill(parents[0], '');
        if (firstParentId) {
            steps.push({
                id: `adept-${firstParentId}`,
                label: `Reach Adept mastery (50/100) in ${parents[0]}`,
                type: 'mechanical',
                done: false,
                rule: { kind: 'mastery', classId: firstParentId, min: 50 },
                completedNote: '',
            });
        }
        steps.push({
            id: 'synthesize-parents',
            label: condition || `Synthesize the techniques of ${parents[0]} and ${parents[1]} in a decisive trial`,
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
        });
    } else if (currentId && (kind === 'promotion' || !kind)) {
        steps.push({
            id: `master-${currentId}`,
            label: `Master ${currentName || currentId} (100/100)`,
            type: 'mechanical',
            done: false,
            rule: { kind: 'mastery', classId: currentId, min: 100 },
            completedNote: '',
        });
        steps.push({
            id: 'fulfill-promotion',
            label: condition || `Earn recognition, mentorship, or an oath qualifying you as ${targetName}`,
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
        });
    } else {
        const minLevel = Math.max(2, Math.round(Number(options?.level) || 2));
        steps.push({
            id: `reach-level-${minLevel}`,
            label: `Reach Level ${minLevel}+`,
            type: 'mechanical',
            done: false,
            rule: { kind: 'level', min: minLevel },
            completedNote: '',
        });
        steps.push({
            id: 'discover-path',
            label: condition || `Uncover a mentor, guild, or catalyst tied to ${targetName}`,
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
        });
        steps.push({
            id: 'complete-initiation',
            label: `Complete a proving deed worthy of a ${targetName}`,
            type: 'narrative',
            done: false,
            rule: null,
            completedNote: '',
        });
    }

    return steps;
}

/**
 * Validate and sanitize a raw LLM Class Card object, enforcing bounded tier
 * bonuses (`+1` max per tier) and the independent `allowLewdClasses` gate.
 *
 * @param {any} raw
 * @param {string} expectedName
 * @param {{ allowLewdClasses?: boolean, kind?: string, parents?: string[], owners?: object[] }} [options]
 * @returns {{ ok: boolean, classCard: object|null, errors: string[] }}
 */
export function validateCompiledClassCard(raw, expectedName, options = {}) {
    const errors = [];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, classCard: null, errors: ['Response must be a JSON object.'] };
    }
    const allowLewd = options?.allowLewdClasses === true;
    const name = cleanStr(raw.name || expectedName, 80);
    if (!name) errors.push('Missing class name.');
    if (!cleanStr(raw.brief || raw.description, 400)) errors.push('Missing brief description.');
    if (!raw.progression || typeof raw.progression !== 'object' || Array.isArray(raw.progression)) {
        errors.push('Missing progression profile.');
    }
    if (!raw.unlocks || typeof raw.unlocks !== 'object' || Array.isArray(raw.unlocks)) {
        errors.push('Missing unlocks object.');
    } else {
        if (!raw.unlocks.novice?.skill?.name) errors.push('Missing unlocks.novice.skill.');
        if (!raw.unlocks.mastered?.skill?.name) errors.push('Missing unlocks.mastered.skill.');
    }
    if (!Array.isArray(raw.promotionSeeds) || raw.promotionSeeds.length < 1) {
        errors.push('Expected at least 1 promotion seed in promotionSeeds.');
    }
    if (errors.length) {
        return { ok: false, classCard: null, errors };
    }

    // Clamp every tier bonus strictly to +1 to protect bounded accuracy.
    const sanitizedUnlocks = {};
    for (const tier of ['novice', 'apprentice', 'adept', 'expert', 'mastered']) {
        const tierRaw = raw.unlocks?.[tier];
        if (!tierRaw || typeof tierRaw !== 'object') continue;
        const copy = { ...tierRaw };
        if (copy.bonus && typeof copy.bonus === 'object') {
            copy.bonus = {
                ...copy.bonus,
                value: 1,
            };
        }
        sanitizedUnlocks[tier] = copy;
    }

    const normalized = normalizeSkillClass({
        ...raw,
        id: slugifySkill(raw.id || expectedName || name, 'class'),
        name: expectedName ? cleanStr(expectedName, 80) : name,
        kind: options?.kind && (!raw.kind || raw.kind === 'base') ? options.kind : raw.kind,
        parents: Array.isArray(raw.parents) && raw.parents.length ? raw.parents : (options?.parents || []),
        lewdCompatible: allowLewd ? raw.lewdCompatible === true : false,
        unlocks: sanitizedUnlocks,
        promotionSeeds: raw.promotionSeeds.slice(0, 2),
        compiled: true,
        source: 'compiler',
        owners: Array.isArray(options?.owners) ? options.owners : (raw.owners || []),
        updatedAt: Date.now(),
    });

    if (!normalized) {
        return { ok: false, classCard: null, errors: ['Failed to normalize class card.'] };
    }
    return { ok: true, classCard: normalized, errors: [] };
}

function validateCompiledAmbitionSteps(raw) {
    const errors = [];
    const list = Array.isArray(raw) ? raw : raw?.steps;
    if (!Array.isArray(list) || list.length < 2) {
        return { ok: false, steps: [], errors: ['Expected a "steps" array with 2 to 4 items.'] };
    }
    const steps = [];
    const seen = new Set();
    for (let idx = 0; idx < list.length && steps.length < 4; idx += 1) {
        const item = list[idx];
        if (!item || typeof item !== 'object') continue;
        const label = cleanStr(item.label, 240);
        if (!label) continue;
        const key = normalizeSkillKey(label);
        if (seen.has(key)) continue;
        seen.add(key);
        const type = String(item.type || '').trim().toLowerCase() === 'mechanical' ? 'mechanical' : 'narrative';
        let rule = null;
        if (type === 'mechanical') {
            const rawRule = item.rule && typeof item.rule === 'object' ? item.rule : null;
            const kind = String(rawRule?.kind || '').trim().toLowerCase();
            if (!rawRule || !VALID_RULE_KINDS.has(kind)) {
                errors.push(`Step ${idx + 1} has unsupported mechanical rule kind.`);
                continue;
            }
            rule = { ...rawRule, kind };
            if (rule.classId) rule.classId = slugifySkill(rule.classId, '');
            if (rule.min != null) rule.min = Math.max(1, Math.min(100, Math.round(Number(rule.min) || 1)));
        }
        steps.push({
            id: cleanStr(item.id || `step-${steps.length + 1}`, 60),
            label,
            type,
            done: false,
            rule,
            completedNote: '',
        });
    }
    if (steps.length < 2) {
        errors.push('Need at least 2 valid steps.');
        return { ok: false, steps: [], errors };
    }
    return { ok: true, steps, errors: [] };
}

/**
 * Compile a full Class Card once via the LLM compiler (with validation, retry,
 * and deterministic local fallback), caching the result in `registry.classes`.
 *
 * @param {string} className
 * @param {{ setting?: string, lorebooks?: string, recentNarrative?: string, kind?: string, parents?: string[], existingClasses?: string[], owners?: object[] }} [context]
 * @param {Record<string, any>} [settings]
 * @param {{ force?: boolean, cache?: boolean, signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean, classCard: object, fromCache: boolean, fallback: boolean, warnings: string[] }>}
 */
export async function compileClassCardWithAgent(className, context = {}, settings = {}, options = {}) {
    const cleanName = cleanStr(className, 80);
    if (!cleanName) {
        return { ok: false, classCard: null, fromCache: false, fallback: true, warnings: ['Class name is required.'], characterCardsUsed: [] };
    }

    if (options.force !== true) {
        const cached = findSkillClass(settings, cleanName);
        if (cached?.compiled === true) {
            return { ok: true, classCard: cached, fromCache: true, fallback: false, warnings: [], characterCardsUsed: [] };
        }
    }

    // Strictly controlled by classSystemAllowLewdClasses — NEVER checks lewdCombatEnabled.
    const allowLewdClasses = settings?.classSystemAllowLewdClasses === true;
    const systemPrompt = String(settings?.classSystemCompilerPrompt || '').trim() || DEFAULT_CLASS_COMPILER_PROMPT;
    const explicitLore = cleanMultilineStr(context?.lorebooks || context?.activeLorebooks, 6000);
    let lorebookBooksUsed = [];
    let combinedLorebooks = explicitLore;
    if (settings?.classSystemInjectLorebooks === true && options.skipLorebooks !== true) {
        const loaded = await loadClassCodexLorebooks(settings, {
            queryTerms: [cleanName, ...(Array.isArray(context?.parents) ? context.parents : [])],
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

    const explicitCharacterCards = cleanMultilineStr(context?.characterCards, 5000);
    let characterCardsUsed = [];
    let combinedCharacterCards = explicitCharacterCards;
    if (settings?.classSystemInjectCharacterCards === true && options.skipCharacterCards !== true) {
        const loadedCards = await loadClassCodexCharacterCards(settings, {
            maxChars: 5000,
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
        className: cleanName,
        kind: context?.kind || (Array.isArray(context?.parents) && context.parents.length >= 2 ? 'hybrid' : 'base'),
        parents: Array.isArray(context?.parents) ? context.parents : [],
        allowLewdClasses,
        setting: cleanStr(context?.setting, 1200),
        activeLorebooks: cleanMultilineStr(combinedLorebooks, 6500),
        ...(combinedCharacterCards ? { characterCards: cleanMultilineStr(combinedCharacterCards, 5500) } : {}),
        recentNarrative: cleanStr(context?.recentNarrative, 1500),
        existingClasses: Array.isArray(context?.existingClasses) ? context.existingClasses.slice(0, 20) : [],
    };

    const reqSettings = compilerRequestSettings(settings);
    const warnings = [];
    let lastError = '';

    for (let attempt = 0; attempt <= MAX_COMPILER_RETRIES; attempt += 1) {
        const userPrompt = attempt === 0
            ? `Compile the Class Card for "${cleanName}".\n\nContext:\n\`\`\`json\n${JSON.stringify(basePayload, null, 2)}\n\`\`\``
            : `Your previous JSON had validation errors: ${lastError}\nReturn ONLY a corrected single JSON object matching the schema for "${cleanName}".\n\nContext:\n\`\`\`json\n${JSON.stringify(basePayload, null, 2)}\n\`\`\``;
        try {
            const raw = await sendStateRequest(reqSettings, systemPrompt, userPrompt, options.signal || null, {
                jsonSchema: CLASS_CARD_JSON_SCHEMA,
                debugSource: 'Class Compiler',
            });
            const extracted = extractCompilerJson(raw);
            if (!extracted.value) {
                lastError = extracted.error || 'Could not parse JSON.';
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            const validated = validateCompiledClassCard(extracted.value, cleanName, {
                allowLewdClasses,
                kind: basePayload.kind,
                parents: basePayload.parents,
                owners: context?.owners,
            });
            if (!validated.ok) {
                lastError = validated.errors.join(' ');
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            if (options.cache !== false && settings && typeof settings === 'object') {
                upsertSkillClass(settings, validated.classCard, { force: options.force === true });
            }
            return {
                ok: true,
                classCard: validated.classCard,
                fromCache: false,
                fallback: false,
                lorebookBooksUsed,
                characterCardsUsed,
                warnings,
            };
        } catch (err) {
            lastError = err?.message || String(err);
            warnings.push(`Attempt ${attempt + 1} failed: ${lastError}`);
            break; // Network/offline failure: fall back immediately without hanging.
        }
    }

    const fallbackCard = buildFallbackClassCard(cleanName, {
        kind: basePayload.kind,
        parents: basePayload.parents,
        allowLewdClasses,
        owners: context?.owners,
    });
    if (options.cache !== false && settings && typeof settings === 'object') {
        upsertSkillClass(settings, fallbackCard, { force: options.force === true });
    }
    return {
        ok: true,
        classCard: fallbackCard,
        fromCache: false,
        fallback: true,
        lorebookBooksUsed,
        characterCardsUsed,
        warnings,
    };
}

/**
 * Compile `2–4` concrete Ambition checklist steps for a pinned target class,
 * falling back cleanly to `buildFallbackAmbitionSteps` if the LLM is unavailable.
 *
 * @param {string|{ name: string, kind?: string, condition?: string, parents?: string[] }} targetClass
 * @param {{ currentClass?: string|object, history?: object, level?: number, setting?: string, lorebooks?: string, activeLorebooks?: string, characterCards?: string, recentNarrative?: string, condition?: string, kind?: string }} [context]
 * @param {Record<string, any>} [settings]
 * @param {{ signal?: AbortSignal, skipLorebooks?: boolean, skipCharacterCards?: boolean, stCtx?: object, loadWorldInfo?: Function, getWorldInfoNames?: Function, characters?: any[], hydrateCharacterCards?: Function }} [options]
 * @returns {Promise<{ ok: boolean, steps: object[], fallback: boolean, lorebookBooksUsed?: string[], characterCardsUsed?: string[], warnings: string[] }>}
 */
export async function compileAmbitionChecklistWithAgent(targetClass, context = {}, settings = {}, options = {}) {
    const targetName = cleanStr(typeof targetClass === 'string' ? targetClass : targetClass?.name, 80);
    if (!targetName) {
        return { ok: false, steps: [], fallback: true, lorebookBooksUsed: [], characterCardsUsed: [], warnings: ['Target class name is required.'] };
    }

    const currentClass = context?.currentClass || null;
    const currentClassName = typeof currentClass === 'string' ? currentClass : (currentClass?.name || '');
    const parents = typeof targetClass === 'object' && Array.isArray(targetClass?.parents) ? targetClass.parents : [];
    const systemPrompt = String(settings?.classSystemAmbitionPrompt || '').trim() || DEFAULT_AMBITION_COMPILER_PROMPT;

    const explicitLore = cleanMultilineStr(context?.lorebooks || context?.activeLorebooks, 4500);
    let lorebookBooksUsed = [];
    let combinedLorebooks = explicitLore;
    if (settings?.classSystemInjectLorebooks === true && options.skipLorebooks !== true) {
        const loaded = await loadClassCodexLorebooks(settings, {
            queryTerms: [targetName, currentClassName, ...parents],
            maxChars: 4500,
            stCtx: options.stCtx,
            loadWorldInfo: options.loadWorldInfo,
            getWorldInfoNames: options.getWorldInfoNames,
        });
        if (loaded.text) {
            lorebookBooksUsed = loaded.loadedBooks;
            combinedLorebooks = explicitLore ? `${explicitLore}\n\n${loaded.text}` : loaded.text;
        }
    }

    const explicitCharacterCards = cleanMultilineStr(context?.characterCards, 4000);
    let characterCardsUsed = [];
    let combinedCharacterCards = explicitCharacterCards;
    if (settings?.classSystemInjectCharacterCards === true && options.skipCharacterCards !== true) {
        const loadedCards = await loadClassCodexCharacterCards(settings, {
            maxChars: 4000,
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

    const payload = {
        targetClass: targetName,
        kind: context?.kind || (typeof targetClass === 'object' ? targetClass?.kind : '') || 'promotion',
        condition: cleanStr(context?.condition || (typeof targetClass === 'object' ? targetClass?.condition : ''), 240),
        parents,
        currentClass: currentClassName,
        currentClassId: slugifySkill(typeof currentClass === 'string' ? currentClass : (currentClass?.id || currentClass?.name || ''), ''),
        level: Number.isFinite(Number(context?.level)) ? Number(context.level) : null,
        setting: cleanStr(context?.setting, 1000),
        activeLorebooks: cleanMultilineStr(combinedLorebooks, 4800),
        ...(combinedCharacterCards ? { characterCards: cleanMultilineStr(combinedCharacterCards, 4500) } : {}),
        recentNarrative: cleanStr(context?.recentNarrative, 1200),
    };

    const reqSettings = compilerRequestSettings(settings);
    const warnings = [];
    let lastError = '';

    for (let attempt = 0; attempt <= MAX_COMPILER_RETRIES; attempt += 1) {
        const userPrompt = attempt === 0
            ? `Compile 2-4 Ambition checklist steps for "${targetName}".\n\nContext:\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``
            : `Your previous JSON had validation errors: ${lastError}\nReturn ONLY a corrected JSON object with a "steps" array (2-4 valid items) for "${targetName}".\n\nContext:\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
        try {
            const raw = await sendStateRequest(reqSettings, systemPrompt, userPrompt, options.signal || null, {
                jsonSchema: AMBITION_STEPS_JSON_SCHEMA,
                debugSource: 'Ambition Compiler',
            });
            const extracted = extractCompilerJson(raw);
            if (!extracted.value) {
                lastError = extracted.error || 'Could not parse JSON.';
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            const validated = validateCompiledAmbitionSteps(extracted.value);
            if (!validated.ok) {
                lastError = validated.errors.join(' ');
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            return { ok: true, steps: validated.steps, fallback: false, lorebookBooksUsed, characterCardsUsed, warnings };
        } catch (err) {
            lastError = err?.message || String(err);
            warnings.push(`Attempt ${attempt + 1} failed: ${lastError}`);
            break;
        }
    }

    const fallbackSteps = buildFallbackAmbitionSteps(targetClass, currentClass, {
        kind: payload.kind,
        condition: payload.condition,
        level: payload.level,
    });
    return { ok: true, steps: fallbackSteps, fallback: true, lorebookBooksUsed, characterCardsUsed, warnings };
}

/**
 * Lazily compile shared Class Cards in `registry.classes` for `[PARTY]`
 * companions without cluttering `{{user}}`'s `[CLASS_SYSTEM]` state.
 *
 * @param {Array<{ name?: string, classLabel?: string, className?: string }>} partyUnits
 * @param {object} [context]
 * @param {Record<string, any>} [settings]
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ compiled: object[], cached: object[], skipped: string[] }>}
 */
export async function compilePartyCompanionClasses(partyUnits = [], context = {}, settings = {}, options = {}) {
    const compiled = [];
    const cached = [];
    const skipped = [];
    if (!Array.isArray(partyUnits) || !partyUnits.length) {
        return { compiled, cached, skipped };
    }

    const byClass = new Map();
    for (const unit of partyUnits) {
        const className = cleanStr(unit?.classLabel || unit?.className, 80);
        if (!className) {
            if (unit?.name) skipped.push(unit.name);
            continue;
        }
        const key = slugifySkill(className, '');
        if (!key) continue;
        if (!byClass.has(key)) byClass.set(key, { className, owners: [] });
        if (unit?.name) {
            byClass.get(key).owners.push({ type: 'character', name: cleanStr(unit.name, 80) });
        }
    }

    for (const { className, owners } of byClass.values()) {
        const existing = findSkillClass(settings, className);
        if (existing?.compiled === true) {
            if (owners.length) {
                upsertSkillClass(settings, { ...existing, owners }, { force: false });
            }
            cached.push(existing);
            continue;
        }
        const result = await compileClassCardWithAgent(
            className,
            { ...context, owners },
            settings,
            options,
        );
        if (result.ok && result.classCard) {
            compiled.push(result.classCard);
        }
    }

    return { compiled, cached, skipped };
}

const LEWD_DISCOVERY_RE = /\b(succubus|incubus|seductress|temptress|courtesan|harlot|concubine|maid|thrall|slave|servitude|whore|prostitute|erotic|lewd|lust|seduction|seductive|sensual|boudoir|brothel|harem|dominatrix)\b/i;
const LOREBOOK_CLASS_MINING_RE = /(\b(class|classes|archetype|profession|tradition|calling|vocation|order|guild|sect|school|academy|sanctum|temple|citadel|knight|paladin|mage|wizard|sorcerer|warlock|witch|druid|cleric|priest|rogue|assassin|ranger|monk|bard|warrior|berserker|vanguard|warden|templar|scholar|alchemist|artificer|necromancer|samurai|hunter|duelist|shaman|oracle|champion|sentinel|crusader|acolyte|initiate|courtesan|succubus|maid|mastery|rank|initiation|oath|ritual|trial)\b|(blade|mage|knight|mancer|weaver|hunter|warden|walker|caster|caller|smith|slayer|keeper|breaker)\b)/i;
const LOREBOOK_CONDITION_SENTENCE_RE = /\b(swear|trial|vigil|initiat|join|train|study|earn|prove|oath|ritual|seek|sanctum|guild|order|master|pass|survive|pledge|apprentice)\b/i;

function isLewdDiscoveryCandidate(text, allowLewdClasses = false) {
    if (allowLewdClasses === true) return false;
    return LEWD_DISCOVERY_RE.test(String(text || ''));
}

function addExcludedName(excluded, value) {
    const clean = sanitizeClassDisplayName(value, 120) || cleanStr(value, 120);
    if (!clean) return;
    const slug = slugifySkill(clean, '');
    const key = normalizeSkillKey(clean);
    if (slug) excluded.keys.add(slug);
    if (key) excluded.keys.add(key);
    excluded.names.push(clean);
}

function isExcludedName(excluded, value) {
    const clean = sanitizeClassDisplayName(value, 120) || cleanStr(value, 120);
    if (!clean) return true;
    const slug = slugifySkill(clean, '');
    const key = normalizeSkillKey(clean);
    if ((slug && excluded.keys.has(slug)) || (key && excluded.keys.has(key))) return true;
    return excluded.names.some(existing => areClassNamesEquivalent(existing, clean));
}

function collectDiscoveryExcludedSet(state = null, context = {}) {
    const excluded = { keys: new Set(), names: [] };
    if (state && typeof state === 'object') {
        addExcludedName(excluded, state.activeClassName);
        addExcludedName(excluded, state.activeClassId);
        const roster = state.roster && typeof state.roster === 'object' ? state.roster : {};
        for (const bucket of ['promotions', 'hybrids', 'discoverables']) {
            for (const item of Array.isArray(roster[bucket]) ? roster[bucket] : []) {
                if (!item) continue;
                addExcludedName(excluded, item.name);
                addExcludedName(excluded, item.classId);
            }
        }
        if (state.history && typeof state.history === 'object') {
            for (const hist of Object.values(state.history)) {
                if (!hist) continue;
                if (hist.reclaimLocked === true) {
                    addExcludedName(excluded, hist.name);
                    addExcludedName(excluded, hist.classId);
                }
            }
        }
    }
    for (const extra of [
        ...(Array.isArray(context?.existingClasses) ? context.existingClasses : []),
        ...(Array.isArray(context?.lostClasses) ? context.lostClasses : []),
    ]) {
        addExcludedName(excluded, typeof extra === 'string' ? extra : (extra?.name || extra?.className));
    }
    return excluded;
}

function normalizePartyClassNames(partyClasses = []) {
    if (!Array.isArray(partyClasses)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of partyClasses) {
        const name = cleanStr(typeof raw === 'string' ? raw : (raw?.classLabel || raw?.className || raw?.name), 80);
        if (!name) continue;
        const key = slugifySkill(name, '') || normalizeSkillKey(name);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(name);
    }
    return out;
}

function extractLorebookClassName(entry) {
    const rawTitle = cleanStr(entry?.title || entry?.keys?.[0], 80);
    if (!rawTitle) return '';
    const stripped = rawTitle.replace(/\s+(class|classes|archetype|profession|tradition|path)$/i, '').trim();
    const base = stripped || rawTitle;
    if (/\s+(order|guild|school|sect)$/i.test(base) && Array.isArray(entry?.keys)) {
        const prefix = base.replace(/\s+(order|guild|school|sect)$/i, '').trim();
        const matchingKey = entry.keys.find(k => cleanStr(k, 80).toLowerCase() === prefix.toLowerCase());
        if (matchingKey) return cleanStr(matchingKey, 80);
    }
    return base;
}

function extractLorebookCondition(entry, className) {
    const bookPart = cleanStr(entry?.bookName, 60);
    const content = cleanMultilineStr(entry?.content, 1000);
    const sentences = content
        .split(/(?<=[.!?])\s+/)
        .map(s => cleanStr(s, 180))
        .filter(Boolean);
    const matching = sentences.find(s => LOREBOOK_CONDITION_SENTENCE_RE.test(s));
    if (matching) return matching;
    const titleLabel = cleanStr(entry?.title || className, 80);
    return cleanStr(
        bookPart
            ? `Seek out ${titleLabel} (${bookPart}) and complete their initiation or proving trial.`
            : `Seek out ${titleLabel} and complete their initiation or proving trial.`,
        200,
    );
}

/**
 * Deterministic offline discovery fallback mining loaded lorebook entries,
 * `[PARTY]` companion classes, past class history, and the active class so
 * the Class Discovery Pass always yields grounded candidates when material exists.
 *
 * @param {object|null} [state]
 * @param {{ lorebookEntries?: Array<{ bookName?: string, title?: string, keys?: string[], content?: string }>, partyClasses?: Array<string|object>, existingClasses?: string[], lostClasses?: string[], allowLewdClasses?: boolean }} [context]
 * @param {{ allowLewdClasses?: boolean }} [options]
 * @returns {{ discoverables: Array<{ name: string, condition: string, brief: string }>, hybrids: Array<{ name: string, parents: string[], condition: string, brief: string }> }}
 */
export function buildFallbackClassDiscoveries(state = null, context = {}, options = {}) {
    const allowLewdClasses = options?.allowLewdClasses === true || context?.allowLewdClasses === true;
    const excluded = collectDiscoveryExcludedSet(state, context);
    const discoverables = [];
    const hybrids = [];

    const pushDiscoverable = (name, condition, brief) => {
        if (discoverables.length >= 6) return false;
        const cleanName = cleanStr(name, 80);
        const cleanCondition = cleanStr(condition, 200);
        const cleanBrief = cleanStr(brief, 200);
        if (!cleanName || !cleanCondition) return false;
        if (isExcludedName(excluded, cleanName)) return false;
        if (isLewdDiscoveryCandidate(`${cleanName} ${cleanCondition} ${cleanBrief}`, allowLewdClasses)) return false;
        addExcludedName(excluded, cleanName);
        discoverables.push({
            name: cleanName,
            condition: cleanCondition,
            brief: cleanBrief || `Specialized ${cleanName} calling shaped by the world.`,
        });
        return true;
    };

    const pushHybrid = (name, parents, condition, brief) => {
        if (hybrids.length >= 2) return false;
        const cleanName = cleanStr(name, 80);
        const cleanParents = (Array.isArray(parents) ? parents : []).map(p => cleanStr(p, 80)).filter(Boolean);
        const cleanCondition = cleanStr(condition, 200);
        const cleanBrief = cleanStr(brief, 200);
        if (!cleanName || cleanParents.length < 2 || !cleanCondition) return false;
        if (isExcludedName(excluded, cleanName)) return false;
        if (isLewdDiscoveryCandidate(`${cleanName} ${cleanParents.join(' ')} ${cleanCondition} ${cleanBrief}`, allowLewdClasses)) return false;
        addExcludedName(excluded, cleanName);
        hybrids.push({
            name: cleanName,
            parents: cleanParents.slice(0, 2),
            condition: cleanCondition,
            brief: cleanBrief || `Hybrid synthesis combining ${cleanParents[0]} and ${cleanParents[1]}.`,
        });
        return true;
    };

    // 1. Mine loaded lorebook entries for world-canon classes, orders, and guilds
    const lorebookEntries = Array.isArray(context?.lorebookEntries) ? context.lorebookEntries : [];
    for (const entry of lorebookEntries) {
        if (discoverables.length >= 6) break;
        if (!entry || typeof entry !== 'object') continue;
        const keysText = Array.isArray(entry.keys) ? entry.keys.join(' ') : '';
        const combinedText = `${entry.title || ''} ${keysText} ${entry.content || ''}`;
        if (!LOREBOOK_CLASS_MINING_RE.test(combinedText)) continue;
        if (isLewdDiscoveryCandidate(combinedText, allowLewdClasses)) continue;

        const candidateName = extractLorebookClassName(entry);
        if (!candidateName) continue;
        const condition = extractLorebookCondition(entry, candidateName);
        const briefSource = cleanStr(entry.content, 160);
        const brief = briefSource
            ? (briefSource.length >= 160 ? `${briefSource.slice(0, 157).trimEnd()}...` : briefSource)
            : `World-canon ${candidateName} tradition from ${cleanStr(entry.bookName, 60) || 'lore'}.`;
        pushDiscoverable(candidateName, condition, brief);
    }

    // 2. Mine [PARTY] companion classes into discoverables and active-class hybrids
    const activeName = cleanStr(state?.activeClassName, 80);
    const activeSlug = slugifySkill(activeName, '');
    const partyClasses = normalizePartyClassNames(context?.partyClasses);

    for (const compClass of partyClasses) {
        pushDiscoverable(
            compClass,
            `Train alongside your ${compClass} party companion and study their discipline.`,
            `Adopt the ${compClass} calling shaped through shared companionship.`,
        );
        if (activeName && slugifySkill(compClass, '') !== activeSlug && hybrids.length < 2) {
            const hybridName = cleanStr(`${activeName} ${compClass}`, 80);
            pushHybrid(
                hybridName,
                [activeName, compClass],
                `Fight and drill alongside a ${compClass} ally to fuse ${activeName} and ${compClass} techniques.`,
                `Hybrid style blending ${activeName} mastery with ${compClass} methods.`,
            );
        }
    }

    // 3. Mine past classes in history for potential hybrids
    if (activeName && hybrids.length < 2 && state?.history && typeof state.history === 'object') {
        for (const past of Object.values(state.history)) {
            if (hybrids.length >= 2) break;
            const pastName = cleanStr(past?.name, 80);
            if (!pastName || slugifySkill(pastName, '') === activeSlug) continue;
            const hybridName = cleanStr(`${activeName} ${pastName}`, 80);
            pushHybrid(
                hybridName,
                [activeName, pastName],
                `Unite your prior ${pastName} training with your current ${activeName} discipline in a defining trial.`,
                `Synthesized path combining ${activeName} and ${pastName}.`,
            );
        }
    }

    // 4. Active-class archetype fallback if discoverables or hybrids are still empty
    if (activeName && (!discoverables.length || !hybrids.length)) {
        const archetype = inferFallbackArchetype(activeName, allowLewdClasses);
        const archetypePools = {
            martial: {
                discoverables: [
                    { name: 'Ranger', condition: 'Track a dangerous quarry through the wilds under a seasoned scout.', brief: 'Agile survivalist and sharpshooter of untamed frontiers.' },
                    { name: 'Scholar', condition: 'Study tactical treatises and arcane histories in an archive or academy.', brief: 'Learned strategist turning field lore into decisive edge.' },
                ],
                hybrid: { name: `Spellbound ${activeName}`, secondParent: 'Wizard', condition: `Channel arcane wards into your ${activeName} martial stance during battle.`, brief: `Runic evolution uniting ${activeName} steel with arcane focus.` },
            },
            caster: {
                discoverables: [
                    { name: 'Spellblade', condition: 'Train with a frontline veteran to bind spellcasting directly to steel.', brief: 'Mobile battle-caster weaving runes into swordplay.' },
                    { name: 'Alchemist', condition: 'Brew a volatile restorative or elixir from rare field reagents.', brief: 'Methodical crafter wielding tonics, bombs, and transmutation.' },
                ],
                hybrid: { name: `Runeblade ${activeName}`, secondParent: 'Warrior', condition: `Hold the vanguard while sustaining ${activeName} spellcraft under melee pressure.`, brief: `Frontline fusion of ${activeName} casting and martial resolve.` },
            },
            skirmisher: {
                discoverables: [
                    { name: 'Alchemist', condition: 'Master field concoctions, smoke vials, and toxic remedies.', brief: 'Crafty specialist pairing mobility with alchemical tools.' },
                    { name: 'Duelist', condition: 'Best a renowned fencer or pit champion in single combat.', brief: 'Precise blade-artist thriving on parries and footwork.' },
                ],
                hybrid: { name: `Shadow ${activeName}`, secondParent: 'Rogue', condition: `Combine ${activeName} agility with covert infiltration under lethal stakes.`, brief: `Elusive hybrid blending ${activeName} precision and shadowcraft.` },
            },
            support: {
                discoverables: [
                    { name: 'Paladin', condition: 'Swear a binding vow to defend the vulnerable against overwhelming odds.', brief: 'Armored champion uniting devotion with frontline steel.' },
                    { name: 'Scholar', condition: 'Uncover ancient doctrines or medical texts in a sanctuary library.', brief: 'Insightful sage amplifying allies through lore and foresight.' },
                ],
                hybrid: { name: `Templar ${activeName}`, secondParent: 'Warrior', condition: `Protect companions on the front line without breaking ${activeName} discipline.`, brief: `Steadfast vanguard fusing ${activeName} grace with martial armor.` },
            },
            lewd: {
                discoverables: [
                    { name: 'Courtesan', condition: 'Navigate high-society intrigue and win leverage over an influential patron.', brief: 'Poised socialite turning allure and whisper-craft into power.' },
                    { name: 'Duelist', condition: 'Prove razor-sharp poise and lethal grace in an unarmored contest.', brief: 'Flamboyant blade-dancer commanding attention and tempo.' },
                ],
                hybrid: { name: `Velvet ${activeName}`, secondParent: 'Rogue', condition: `Blend ${activeName} allure with sharp covert opportunism in a tense intrigue.`, brief: `Seductive shadow-hybrid uniting ${activeName} charm with guile.` },
            },
            general: {
                discoverables: [
                    { name: 'Warrior', condition: 'Train in disciplined weapon drills and hold the line in real combat.', brief: 'Stalwart frontline combatant forged through steel and grit.' },
                    { name: 'Mage', condition: 'Study foundational spellcraft under a mentor or arcane tome.', brief: 'Disciplined spellcaster shaping ambient mana into force.' },
                ],
                hybrid: { name: `Runic ${activeName}`, secondParent: 'Mage', condition: `Infuse your ${activeName} craft with elemental or runic channeling.`, brief: `Versatile hybrid weaving arcane sparks into ${activeName} skill.` },
            },
        };
        const pool = archetypePools[archetype] || archetypePools.general;
        if (!discoverables.length) {
            for (const candidate of pool.discoverables) {
                pushDiscoverable(candidate.name, candidate.condition, candidate.brief);
            }
        }
        if (!hybrids.length && pool.hybrid) {
            pushHybrid(
                pool.hybrid.name,
                [activeName, pool.hybrid.secondParent],
                pool.hybrid.condition,
                pool.hybrid.brief,
            );
        }
    }

    const cappedHybrids = hybrids.slice(0, 2);
    const cappedDiscoverables = discoverables.slice(0, Math.min(6, 8 - cappedHybrids.length));
    return {
        discoverables: cappedDiscoverables,
        hybrids: cappedHybrids,
    };
}

function validateDiscoveryOutput(raw, state, context, { allowLewdClasses = false } = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, discoverables: [], hybrids: [], errors: ['Discovery response must be a JSON object.'] };
    }
    if (!Array.isArray(raw.discoverables) && !Array.isArray(raw.hybrids)) {
        return { ok: false, discoverables: [], hybrids: [], errors: ['Missing discoverables and hybrids arrays.'] };
    }

    const excluded = collectDiscoveryExcludedSet(state, context);
    const discoverables = [];
    const hybrids = [];

    for (const item of Array.isArray(raw.discoverables) ? raw.discoverables : []) {
        if (discoverables.length >= 6) break;
        if (!item || typeof item !== 'object') continue;
        const name = sanitizeClassDisplayName(item.name, 80) || cleanStr(item.name, 80);
        const condition = cleanStr(item.condition, 200);
        const brief = cleanStr(item.brief, 200);
        if (!name || !condition) continue;
        if (isExcludedName(excluded, name)) continue;
        if (isLewdDiscoveryCandidate(`${name} ${condition} ${brief}`, allowLewdClasses)) continue;
        addExcludedName(excluded, name);
        discoverables.push({
            name,
            condition,
            brief: brief || `Discoverable ${name} path grounded in the world.`,
        });
    }

    for (const item of Array.isArray(raw.hybrids) ? raw.hybrids : []) {
        if (hybrids.length >= 3) break;
        if (!item || typeof item !== 'object') continue;
        const name = sanitizeClassDisplayName(item.name, 80) || cleanStr(item.name, 80);
        const condition = cleanStr(item.condition, 200);
        const brief = cleanStr(item.brief, 200);
        const parents = Array.isArray(item.parents)
            ? [...new Set(item.parents.map(p => sanitizeClassDisplayName(p, 80) || cleanStr(p, 80)).filter(Boolean))].slice(0, 2)
            : [];
        if (!name || !condition || parents.length < 2) continue;
        if (isExcludedName(excluded, name)) continue;
        if (isLewdDiscoveryCandidate(`${name} ${parents.join(' ')} ${condition} ${brief}`, allowLewdClasses)) continue;
        addExcludedName(excluded, name);
        hybrids.push({
            name,
            parents,
            condition,
            brief: brief || `Potential hybrid combining ${parents[0]} and ${parents[1]}.`,
        });
    }

    const cappedHybrids = hybrids.slice(0, 3);
    const cappedDiscoverables = discoverables.slice(0, Math.min(6, 8 - cappedHybrids.length));

    if (!cappedDiscoverables.length && !cappedHybrids.length) {
        return {
            ok: false,
            discoverables: [],
            hybrids: [],
            errors: ['No valid non-duplicate discoverables or hybrids returned.'],
        };
    }

    return {
        ok: true,
        discoverables: cappedDiscoverables,
        hybrids: cappedHybrids,
        errors: [],
    };
}

/**
 * Scan active lorebooks, party companions, class history, and recent narrative
 * for fitting new Discoverables & Potential Hybrids via the LLM compiler,
 * falling back deterministically to `buildFallbackClassDiscoveries` when offline
 * or if validation fails.
 *
 * @param {object|null} state
 * @param {{ setting?: string, lorebooks?: string, activeLorebooks?: string, characterCards?: string, lorebookEntries?: Array<object>, recentNarrative?: string, partyClasses?: Array<string|object>, existingClasses?: string[], lostClasses?: string[] }} [context]
 * @param {Record<string, any>} [settings]
 * @param {{ signal?: AbortSignal, skipLorebooks?: boolean, skipCharacterCards?: boolean, stCtx?: object, loadWorldInfo?: Function, getWorldInfoNames?: Function, characters?: any[], hydrateCharacterCards?: Function }} [options]
 * @returns {Promise<{ ok: boolean, discoverables: Array<{ name: string, condition: string, brief: string }>, hybrids: Array<{ name: string, parents: string[], condition: string, brief: string }>, fallback: boolean, lorebookBooksUsed: string[], characterCardsUsed: string[], warnings: string[] }>}
 */
export async function discoverClassOptionsWithAgent(state, context = {}, settings = {}, options = {}) {
    const allowLewdClasses = settings?.classSystemAllowLewdClasses === true;
    const systemPrompt = String(settings?.classSystemDiscoveryPrompt || '').trim() || DEFAULT_CLASS_DISCOVERY_PROMPT;
    const partyClassNames = normalizePartyClassNames(context?.partyClasses);

    const explicitLore = cleanMultilineStr(context?.lorebooks || context?.activeLorebooks, 6000);
    let lorebookBooksUsed = [];
    let loadedEntries = Array.isArray(context?.lorebookEntries) ? context.lorebookEntries : [];
    let combinedLorebooks = explicitLore;

    if (settings?.classSystemInjectLorebooks === true && options.skipLorebooks !== true) {
        const loaded = await loadClassCodexLorebooks(settings, {
            queryTerms: [state?.activeClassName, ...partyClassNames, 'class', 'order', 'guild'].filter(Boolean),
            maxChars: 8000,
            stCtx: options.stCtx,
            loadWorldInfo: options.loadWorldInfo,
            getWorldInfoNames: options.getWorldInfoNames,
        });
        if (loaded.loadedBooks?.length) {
            lorebookBooksUsed = loaded.loadedBooks;
        }
        if (Array.isArray(loaded.entries) && loaded.entries.length) {
            loadedEntries = loaded.entries;
        }
        let loreText = loaded.text || '';
        if (loaded.truncated && loadedEntries.length) {
            const hintCatalog = extractClassLorebookHints(loadedEntries, { maxChars: 1500, maxEntries: 14 });
            if (hintCatalog.text) {
                loreText = `## COMPACT LOREBOOK CLASS CATALOG\n${hintCatalog.text}\n\n${loreText}`;
            }
        }
        if (loreText) {
            combinedLorebooks = explicitLore ? `${explicitLore}\n\n${loreText}` : loreText;
        }
    }

    const explicitCharacterCards = cleanMultilineStr(context?.characterCards, 5000);
    let characterCardsUsed = [];
    let combinedCharacterCards = explicitCharacterCards;
    if (settings?.classSystemInjectCharacterCards === true && options.skipCharacterCards !== true) {
        const loadedCards = await loadClassCodexCharacterCards(settings, {
            maxChars: 5000,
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

    const roster = state?.roster && typeof state.roster === 'object' ? state.roster : {};
    const lostClasses = [];
    for (const bucket of ['promotions', 'hybrids', 'discoverables']) {
        for (const item of Array.isArray(roster[bucket]) ? roster[bucket] : []) {
            if (item?.status === 'lost' && item.name) lostClasses.push(item.name);
        }
    }
    for (const extraLost of Array.isArray(context?.lostClasses) ? context.lostClasses : []) {
        const clean = cleanStr(extraLost, 80);
        if (clean) lostClasses.push(clean);
    }

    const pastClasses = state?.history && typeof state.history === 'object'
        ? Object.values(state.history)
            .filter(entry => entry && entry.name && slugifySkill(entry.name, '') !== slugifySkill(state.activeClassName || '', ''))
            .map(entry => ({
                name: entry.name,
                mastery: entry.mastered ? 100 : (Number(entry.mastery) || 0),
                mastered: entry.mastered === true,
            }))
        : [];

    const payload = {
        activeClass: cleanStr(state?.activeClassName, 80),
        mastery: Number(state?.mastery) || 0,
        pastClasses,
        existingRoster: {
            promotions: (Array.isArray(roster.promotions) ? roster.promotions : []).map(i => ({ name: i.name, status: i.status })),
            hybrids: (Array.isArray(roster.hybrids) ? roster.hybrids : []).map(i => ({ name: i.name, status: i.status, parents: i.parents || [] })),
            discoverables: (Array.isArray(roster.discoverables) ? roster.discoverables : []).map(i => ({ name: i.name, status: i.status })),
        },
        lostClasses: [...new Set(lostClasses)],
        partyClasses: partyClassNames,
        allowLewdClasses,
        setting: cleanStr(context?.setting, 1200),
        activeLorebooks: cleanMultilineStr(combinedLorebooks, 8500),
        ...(combinedCharacterCards ? { characterCards: cleanMultilineStr(combinedCharacterCards, 5500) } : {}),
        recentNarrative: cleanStr(context?.recentNarrative, 1500),
    };

    const reqSettings = compilerRequestSettings(settings);
    const warnings = [];
    let lastError = '';

    for (let attempt = 0; attempt <= MAX_COMPILER_RETRIES; attempt += 1) {
        const userPrompt = attempt === 0
            ? `Scan the active lorebooks, party companions, class history, and narrative context to discover fitting new discoverable classes and potential hybrids.\n\nContext:\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``
            : `Your previous JSON had validation errors: ${lastError}\nReturn ONLY a corrected single JSON object matching { "discoverables": [...], "hybrids": [...] }.\n\nContext:\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
        try {
            const raw = await sendStateRequest(reqSettings, systemPrompt, userPrompt, options.signal || null, {
                jsonSchema: CLASS_DISCOVERY_JSON_SCHEMA,
                debugSource: 'Class Discovery',
            });
            const extracted = extractCompilerJson(raw);
            if (!extracted.value) {
                lastError = extracted.error || 'Could not parse JSON.';
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            const validated = validateDiscoveryOutput(extracted.value, state, context, { allowLewdClasses });
            if (!validated.ok) {
                lastError = validated.errors.join(' ');
                warnings.push(`Attempt ${attempt + 1}: ${lastError}`);
                continue;
            }
            return {
                ok: true,
                discoverables: validated.discoverables,
                hybrids: validated.hybrids,
                fallback: false,
                lorebookBooksUsed,
                characterCardsUsed,
                warnings,
            };
        } catch (err) {
            lastError = err?.message || String(err);
            warnings.push(`Attempt ${attempt + 1} failed: ${lastError}`);
            break;
        }
    }

    const fallback = buildFallbackClassDiscoveries(
        state,
        {
            ...context,
            lorebookEntries: loadedEntries,
            partyClasses: partyClassNames,
        },
        { allowLewdClasses },
    );

    return {
        ok: true,
        discoverables: fallback.discoverables,
        hybrids: fallback.hybrids,
        fallback: true,
        lorebookBooksUsed,
        characterCardsUsed,
        warnings,
    };
}

