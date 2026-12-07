/**
 * tactical-combat-agent.js — encounter generation + tactical action agent.
 *
 * The model receives a JSON game state and returns a declarative action list.
 * The pure engine interprets those actions; nothing here mutates the board
 * directly. Every failure path falls back to a deterministic local tactics AI so
 * combat never stalls because a model is offline.
 */

import { sendStateRequest } from '../../../llm-client.js';
import { parseMapArchitectResponse } from '../../../map-architect-parser.js';
import { getActiveChatId } from '../../../state-manager.js';
import { createChatCommitGuard } from '../../state/pass-affinity.js';
import {
    TC_DYNAMIC_MAX,
    TC_DYNAMIC_MIN,
    TC_TERRAIN,
    TC_TERRAIN_CHARS,
    resolveGridDimensions,
    clampInt,
    normalizeArea,
    normalizeCombatPacingPreset,
    normalizeEnemyTier,
    terrainChar,
} from './tactical-combat-constants.js';
import {
    extractJsonObjects,
    getActionCatalog,
    parseActionsResponse,
    sanitizeActionsPayload,
} from './tactical-combat-actions.js';
import {
    normalizeStatusBehavior,
    normalizeWillpowerOutcome,
    normalizeWillpowerResource,
} from './tactical-combat-willpower.js';
import { describeResource, hasUses } from './tactical-combat-resources.js';
import {
    builtinPassiveRecipe,
    describePassiveTrigger,
    isPassiveRecipePending,
    isPassiveRecipeResolved,
    normalizePassiveTrigger,
    PASSIVE_ACTION_LIST,
    PASSIVE_ATTACK_LIST,
    PASSIVE_EVENT_LIST,
    PASSIVE_LIMIT_LIST,
} from './tactical-combat-passives.js';
import { sanitizeEffectTemplate } from './tactical-combat-effect-template.js';
import { classifySkillIntent, normalizeSkillIntent } from './tactical-combat-classifiers.js';
import { fallbackSkills, mergeAgentEncounterPassives } from './tactical-combat-context.js';
import {
    DEFAULT_COMBAT_PASSIVE_RESOLUTION_PROMPT,
    DEFAULT_SKILL_INTENT_PROMPT,
    DEFAULT_TACTICAL_COMBAT_AGENT_PROMPT,
    DEFAULT_TACTICAL_ENCOUNTER_SYSTEM_PROMPT,
    DEFAULT_TACTICAL_SPECIAL_RESOLUTION_PROMPT,
    DEFAULT_TRANSFORMATION_LOADOUT_PROMPT,
} from './tactical-combat-prompts.js';
import {
    DEFAULT_TRADITIONAL_COMBAT_AGENT_PROMPT,
    DEFAULT_TRADITIONAL_ENCOUNTER_SYSTEM_PROMPT,
    DEFAULT_TRADITIONAL_SPECIAL_RESOLUTION_PROMPT,
} from '../traditional-combat/traditional-combat-prompts.js';
import { buildTraditionalAgentGameState } from '../traditional-combat/traditional-combat-engine.js';
import {
    applyAction,
    applySpecialEffects,
    buildAgentGameState,
    chebyshev,
    cellKey,
    computeReachableCells,
    declareBossTelegraph,
    getAreaTargets,
    getTerrain,
    hasFrontlineScreen,
    hasLineOfSight,
    interpretActions,
    isBossOutnumbered,
    livingUnits,
    normalizeSkillList,
    prepareSpecialAction,
    resolveEffectTemplate,
} from './tactical-combat-engine.js';
import {
    findSkillRegistryEntry,
    getSkillRegistry,
    registryEntryToDefinition,
    rememberPassiveResolution,
    rememberSpecialResolution,
} from '../skill-registry/skill-registry.js';
import { markSkillRegistryDirty, persistSkillRegistry } from '../skill-registry/skill-registry-store.js';
const MAX_CORRECTION_ATTEMPTS = 2;
const MAX_SPECIAL_RESOLUTIONS_PER_TURN = 2;

function maxSpecialResolutionsFor(settings, mode = 'tactical') {
    const configured = Number(mode === 'traditional'
        ? settings?.traditionalCombatMaxSpecialResolutions
        : settings?.tacticalCombatMaxSpecialResolutions);
    if (!Number.isFinite(configured)) return MAX_SPECIAL_RESOLUTIONS_PER_TURN;
    return Math.max(0, Math.min(4, Math.round(configured)));
}

function hasDeterministicSpecialRecipe(settings, source) {
    if (!source) return false;
    if (Array.isArray(source.effectTemplate) && source.effectTemplate.length) return true;
    const entry = findSkillRegistryEntry(settings, source.name);
    return !!entry?.mechanics?.effectTemplate?.length;
}

/**
 * Reasoning models often emit prose/thinking before the JSON payload. Prefer the
 * first parsed object containing the expected key, then fall back to the normal
 * first-object parser.
 * @param {string} text
 * @param {string} key
 * @returns {{ value: any, error: string|null }}
 */
function parseTacticalResponse(text, key) {
    // Presence, not truthiness: a valid `effects: []` (a flavour-only passive)
    // must not be mistaken for a missing key.
    const hasKey = value => value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key);
    const first = parseMapArchitectResponse(text);
    if (first.value && (Array.isArray(first.value) || hasKey(first.value))) return first;
    for (const value of extractJsonObjects(text)) {
        if (hasKey(value)) return { value, error: null };
    }
    return first;
}

function numberOr(value, fallback, min, max) {
    if (value == null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return clampInt(n, min, max);
}

export function tacticalRequestSettings(settings) {
    return {
        connectionSource: settings?.tacticalCombatConnectionSource || 'default',
        connectionProfileId: settings?.tacticalCombatConnectionProfileId || '',
        completionPresetId: settings?.tacticalCombatCompletionPresetId || '',
        ollamaUrl: settings?.tacticalCombatOllamaUrl || 'http://localhost:11434',
        ollamaModel: settings?.tacticalCombatOllamaModel || '',
        openaiUrl: settings?.tacticalCombatOpenaiUrl || '',
        openaiKey: settings?.tacticalCombatOpenaiKey || '',
        openaiModel: settings?.tacticalCombatOpenaiModel || '',
        maxTokens: Math.max(1000, Number(settings?.tacticalCombatMaxTokens) || 6000),
        debugMode: !!settings?.debugMode,
    };
}

/**
 * Connection settings for the traditional turn-based agent.
 * @param {Record<string, any>} settings
 * @returns {object}
 */
export function traditionalRequestSettings(settings) {
    return {
        connectionSource: settings?.traditionalCombatConnectionSource || 'default',
        connectionProfileId: settings?.traditionalCombatConnectionProfileId || '',
        completionPresetId: settings?.traditionalCombatCompletionPresetId || '',
        ollamaUrl: settings?.traditionalCombatOllamaUrl || 'http://localhost:11434',
        ollamaModel: settings?.traditionalCombatOllamaModel || '',
        openaiUrl: settings?.traditionalCombatOpenaiUrl || '',
        openaiKey: settings?.traditionalCombatOpenaiKey || '',
        openaiModel: settings?.traditionalCombatOpenaiModel || '',
        maxTokens: Math.max(1000, Number(settings?.traditionalCombatMaxTokens) || 6000),
        debugMode: !!settings?.debugMode,
    };
}

function requestSettingsFor(settings, mode) {
    return mode === 'traditional' ? traditionalRequestSettings(settings) : tacticalRequestSettings(settings);
}

function compactUnitForContext(unit) {
    return {
        name: unit.name,
        classLabel: unit.classLabel || '',
        side: unit.side,
        tier: unit.tier || '',
        isBoss: !!unit.isBoss,
        row: unit.row || 'front',
        hp: unit.hp,
        maxHp: unit.maxHp,
        willpower: unit.willpower,
        maxWillpower: unit.maxWillpower,
        willpowerSave: unit.willpowerSave ?? 0,
        ac: unit.ac,
        saves: unit.saves || undefined,
        resistances: Array.isArray(unit.resistances) && unit.resistances.length ? unit.resistances : undefined,
        vulnerabilities: Array.isArray(unit.vulnerabilities) && unit.vulnerabilities.length ? unit.vulnerabilities : undefined,
        immunities: Array.isArray(unit.immunities) && unit.immunities.length ? unit.immunities : undefined,
        attackBonus: unit.attackBonus,
        apr: unit.apr || undefined,
        weaponName: unit.weaponName || undefined,
        attackRange: unit.attackRange,
        damage: unit.damage,
        damageType: unit.damageType || undefined,
        attackResource: unit.attackResource || 'hp',
        willpowerDamage: unit.willpowerDamage || '',
        attackWillpowerOutcome: unit.attackWillpowerOutcome || 'defeat',
        initiativeBonus: unit.initiativeBonus,
        skills: (unit.skills || []).filter(skill => !skill.passive && !skill.noncombat).map(skill => ({
            name: skill.name,
            kind: skill.kind,
            intent: skill.intent || skill.kind,
            utility: skill.utility === true,
            resource: skill.resource || 'hp',
            range: skill.range,
            area: normalizeArea(skill.area ?? skill.aoe),
            damage: skill.damage,
            damageType: skill.damageType || '',
            save: skill.save || '',
            willpowerDamage: skill.willpowerDamage || '',
            willpowerOutcome: skill.willpowerOutcome || 'defeat',
            heal: skill.heal,
            maxUses: skill.maxUses,
            bonusAction: !!skill.bonusAction,
            description: skill.description || '',
            effectTemplate: Array.isArray(skill.effectTemplate) ? skill.effectTemplate : undefined,
        })),
        passives: (unit.skills || []).filter(skill => skill.passive && !skill.noncombat).map(skill => ({
            name: skill.name,
            description: skill.description || '',
            trigger: describePassiveTrigger(skill.trigger),
            resolved: Array.isArray(skill.effectTemplate) && skill.effectTemplate.length > 0,
        })),
        items: (unit.items || []).map(item => ({
            name: item.name,
            kind: item.kind,
            resource: item.resource || 'hp',
            target: item.target || 'ally',
            amount: item.amount || '',
            maxUses: item.maxUses,
            description: item.description || '',
        })),
        inventory: (unit.inventory || []).slice(0, 24).map(entry => ({
            name: entry.name,
            description: entry.description || '',
            section: entry.section || '',
            equipped: !!entry.equipped,
            rarity: entry.rarity || '',
            quantity: entry.quantity || 1,
        })),
        notes: unit.notes || '',
    };
}

/**
 * Compact registry entry for the encounter architect. Keeps prompts small and
 * gives the architect a stable, authoritative skill vocabulary.
 * @param {object} entry
 */
function compactRegistrySkill(entry) {
    return {
        name: entry.name,
        type: entry.type,
        brief: String(entry.brief || '').slice(0, 240),
        effect: String(entry.effectSummary || '').slice(0, 240),
        kind: entry.mechanics?.kind || 'special',
        intent: entry.intent || (entry.mechanics?.noncombat ? 'noncombat' : entry.mechanics?.passive ? 'passive' : entry.mechanics?.utility ? 'utility' : entry.mechanics?.kind) || 'special',
        utility: entry.mechanics?.utility === true,
        noncombat: entry.mechanics?.noncombat === true || entry.noncombat === true,
        passive: entry.mechanics?.passive === true,
        trigger: entry.mechanics?.passive ? describePassiveTrigger(entry.mechanics.trigger) : '',
        tags: Array.isArray(entry.tags) ? entry.tags.slice(0, 8) : [],
        owners: Array.isArray(entry.owners) ? entry.owners.slice(0, 6).map(owner => owner.name) : [],
    };
}

function compactRegistryClass(cls) {
    return {
        name: cls.name,
        brief: String(cls.brief || '').slice(0, 200),
        skills: Array.isArray(cls.skillIds) ? cls.skillIds.slice(0, 20) : [],
    };
}

function compactRegistryRace(race) {
    return {
        name: race.name,
        brief: String(race.brief || '').slice(0, 140),
        traits: race.traits?.summary || '',
        weaknesses: Array.isArray(race.traits?.weaknesses) ? race.traits.weaknesses.slice(0, 4) : [],
        innateSkills: (race.innateSkills || []).map(s => s?.name).filter(Boolean).slice(0, 4),
        awakenedSkill: race.awakened?.skill?.name || '',
    };
}

function compactRegistryForm(form) {
    return {
        id: form.id,
        name: form.name,
        replaceSkills: form.replaceSkills === true,
        brief: String(form.brief || '').slice(0, 140),
        skills: (form.skills || []).map(s => s?.name).filter(Boolean).slice(0, 4),
    };
}

/**
 * Context JSON for the Encounter Architect.
 * @param {object} context
 * @param {Record<string, any>} settings
 * @param {{ mode?: 'tactical'|'traditional' }} [options]
 * @returns {object}
 */
export function buildEncounterRequestPayload(context, settings, options = {}) {
    const mode = options.mode === 'traditional' ? 'traditional' : 'tactical';
    const knownEnemyCount = (context?.enemies?.length && !context?.freshStart)
        ? context.enemies.length
        : (context?.enemyNames?.length || context?.sceneCreatures?.length || 3);
    const unitCount = (context?.playerUnits?.length || 1) + (context?.allies?.length || 0) + knownEnemyCount;
    const registry = context?.skillRegistry || getSkillRegistry(settings);
    const knownSkills = Object.values(registry.skills || {})
        .filter(entry => (entry.status === 'resolved' || entry.status === 'confirmed')
            && entry.intent !== 'noncombat'
            && entry.noncombat !== true
            && entry.mechanics?.noncombat !== true)
        .sort((a, b) => Number(b.lastSeenAt || 0) - Number(a.lastSeenAt || 0))
        .slice(0, 32)
        .map(compactRegistrySkill);
    const knownClasses = Object.values(registry.classes || {})
        .slice(0, 10)
        .map(compactRegistryClass);
    const knownRaces = Object.values(registry.races || {})
        .filter(r => r?.name && (r.compiled || r.innateSkills?.length))
        .slice(0, 12)
        .map(compactRegistryRace);
    const knownForms = Object.values(registry.forms || {})
        .filter(f => f?.name && (f.compiled || f.skills?.length))
        .slice(0, 10)
        .map(compactRegistryForm);
    const partyLevels = (context?.playerUnits || []).map(u => Math.max(1, Number(u?.level) || 1));
    const avgPartyLevel = partyLevels.length
        ? Math.max(1, Math.round(partyLevels.reduce((s, n) => s + n, 0) / partyLevels.length))
        : 1;
    const knownProfiles = Array.isArray(context?.knownProfiles) ? context.knownProfiles.slice(0, 8) : [];
    const sceneCreatures = Array.isArray(context?.sceneCreatures) ? context.sceneCreatures.slice(0, 8) : [];
    const pacingPreset = normalizeCombatPacingPreset(context?.pacingPreset ?? settings?.combatPacingPreset);
    const rosterLocked = Boolean(
        context?.rosterLocked === true
        || (context?.existingCombat && Array.isArray(context?.enemies) && context.enemies.length > 0 && !context?.freshStart),
    );
    const payload = {
        mode,
        request: mode === 'traditional'
            ? 'Design one turn-based encounter that fits the current scene and the player declaration below.'
            : 'Design one tactical encounter that fits the current scene and the player declaration below.',
        playerDeclaration: String(context?.playerDeclaration || '').slice(0, 1200),
        enemyNames: Array.isArray(context?.enemyNames) ? context.enemyNames.slice(0, 8) : [],
        rosterLocked,
        engagementRange: String(context?.engagementRange || '').toLowerCase(),
        freshStart: context?.freshStart === true,
        avgPartyLevel,
        pacingPreset,
        party: (context?.playerUnits || []).map(compactUnitForContext),
        nonPartyAllies: (context?.allies || []).map(compactUnitForContext),
        existingCombat: (context?.enemies || []).map(compactUnitForContext),
        combatState: String(context?.combatState || 'absent'),
        location: context?.location || '',
        sceneExcerpt: String(context?.sceneExcerpt || '').slice(0, 3500),
        partySummary: context?.summary?.party || [],
        ...(knownProfiles.length ? { knownProfiles } : {}),
        ...(sceneCreatures.length ? { sceneCreatures } : {}),
        ...(knownSkills.length ? { knownSkills } : {}),
        ...(knownClasses.length ? { knownClasses } : {}),
        ...(knownRaces.length ? { knownRaces } : {}),
        ...(knownForms.length ? { knownForms } : {}),
        rules: {
            enemyCount: '1-8 (exact present count only — solo 3v1 bosses and 1v1 duels are valid; NEVER pad established fights with extra enemies)',
            rosterFidelity: 'If rosterLocked is true, or existingCombat / enemyNames / sceneCreatures establishes exact combatants, match that exact count and those exact identities.',
            balancePhilosophy: 'Hybrid: use world-consistent 5-tier stats (Minion -> Legendary) for named/established threats and bosses; apply light party-level tuning only for generic unestablished skirmishes.',
            willpower: 'Willpower is a morale pool, normally the configured % of max HP (cap 200). Use resource "willpower"/"both" only for fear, morale, seduction, psychic-break, sleep, or domination. Standard Fort/Ref/Will spells use "save" with resource "hp". maxWillpower 0 means immune.',
            willpowerMaxPercent: Number(settings?.tacticalCombatWillpowerMaxPercent) || 30,
        },
    };
    if (mode === 'traditional') {
        payload.rules.grid = 'none';
        payload.rules.terrain = 'none';
        payload.rules.movement = 'none';
        payload.rules.rows = 'Assign melee enemies row:"front" and ranged/casters row:"back". Living Front Row screens Back Row from melee.';
        payload.rules.area = 'Optional area template supported in theater mode (radius 1 = cleave/up to 3 in row, radius 2 = full row, radius 3+/self = full side).';
        payload.rules.targeting = 'Front Row screens Back Row from melee attacks. Ranged attacks, spells, and AoE bypass row screening.';
        return payload;
    }
    payload.rules.area = 'Optional skill area template: {"shape":"burst","radius":1-6,"origin":"target"|"self","friendlyFire":false}. Radius uses grid cells (radius 1 = 3x3). Use origin "self" for auras centered on the caster. Hostile areas exclude allies unless friendlyFire is true.';
    const grid = resolveGridDimensions(settings, unitCount);
    payload.requestedGrid = {
        mode: grid.mode,
        rows: grid.rows,
        cols: grid.cols,
        note: grid.mode === 'dynamic' ? `Choose rows/cols between ${TC_DYNAMIC_MIN} and ${TC_DYNAMIC_MAX}.` : 'Use the configured grid dimensions.',
    };
    payload.terrainLegend = Object.fromEntries(
        Object.entries(TC_TERRAIN_CHARS).map(([char, id]) => [char, TC_TERRAIN[id].label]),
    );
    payload.rules.keepSpawnLanesClear = 'Left two columns are the player side; right two columns are the enemy side.';
    return payload;
}

/**
 * @param {object} context
 * @param {Record<string, any>} settings
 * @param {{ mode?: 'tactical'|'traditional' }} [options]
 * @returns {string}
 */
export function buildEncounterUserPrompt(context, settings, options = {}) {
    const payload = buildEncounterRequestPayload(context, settings, options);
    return `## ENCOUNTER REQUEST\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n\nReturn exactly one JSON encounter object. No prose, no markdown fences.`;
}

/**
 * Apply a stored registry definition to an architect-authored skill. Resolved
 * specials are authoritative so the same named ability cannot silently change
 * between encounters; ordinary skills only receive missing metadata.
 * @param {object} skill
 * @param {object|null} registry
 * @returns {object}
 */
function applyRegistryDefinitionToSkill(skill, registry) {
    if (!skill || !registry) return skill;
    const entry = findSkillRegistryEntry(registry, skill.name);
    if (!entry) return skill;
    const definition = registryEntryToDefinition(entry);
    if (!definition) return skill;
    // Carry the stable registry id onto the skill so a recipe compiled for an
    // agent-authored enemy still matches after the enemy is renamed/suffixed
    // ("Goblin Archer" -> "Goblin Archer (elite)").
    if ((skill.passive === true || definition.passive === true) && !skill.registryId && entry.id) {
        skill.registryId = entry.id;
    }
    const definitionIntent = normalizeSkillIntent(definition.intent);
    const incomingIntent = normalizeSkillIntent(skill.intent);
    const protectedIntent = skill.passive === true
        || skill.utility === true
        || skill.noncombat === true
        || ['passive', 'utility', 'noncombat'].includes(incomingIntent);
    if (definition.passive === true && !skill.noncombat) {
        skill.passive = true;
        skill.trigger = normalizePassiveTrigger(definition.trigger);
        skill.unlimited = true;
        skill.maxUses = 0;
        skill.uses = 0;
        skill.kind = 'special';
        skill.intent = 'passive';
        skill.damage = '';
        skill.heal = '';
        skill.willpowerDamage = '';
        if (definition.effectTemplate?.length && !skill.effectTemplate?.length) {
            skill.effectTemplate = definition.effectTemplate;
        }
        return skill;
    }
    if (definition.utility === true || definitionIntent === 'utility') {
        skill.kind = 'special';
        skill.intent = 'utility';
        skill.utility = true;
        skill.damage = '';
        skill.heal = '';
        skill.willpowerDamage = '';
        if (definition.effectTemplate?.length && !skill.effectTemplate?.length) {
            skill.effectTemplate = definition.effectTemplate;
        }
        return skill;
    }
    if (definition.noncombat === true || definitionIntent === 'noncombat') {
        skill.kind = 'special';
        skill.intent = 'noncombat';
        skill.noncombat = true;
        skill.utility = false;
        skill.damage = '';
        skill.heal = '';
        skill.willpowerDamage = '';
        return skill;
    }
    if (protectedIntent) {
        if (definition.effectTemplate?.length && !skill.effectTemplate?.length) {
            skill.effectTemplate = definition.effectTemplate;
        }
        return skill;
    }
    if (definition.effectTemplate?.length && !skill.effectTemplate?.length) {
        skill.effectTemplate = definition.effectTemplate;
    }
    if ((entry.status === 'resolved' || entry.status === 'confirmed' || entry.locked)
        && definition.kind === 'special') {
        skill.kind = 'special';
        skill.intent = 'special';
        if (definition.effectTemplate?.length) skill.effectTemplate = definition.effectTemplate;
        if (definition.resource) skill.resource = definition.resource;
        if (definition.save) skill.save = definition.save;
        if (definition.willpowerDamage) skill.willpowerDamage = definition.willpowerDamage;
        if (definition.willpowerOutcome) skill.willpowerOutcome = definition.willpowerOutcome;
        if (definition.range != null && !skill.range) skill.range = definition.range;
        if (definition.area && !skill.area) skill.area = definition.area;
        if (!skill.description && definition.description) skill.description = definition.description;
        return skill;
    }
    if (definition.kind && !skill.kind) skill.kind = definition.kind;
    if (!skill.damage && definition.damage) skill.damage = definition.damage;
    if (!skill.heal && definition.heal) skill.heal = definition.heal;
    if (!skill.save && definition.save) skill.save = definition.save;
    if (!skill.area && definition.area) skill.area = definition.area;
    if (definition.effectTemplate?.length && !skill.effectTemplate?.length) {
        skill.effectTemplate = definition.effectTemplate;
    }
    return skill;
}

function normalizeStringList(raw) {
    if (!Array.isArray(raw)) return [];
    return [...new Set(raw.map(item => String(item || '').trim().toLowerCase()).filter(Boolean))].slice(0, 12);
}

/**
 * Validate and normalize an agent-authored encounter.
 * @param {any} value
 * @param {{ grid?: { rows: number, cols: number }, skillRegistry?: object }} [options]
 * @returns {{ ok: boolean, encounter?: object, errors: string[] }}
 */
export function normalizeEncounterPayload(value, options = {}) {
    const errors = [];
    let payload = value;
    if (payload && !Array.isArray(payload) && payload.encounter && typeof payload.encounter === 'object') {
        payload = payload.encounter;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, errors: ['The response is not a JSON object.'] };
    }

    const title = String(payload.title || '').trim().slice(0, 140);
    const description = String(payload.description || '').trim().slice(0, 4000);
    if (!title) errors.push('title is required.');

    const themeRaw = String(payload.terrainTheme || '').toLowerCase();
    const terrainTheme = ['dungeon', 'forest', 'cave', 'city', 'interior', 'plain'].includes(themeRaw)
        ? themeRaw
        : '';
    const rangeRaw = String(payload.engagementRange || '').toLowerCase();
    const engagementRange = ['close', 'medium', 'far'].includes(rangeRaw) ? rangeRaw : '';

    let grid = null;
    if (payload.grid && typeof payload.grid === 'object') {
        const rows = numberOr(payload.grid.rows, 0, TC_DYNAMIC_MIN, TC_DYNAMIC_MAX);
        const cols = numberOr(payload.grid.cols, 0, TC_DYNAMIC_MIN, TC_DYNAMIC_MAX);
        if (rows && cols) grid = { rows, cols };
    }
    if (grid && options.grid && (grid.rows !== options.grid.rows || grid.cols !== options.grid.cols)) {
        // The configured (or resolved) grid wins for fixed sizes.
        grid = null;
    }

    let terrain = null;
    if (Array.isArray(payload.terrain)) {
        const rows = payload.terrain.map(row => Array.isArray(row) ? row.join('') : String(row || ''));
        if (rows.length && rows.every(row => row.length === rows[0].length)) terrain = rows;
        else errors.push('terrain rows must all have the same width.');
    }

    const rawEnemies = Array.isArray(payload.enemies) ? payload.enemies : [];
    if (!rawEnemies.length) errors.push('At least one enemy is required.');
    const enemies = [];
    for (let index = 0; index < rawEnemies.slice(0, 8).length; index += 1) {
        const raw = rawEnemies[index];
        if (!raw || typeof raw !== 'object') {
            errors.push(`enemies[${index}] must be an object.`);
            continue;
        }
        const name = String(raw.name || '').trim();
        if (!name) {
            errors.push(`enemies[${index}].name is required.`);
            continue;
        }
        const maxHp = numberOr(raw.maxHp ?? raw.hp, 12, 1, 999);
        const attackRange = numberOr(raw.attackRange, 1, 1, 24);
        const skills = Array.isArray(raw.skills)
            ? raw.skills.filter(skill => skill && typeof skill === 'object').slice(0, 6).map((skill, skillIndex) => {
                const normalizedArea = normalizeArea(skill.area ?? skill.aoe);
                const target = String(skill.target || '').toLowerCase();
                const skillName = String(skill.name || `Ability ${skillIndex + 1}`).slice(0, 80);
                const skillDescription = String(skill.description || '').slice(0, 400);
                const intentInfo = classifySkillIntent(skillName, skillDescription, { type: 'ability' });
                const intent = normalizeSkillIntent(skill.intent) || intentInfo.intent;
                const passive = skill.passive === true || intent === 'passive';
                const utility = skill.utility === true || intent === 'utility' || intent === 'unknown';
                const noncombat = skill.noncombat === true || intent === 'noncombat';
                const kindRaw = String(skill.kind || '').toLowerCase();
                let kind;
                if (passive || utility || noncombat) kind = 'special';
                else if (['attack', 'heal', 'buff', 'special'].includes(kindRaw)) kind = kindRaw;
                else if (skill.damage || skill.willpowerDamage || skill.willDamage) kind = 'attack';
                else if (skill.heal) kind = 'heal';
                else if (skill.acBonus || skill.attackBonus || skill.rounds) kind = 'buff';
                else kind = 'special';
                const blockedDamage = passive || utility || noncombat;
                const normalized = {
                    id: String(skill.id || `skill-${index}-${skillIndex}`).slice(0, 60),
                    name: skillName,
                    description: skillDescription,
                    kind,
                    intent: intent || kind,
                    intentSource: String(skill.intentSource || 'architect').slice(0, 20),
                    resource: normalizeWillpowerResource(skill.resource ?? skill.targetResource, 'hp'),
                    target: ['enemy', 'ally', 'self', 'any'].includes(target) ? target : undefined,
                    range: numberOr(skill.range, normalizedArea && normalizedArea.origin === 'target' ? 6 : 1, 0, 24),
                    area: normalizedArea,
                    damage: blockedDamage ? '' : String(skill.damage || '').slice(0, 40),
                    damageType: String(skill.damageType || '').trim().toLowerCase().slice(0, 24),
                    willpowerDamage: blockedDamage ? '' : String(skill.willpowerDamage ?? skill.willDamage ?? '').slice(0, 40),
                    willpowerOutcome: normalizeWillpowerOutcome(skill.willpowerOutcome ?? skill.willOutcome, 'defeat'),
                    heal: blockedDamage ? '' : String(skill.heal || '').slice(0, 40),
                    acBonus: numberOr(skill.acBonus, 0, 0, 10),
                    attackBonus: numberOr(skill.attackBonus, 0, -5, 10),
                    bonusAction: !!skill.bonusAction,
                    rounds: numberOr(skill.rounds, 2, 1, 10),
                    maxUses: passive ? 0 : numberOr(skill.maxUses ?? skill.uses, 1, 1, 99),
                    unlimited: passive || skill.unlimited === true,
                    utility,
                    noncombat,
                    passive,
                    trigger: passive ? normalizePassiveTrigger(skill.trigger) : null,
                    save: String(skill.save || '').toLowerCase().slice(0, 12),
                    saveDC: skill.saveDC == null ? null : numberOr(skill.saveDC, 13, 1, 40),
                    saveEffect: String(skill.saveEffect || '').toLowerCase().slice(0, 16),
                    telegraphed: skill.telegraphed === true,
                    spell: skill.spell === true,
                    effectTemplate: Array.isArray(skill.effectTemplate)
                        ? skill.effectTemplate.filter(entry => entry && typeof entry === 'object').slice(0, 16)
                        : undefined,
                };
                return applyRegistryDefinitionToSkill(normalized, options.skillRegistry);
            })
            : [];
        for (const skill of skills) {
            if (skill.resource === 'both' && !skill.willpowerDamage) {
                errors.push(`enemies[${index}].skills "${skill.name}" uses resource "both" but is missing willpowerDamage.`);
            }
        }
        const rawSaves = raw.saves && typeof raw.saves === 'object' ? raw.saves : null;
        const saves = rawSaves ? {
            fort: numberOr(rawSaves.fort, 0, -10, 30),
            ref: numberOr(rawSaves.ref, 0, -10, 30),
            will: numberOr(rawSaves.will ?? raw.willpowerSave ?? raw.willSave, 0, -10, 30),
        } : undefined;
        const tier = normalizeEnemyTier(raw.tier) || undefined;
        const isBoss = raw.isBoss === true || tier === 'boss' || tier === 'legendary';
        const rowRaw = String(raw.row || '').toLowerCase();
        const row = rowRaw === 'front' || rowRaw === 'back' ? rowRaw : undefined;
        const apr = raw.apr == null ? undefined : numberOr(raw.apr, 1, 1, 3);
        const attacks = Array.isArray(raw.attacks)
            ? raw.attacks
                .filter(entry => entry && typeof entry === 'object')
                .slice(0, 3)
                .map((entry, idx) => ({
                    bonus: numberOr(entry.bonus, numberOr(raw.attackBonus, 3, -5, 30), -10, 30),
                    damage: String(entry.damage || raw.damage || '1d6').slice(0, 40),
                    damageType: String(entry.damageType || raw.damageType || '').trim().toLowerCase().slice(0, 24),
                    label: String(entry.label || (idx === 0 ? (raw.weaponName || 'Primary') : `Attack ${idx + 1}`)).slice(0, 40),
                    offhand: entry.offhand === true,
                }))
            : undefined;
        enemies.push({
            name: name.slice(0, 80),
            classLabel: String(raw.classLabel || raw.className || '').slice(0, 80),
            side: 'enemy',
            tier,
            isBoss,
            row,
            maxHp,
            hp: maxHp,
            maxWillpower: raw.maxWillpower == null ? undefined : numberOr(raw.maxWillpower, 0, 0, 250),
            willpower: raw.willpower == null ? undefined : numberOr(raw.willpower, 0, 0, 250),
            willpowerSave: raw.willpowerSave == null
                ? (raw.willSave == null ? (saves ? saves.will : undefined) : numberOr(raw.willSave, 0, -10, 30))
                : numberOr(raw.willpowerSave, 0, -10, 30),
            saves,
            resistances: normalizeStringList(raw.resistances),
            vulnerabilities: normalizeStringList(raw.vulnerabilities),
            immunities: normalizeStringList(raw.immunities),
            ac: numberOr(raw.ac, 13, 1, 40),
            attackBonus: numberOr(raw.attackBonus, 3, -5, 30),
            apr,
            attacks,
            weaponName: String(raw.weaponName || '').trim().slice(0, 60),
            spellAttackBonus: raw.spellAttackBonus == null ? undefined : numberOr(raw.spellAttackBonus, raw.attackBonus ?? 3, -5, 30),
            spellSaveDC: raw.spellSaveDC == null ? undefined : numberOr(raw.spellSaveDC, 13, 1, 40),
            attackRange,
            damage: String(raw.damage || '1d6').slice(0, 40),
            damageType: String(raw.damageType || '').trim().toLowerCase().slice(0, 24),
            attackResource: normalizeWillpowerResource(raw.attackResource, 'hp'),
            willpowerDamage: String(raw.willpowerDamage ?? raw.willDamage ?? '').slice(0, 40),
            attackWillpowerOutcome: normalizeWillpowerOutcome(raw.attackWillpowerOutcome ?? raw.willpowerOutcome, 'defeat'),
            initiativeBonus: numberOr(raw.initiativeBonus, 0, -10, 20),
            skills,
            notes: String(raw.notes || '').slice(0, 500),
            source: 'agent',
        });
    }

    if (errors.length) return { ok: false, errors };
    return {
        ok: true,
        encounter: {
            title,
            description,
            terrainTheme: terrainTheme || 'dungeon',
            engagementRange,
            grid,
            terrain,
            enemies,
        },
        errors: [],
    };
}

export function namedEnemyMismatch(encounter, context) {
    const requested = Array.isArray(context?.enemyNames)
        ? context.enemyNames.map(name => String(name || '').trim().toLowerCase()).filter(Boolean)
        : [];
    if (!requested.length) return '';
    const allowed = new Set();
    for (const name of requested) {
        allowed.add(name);
        allowed.add(name.split(/\s+/)[0]);
    }
    const enemies = Array.isArray(encounter?.enemies) ? encounter.enemies : [];
    if (!enemies.length) return '';
    const bad = enemies.find(enemy => {
        const name = String(enemy?.name || '').toLowerCase();
        return ![...allowed].some(type => name.includes(type));
    });
    return bad ? `The encounter must use the named enemy type(s): ${context.enemyNames.join(', ')}. "${bad.name}" does not match.` : '';
}

function getLockedRosterNames(context) {
    if (!context || typeof context !== 'object') return [];
    if (context.rosterLocked === true && Array.isArray(context.enemyNames) && context.enemyNames.length) {
        return context.enemyNames.map(n => String(n || '').trim()).filter(Boolean);
    }
    if (context.existingCombat && !context.freshStart && Array.isArray(context.enemies) && context.enemies.length) {
        return context.enemies.map(u => String(u?.name || '').trim()).filter(Boolean);
    }
    if (context.rosterLocked === true && Array.isArray(context.sceneCreatures) && context.sceneCreatures.length) {
        return context.sceneCreatures.map(c => String(typeof c === 'string' ? c : c?.name || '').trim()).filter(Boolean);
    }
    return [];
}

/**
 * Enforce strict roster fidelity ("No Phantom Spawns"):
 * - Always checks `namedEnemyMismatch` for type/identity alignment.
 * - Whenever the roster is locked (explicit `rosterLocked`, active `[COMBAT]`,
 *   or locked scene creatures), enforces exact enemy headcount so the Architect
 *   cannot pad a 3v1 solo boss or 1v1 duel with invented extra enemies.
 * @param {object} encounter
 * @param {object} context
 * @returns {string} error message, or '' when valid
 */
export function validateEncounterRoster(encounter, context) {
    const nameError = namedEnemyMismatch(encounter, context);
    if (nameError) return nameError;
    const lockedNames = getLockedRosterNames(context);
    if (!lockedNames.length) return '';
    const enemies = Array.isArray(encounter?.enemies) ? encounter.enemies : [];
    if (enemies.length !== lockedNames.length) {
        return `Roster is locked to exactly ${lockedNames.length} enemy combatant${lockedNames.length === 1 ? '' : 's'} (${lockedNames.join(', ')}), but the response returned ${enemies.length}. Do NOT invent extra enemies or drop established combatants.`;
    }
    return '';
}

function trimEncounterToLockedRoster(encounter, context) {
    const lockedNames = getLockedRosterNames(context);
    if (!lockedNames.length || !Array.isArray(encounter?.enemies)) return null;
    if (encounter.enemies.length <= lockedNames.length) return null;
    const matched = [];
    const used = new Set();
    for (const wanted of lockedNames) {
        const lower = wanted.toLowerCase();
        const firstToken = lower.split(/\s+/)[0];
        let idx = encounter.enemies.findIndex((e, i) => !used.has(i) && String(e?.name || '').toLowerCase().includes(lower));
        if (idx < 0 && firstToken) {
            idx = encounter.enemies.findIndex((e, i) => !used.has(i) && String(e?.name || '').toLowerCase().includes(firstToken));
        }
        if (idx < 0) return null;
        used.add(idx);
        matched.push(encounter.enemies[idx]);
    }
    return matched.length === lockedNames.length ? { ...encounter, enemies: matched } : null;
}

const ENCOUNTER_JSON_SCHEMA = {
    name: 'tactical_encounter',
    description: 'A tactical encounter with terrain and enemies.',
    strict: false,
    value: {
        type: 'object',
        properties: {
            title: { type: 'string' },
            description: { type: 'string' },
            terrainTheme: { type: 'string', enum: ['dungeon', 'forest', 'cave', 'city', 'interior', 'plain'] },
            engagementRange: { type: 'string', enum: ['close', 'medium', 'far'] },
            grid: {
                type: 'object',
                properties: { rows: { type: 'integer' }, cols: { type: 'integer' } },
            },
            terrain: { type: 'array', items: { type: 'string' } },
            enemies: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        name: { type: 'string' },
                        classLabel: { type: 'string' },
                        tier: { type: 'string', enum: ['minion', 'soldier', 'elite', 'boss', 'legendary'] },
                        isBoss: { type: 'boolean' },
                        row: { type: 'string', enum: ['front', 'back'] },
                        maxHp: { type: 'integer' },
                        maxWillpower: { type: 'integer' },
                        willpowerSave: { type: 'integer' },
                        ac: { type: 'integer' },
                        saves: {
                            type: 'object',
                            properties: {
                                fort: { type: 'integer' },
                                ref: { type: 'integer' },
                                will: { type: 'integer' },
                            },
                        },
                        resistances: { type: 'array', items: { type: 'string' } },
                        vulnerabilities: { type: 'array', items: { type: 'string' } },
                        immunities: { type: 'array', items: { type: 'string' } },
                        attackBonus: { type: 'integer' },
                        apr: { type: 'integer' },
                        weaponName: { type: 'string' },
                        spellAttackBonus: { type: 'integer' },
                        spellSaveDC: { type: 'integer' },
                        attackRange: { type: 'integer' },
                        damage: { type: 'string' },
                        damageType: { type: 'string' },
                        attackResource: { type: 'string', enum: ['hp', 'willpower', 'both'] },
                        willpowerDamage: { type: 'string' },
                        initiativeBonus: { type: 'integer' },
                        notes: { type: 'string' },
                        skills: {
                            type: 'array',
                            items: {
                                type: 'object',
                                properties: {
                                    name: { type: 'string' },
                                    description: { type: 'string' },
                                    kind: { type: 'string', enum: ['attack', 'heal', 'buff', 'special'] },
                                    intent: { type: 'string', enum: ['attack', 'heal', 'buff', 'special', 'utility', 'passive', 'noncombat'] },
                                    utility: { type: 'boolean' },
                                    passive: { type: 'boolean' },
                                    noncombat: { type: 'boolean' },
                                    resource: { type: 'string', enum: ['hp', 'willpower', 'both'] },
                                    range: { type: 'integer' },
                                    area: {
                                        type: 'object',
                                        properties: {
                                            shape: { type: 'string', enum: ['burst'] },
                                            radius: { type: 'integer' },
                                            origin: { type: 'string', enum: ['target', 'self'] },
                                            friendlyFire: { type: 'boolean' },
                                        },
                                    },
                                    damage: { type: 'string' },
                                    damageType: { type: 'string' },
                                    willpowerDamage: { type: 'string' },
                                    willpowerOutcome: { type: 'string', enum: ['defeat', 'flee', 'switch_side', 'incapacitate', 'surrender'] },
                                    heal: { type: 'string' },
                                    maxUses: { type: 'integer' },
                                    spell: { type: 'boolean' },
                                    save: { type: 'string' },
                                    saveDC: { type: 'integer' },
                                    saveEffect: { type: 'string', enum: ['half', 'negate'] },
                                    telegraphed: { type: 'boolean' },
                                    bonusAction: { type: 'boolean' },
                                    effectTemplate: { type: 'array', items: { type: 'object' } },
                                },
                                required: ['name'],
                            },
                        },
                    },
                    required: ['name', 'maxHp', 'ac', 'attackBonus', 'damage'],
                },
            },
        },
        required: ['title', 'enemies'],
    },
};

const ACTIONS_JSON_SCHEMA = {
    name: 'tactical_combat_actions',
    description: 'A list of declarative tactical combat actions.',
    strict: false,
    value: {
        type: 'object',
        properties: {
            actions: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        type: { type: 'string', enum: ['move', 'dash', 'attack', 'skill', 'item', 'defend', 'stabilize', 'switch_row', 'wait', 'flee'] },
                        unitId: { type: 'string' },
                        to: {
                            type: 'object',
                            properties: { x: { type: 'integer' }, y: { type: 'integer' } },
                        },
                        targetId: { type: 'string' },
                        targetCell: {
                            type: 'object',
                            properties: { x: { type: 'integer' }, y: { type: 'integer' } },
                        },
                        skillId: { type: 'string' },
                        itemId: { type: 'string' },
                        row: { type: 'string', enum: ['front', 'back'] },
                    },
                    required: ['type', 'unitId'],
                },
            },
        },
        required: ['actions'],
    },
};

/**
 * Ask the combat agent to design an encounter. Never throws for model/parse
 * errors; returns `{ ok:false, error }` so the caller can use local opposition.
 * @param {object} context
 * @param {Record<string, any>} settings
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean, encounter?: object, error?: string, attempts: number, raw?: string }>}
 */
export async function generateEncounterWithAgent(context, settings, options = {}) {
    const mode = options.mode === 'traditional' ? 'traditional' : 'tactical';
    const chatId = getActiveChatId();
    const ownsChat = createChatCommitGuard(chatId, getActiveChatId, { signal: options.signal });
    const system = String(mode === 'traditional'
        ? (settings?.traditionalCombatEncounterPrompt || DEFAULT_TRADITIONAL_ENCOUNTER_SYSTEM_PROMPT)
        : (settings?.tacticalCombatEncounterPrompt || DEFAULT_TACTICAL_ENCOUNTER_SYSTEM_PROMPT));
    const request = requestSettingsFor(settings, mode);
    let userPrompt = buildEncounterUserPrompt(context, settings, { mode });
    let lastError = '';
    let lastNormalized = null;
    let lastRaw = '';
    let attempts = 0;

    for (let attempt = 0; attempt < MAX_CORRECTION_ATTEMPTS; attempt += 1) {
        attempts = attempt + 1;
        try {
            const raw = await sendStateRequest(
                attempt === 0 ? request : { ...request, maxTokens: Math.max(8000, Number(request.maxTokens) || 0) },
                system,
                attempt === 0
                    ? userPrompt
                    : `${userPrompt}\n\n## CORRECTION\nYour previous response could not be used: ${lastError}\nReturn only the corrected JSON object.`,
                options.signal || null,
                { stream: false, debugSource: mode === 'traditional' ? 'Traditional Combat Encounter' : 'Tactical Combat Encounter', jsonSchema: ENCOUNTER_JSON_SCHEMA },
            );
            lastRaw = raw;
            if (!ownsChat()) return { ok: false, error: 'The active chat changed before the encounter was ready.', attempts };
            const parsed = parseTacticalResponse(raw, 'enemies');
            if (!parsed.value) {
                lastError = parsed.error || 'No JSON object was found.';
                continue;
            }
            const normalized = normalizeEncounterPayload(parsed.value, {
                skillRegistry: getSkillRegistry(settings),
            });
            if (!normalized.ok) {
                lastError = normalized.errors.join(' ');
                continue;
            }
            lastNormalized = normalized.encounter;
            const rosterError = validateEncounterRoster(normalized.encounter, context);
            if (rosterError) {
                lastError = rosterError;
                continue;
            }
            return { ok: true, encounter: normalized.encounter, attempts, raw };
        } catch (error) {
            if (error?.name === 'AbortError') return { ok: false, error: 'Encounter generation was cancelled.', attempts, raw: '' };
            if (!ownsChat()) return { ok: false, error: 'The active chat changed before the encounter was ready.', attempts };
            lastError = String(error?.message || error);
        }
    }
    // Safe fallback if the Architect padded a locked roster on every attempt: trim to exact locked combatants.
    if (lastNormalized) {
        const trimmed = trimEncounterToLockedRoster(lastNormalized, context);
        if (trimmed && !validateEncounterRoster(trimmed, context)) {
            return { ok: true, encounter: trimmed, attempts, raw: lastRaw };
        }
    }
    return { ok: false, error: lastError || 'The combat agent could not design an encounter.', attempts };
}

/**
 * @param {object} state
 * @param {string[]} unitIds
 * @param {Record<string, any>} settings
 * @param {object[]} catalog
 * @param {{ mode?: 'tactical'|'traditional' }} [options]
 * @returns {{ system: string, user: string, payload: object }}
 */
export function buildAgentPrompts(state, unitIds, settings, catalog, options = {}) {
    const mode = options.mode === 'traditional' ? 'traditional' : 'tactical';
    // Compact player summaries keep the prompt small enough for reasoning models
    // (DeepSeek etc.) without losing any unit the agent is allowed to control.
    const payload = mode === 'traditional'
        ? buildTraditionalAgentGameState(state, unitIds, catalog, { compact: true })
        : buildAgentGameState(state, unitIds, catalog, { compact: true });
    const system = String(mode === 'traditional'
        ? (settings?.traditionalCombatAgentPrompt || DEFAULT_TRADITIONAL_COMBAT_AGENT_PROMPT)
        : (settings?.tacticalCombatAgentPrompt || DEFAULT_TACTICAL_COMBAT_AGENT_PROMPT));
    const observers = (state?.units || [])
        .filter(unit => unit && unit.observing === true)
        .map(unit => `${unit.name} (${unit.id})`);
    const observerLine = observers.length
        ? `\nNON-COMBATANT OBSERVER (do NOT target): ${observers.join(', ')}.`
        : '';
    const user = `## GAME STATE\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`${observerLine}\n\nAct for these units in this order: ${unitIds.join(', ')}.\nReturn exactly one JSON object of the form {"actions":[...]} and nothing else.`;
    return { system, user, payload };
}

/**
 * Parse a model response into action objects. Exported for tests.
 * @param {string} text
 * @param {{ unitIds?: string[], catalog?: object[] }} [options]
 * @returns {{ actions: object[], rejected: { action: any, error: string }[], error: string }}
 */
export function parseAgentActionResponse(text, options = {}) {
    const parsed = parseActionsResponse(text);
    if (parsed.error) return { actions: [], rejected: [], error: parsed.error };
    const sanitized = sanitizeActionsPayload(parsed.actions, options);
    return { actions: sanitized.actions, rejected: sanitized.rejected, error: '' };
}

/**
 * Ask the agent for one enemy/ally activation batch.
 * @param {object} state
 * @param {string[]} unitIds
 * @param {Record<string, any>} settings
 * @param {{ signal?: AbortSignal, catalog?: object[], mode?: 'tactical'|'traditional', prompts?: { system: string, user: string, payload?: object } }} [options]
 * @returns {Promise<{ ok: boolean, actions: object[], rejected: { action: any, error: string }[], error?: string, attempts: number, raw?: string }>}
 */
export async function requestAgentActions(state, unitIds, settings, options = {}) {
    const mode = options.mode === 'traditional' ? 'traditional' : 'tactical';
    const chatId = getActiveChatId();
    const ownsChat = createChatCommitGuard(chatId, getActiveChatId, { signal: options.signal });
    const catalogResult = getActionCatalog(settings, mode === 'traditional' ? 'traditionalCombatActionCatalogJson' : 'tacticalCombatActionCatalogJson');
    const catalog = options.catalog || catalogResult.catalog;
    const request = requestSettingsFor(settings, mode);
    const prompts = options.prompts || buildAgentPrompts(state, unitIds, settings, catalog, { mode });
    const engineCorrection = String(options.correction || '').trim();
    const firstUserPrompt = engineCorrection
        ? `${prompts.user}\n\n## ENGINE REJECTIONS\n${engineCorrection}\nReturn only a corrected JSON object with an "actions" array.`
        : prompts.user;
    let lastError = '';
    let attempts = 0;

    for (let attempt = 0; attempt < MAX_CORRECTION_ATTEMPTS; attempt += 1) {
        attempts = attempt + 1;
        try {
            const raw = await sendStateRequest(
                attempt === 0 ? request : { ...request, maxTokens: Math.max(8000, Number(request.maxTokens) || 0) },
                prompts.system,
                attempt === 0
                    ? firstUserPrompt
                    : `${prompts.user}\n\n## CORRECTION\nYour previous response was invalid: ${lastError}\nReturn only a corrected JSON object with an "actions" array.`,
                options.signal || null,
                { stream: false, debugSource: mode === 'traditional' ? 'Traditional Combat Agent' : 'Tactical Combat Agent', jsonSchema: ACTIONS_JSON_SCHEMA },
            );
            if (!ownsChat()) return { ok: false, actions: [], rejected: [], error: 'The active chat changed.', attempts };
            const parsed = parseAgentActionResponse(raw, { unitIds, catalog });
            if (parsed.error) {
                lastError = parsed.error;
                continue;
            }
            if (!parsed.actions.length && parsed.rejected.length) {
                lastError = parsed.rejected.slice(0, 3).map(item => item.error).join(' ');
                continue;
            }
            return { ok: true, actions: parsed.actions, rejected: parsed.rejected, attempts, raw };
        } catch (error) {
            if (error?.name === 'AbortError') return { ok: false, actions: [], rejected: [], error: 'Agent turn cancelled.', attempts };
            if (!ownsChat()) return { ok: false, actions: [], rejected: [], error: 'The active chat changed.', attempts };
            lastError = String(error?.message || error);
        }
    }
    return { ok: false, actions: [], rejected: [], error: lastError || 'The combat agent returned no usable actions.', attempts };
}

function hostileTo(unit, target) {
    const friendly = new Set(['player', 'ally']);
    return (friendly.has(unit.side) && target.side === 'enemy')
        || (unit.side === 'enemy' && friendly.has(target.side));
}

function compactSpecialUnit(unit) {
    return {
        id: unit.id,
        name: unit.name,
        side: unit.side,
        x: unit.x,
        y: unit.y,
        hp: unit.hp,
        maxHp: unit.maxHp,
        willpower: unit.willpower,
        maxWillpower: unit.maxWillpower,
        willpowerBroken: !!unit.willpowerBroken,
        ac: unit.ac,
        statuses: (unit.statuses || []).map(status => ({
            label: status.label,
            behavior: status.behavior || '',
            stacks: status.stacks || 1,
            rounds: Number(status.rounds) || 0,
            damage: status.damage || '',
            damageResource: status.damageResource || 'hp',
            damageType: status.damageType || '',
            durationMinutes: Number(status.durationMinutes) || 0,
            permanent: status.permanent === true,
        })),
    };
}

function isFriendlyTransformEffect(state, effect) {
    if (!effect || String(effect.type || '').toLowerCase() !== 'transform') return false;
    const target = state.units.find(unit => unit.id === String(effect.targetId || ''));
    return !!target && (target.side === 'player' || target.side === 'ally');
}

function needsTransformationLoadout(effect) {
    return !Array.isArray(effect.skills) || effect.skills.length === 0;
}

/**
 * When a player/ally transformation comes back without a replacement loadout,
 * ask the resolver once for fitting form skills. If that fails, remove the
 * skills key so the engine keeps the existing loadout instead of blanking it.
 * @param {object} state
 * @param {object[]} effects
 * @param {object} caster
 * @param {object} source
 * @param {Record<string, any>} settings
 * @param {{ mode?: 'tactical'|'traditional', signal?: AbortSignal }} [options]
 * @returns {Promise<object[]>}
 */
async function fillPlayerTransformationLoadouts(state, effects, caster, source, settings, options = {}) {
    const mode = options.mode === 'traditional' ? 'traditional' : 'tactical';
    const pending = effects.filter(effect => isFriendlyTransformEffect(state, effect) && needsTransformationLoadout(effect));
    if (!pending.length) return effects;

    for (const effect of pending) {
        const target = state.units.find(unit => unit.id === String(effect.targetId || ''));
        if (!target) continue;
        const payload = {
            mode,
            ability: {
                name: String(source?.name || 'Transformation'),
                description: String(source?.description || '').slice(0, 700),
                maxUses: source?.maxUses ?? null,
            },
            caster: compactSpecialUnit(caster),
            target: compactSpecialUnit(target),
            form: {
                targetId: target.id,
                name: String(effect.name || target.name),
                classLabel: String(effect.classLabel || target.classLabel || ''),
                maxHp: effect.maxHp ?? target.maxHp,
                hp: effect.hp ?? target.hp,
                ac: effect.ac ?? target.ac,
                attackBonus: effect.attackBonus ?? target.attackBonus,
                attackRange: effect.attackRange ?? target.attackRange,
                damage: effect.damage ?? target.damage,
                damageType: effect.damageType || target.damageType || '',
                speed: effect.speed ?? target.speed,
                notes: String(effect.notes || target.notes || ''),
            },
            limits: { maxSkills: 5 },
        };
        try {
            const raw = await sendStateRequest(
                requestSettingsFor(settings, mode),
                DEFAULT_TRANSFORMATION_LOADOUT_PROMPT,
                `## TRANSFORMATION LOADOUT\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n\nReturn only {"skills":[...]} and nothing else.`,
                options.signal || null,
                {
                    stream: false,
                    debugSource: mode === 'traditional'
                        ? 'Traditional Combat Transform Loadout'
                        : 'Tactical Combat Transform Loadout',
                },
            );
            const parsed = parseTacticalResponse(raw, 'skills');
            const rawSkills = Array.isArray(parsed.value) ? parsed.value : parsed.value?.skills;
            const skills = normalizeSkillList(rawSkills, target.side);
            if (skills.length) {
                effect.skills = skills;
                delete effect.skillsResolutionFailed;
            } else {
                delete effect.skills;
                effect.skillsResolutionFailed = true;
            }
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
            delete effect.skills;
            effect.skillsResolutionFailed = true;
        }
    }
    return effects;
}

/**
 * Validate the effect list returned by the special-ability resolver.
 * @param {any} value
 * @param {object} state
 * @param {{ theater?: boolean }} [options]
 * @returns {{ effects: object[], log: string, rejected: string[] }}
 */
export function normalizeSpecialEffects(value, state, options = {}) {
    let payload = value;
    if (payload && !Array.isArray(payload) && Array.isArray(payload.effects)) payload = payload.effects;
    const effects = [];
    const rejected = [];
    const maxEffects = Math.max(1, Math.min(64, Number(options.maxEffects) || 6));
    const allowed = Array.isArray(options.allowedTargetIds)
        ? new Set(options.allowedTargetIds.map(id => String(id)))
        : null;
    const list = Array.isArray(payload) ? payload.slice(0, maxEffects) : [];
    const targetAllowed = target => !allowed || allowed.has(String(target?.id || ''));
    for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const type = String(raw.type || '').toLowerCase();
        if (type === 'damage' || type === 'drain' || type === 'heal' || type === 'status' || type === 'cure') {
            const target = state.units.find(unit => unit.id === String(raw.targetId || ''));
            if (!target || target.defeated || target.fled || target.observing || target.surrendered) {
                rejected.push(`Unknown target "${raw.targetId || ''}".`);
                continue;
            }
            if (!targetAllowed(target)) {
                rejected.push(`${target.name} is outside the ability's area.`);
                continue;
            }
            const resource = normalizeWillpowerResource(raw.resource ?? raw.stat, 'hp');
            if (type === 'damage') {
                const amount = String(raw.amount ?? raw.damage ?? '1d6').slice(0, 40);
                if (!/\d/.test(amount)) { rejected.push('Damage effect needs a dice amount.'); continue; }
                effects.push({
                    type,
                    targetId: target.id,
                    amount,
                    resource,
                    willpowerOutcome: normalizeWillpowerOutcome(raw.willpowerOutcome ?? raw.willOutcome, 'defeat'),
                });
            } else if (type === 'drain') {
                const amount = String(raw.amount ?? raw.damage ?? '1d6').slice(0, 40);
                if (!/\d/.test(amount)) { rejected.push('Drain effect needs a dice amount.'); continue; }
                effects.push({
                    type,
                    targetId: target.id,
                    amount,
                    resource,
                    healRatio: Math.max(0, Math.min(1, Number(raw.healRatio ?? 0.5) || 0.5)),
                    healResource: normalizeWillpowerResource(raw.healResource, 'hp'),
                });
            } else if (type === 'heal') {
                const amount = String(raw.amount ?? raw.heal ?? '1d8+2').slice(0, 40);
                if (!/\d/.test(amount)) { rejected.push('Heal effect needs a dice amount.'); continue; }
                effects.push({ type, targetId: target.id, amount, resource });
            } else if (type === 'cure') {
                effects.push({ type, targetId: target.id });
            } else {
                effects.push({
                    type,
                    targetId: target.id,
                    label: String(raw.label || raw.name || 'Afflicted').slice(0, 60),
                    rounds: raw.rounds == null
                        ? (raw.permanent === true || Number(raw.durationMinutes) > 0 ? 0 : 2)
                        : numberOr(raw.rounds, 0, 0, 99),
                    acBonus: numberOr(raw.acBonus, 0, -10, 10),
                    attackBonus: numberOr(raw.attackBonus, 0, -10, 10),
                    damage: String(raw.damage || '').slice(0, 40),
                    damageResource: normalizeWillpowerResource(raw.damageResource ?? raw.resource, 'hp'),
                    damageType: String(raw.damageType || '').slice(0, 20),
                    willpowerOutcome: normalizeWillpowerOutcome(raw.willpowerOutcome ?? raw.willOutcome, 'defeat'),
                    behavior: normalizeStatusBehavior(raw.behavior),
                    sourceId: String(raw.sourceId || '').slice(0, 60),
                    stacks: numberOr(raw.stacks, 1, 1, 5),
                    maxStacks: numberOr(raw.maxStacks, 1, 1, 10),
                    polarity: ['positive', 'negative'].includes(String(raw.polarity || '').toLowerCase())
                        ? String(raw.polarity).toLowerCase()
                        : '',
                    durationMinutes: raw.durationMinutes == null ? 0 : numberOr(raw.durationMinutes, 0, 0, 99999),
                    permanent: raw.permanent === true,
                    description: String(raw.description || '').slice(0, 300),
                });
            }
            continue;
        }
        if (type === 'defeat') {
            const target = state.units.find(unit => unit.id === String(raw.targetId || ''));
            if (!target || target.defeated || target.fled || target.observing || target.surrendered) {
                rejected.push(`Unknown target "${raw.targetId || ''}".`);
                continue;
            }
            if (!targetAllowed(target)) {
                rejected.push(`${target.name} is outside the ability's area.`);
                continue;
            }
            if (Number(target.maxWillpower) === 0) {
                rejected.push(`${target.name} is immune to Willpower effects.`);
                continue;
            }
            if (Number(target.willpower) > 0 && !target.willpowerBroken) {
                rejected.push(`${target.name} still has Willpower; a defeat effect is not legal.`);
                continue;
            }
            if (target.willpowerBroken) {
                rejected.push(`${target.name} has already been broken.`);
                continue;
            }
            effects.push({
                type,
                targetId: target.id,
                outcome: normalizeWillpowerOutcome(raw.outcome ?? raw.willpowerOutcome, 'defeat'),
                reason: String(raw.reason || raw.log || '').slice(0, 200),
            });
            continue;
        }
        if (type === 'transform') {
            const target = state.units.find(unit => unit.id === String(raw.targetId || ''));
            if (!target || target.defeated || target.fled || target.observing || target.surrendered) {
                rejected.push(`Unknown target "${raw.targetId || ''}".`);
                continue;
            }
            if (!targetAllowed(target)) {
                rejected.push(`${target.name} is outside the ability's area.`);
                continue;
            }
            const skills = Array.isArray(raw.skills)
                ? raw.skills.filter(entry => entry && typeof entry === 'object').slice(0, 8)
                : undefined;
            const items = Array.isArray(raw.items)
                ? raw.items.filter(entry => entry && typeof entry === 'object').slice(0, 8)
                : undefined;
            const inventory = Array.isArray(raw.inventory)
                ? raw.inventory.filter(entry => entry && typeof entry === 'object').slice(0, 24)
                : undefined;
            effects.push({
                type,
                targetId: target.id,
                ...(raw.replaceSkills != null ? { replaceSkills: raw.replaceSkills === true } : {}),
                name: raw.name == null ? undefined : String(raw.name).slice(0, 80),
                classLabel: raw.classLabel == null ? undefined : String(raw.classLabel).slice(0, 80),
                ac: raw.ac == null ? undefined : numberOr(raw.ac, target.ac, 1, 40),
                maxHp: raw.maxHp == null ? undefined : numberOr(raw.maxHp, target.maxHp, 1, 999),
                hp: raw.hp == null ? undefined : numberOr(raw.hp, target.hp, 0, 999),
                maxWillpower: raw.maxWillpower == null ? undefined : numberOr(raw.maxWillpower, target.maxWillpower, 0, 99),
                willpower: raw.willpower == null ? undefined : numberOr(raw.willpower, target.willpower, 0, 99),
                attackBonus: raw.attackBonus == null ? undefined : numberOr(raw.attackBonus, target.attackBonus, -10, 30),
                attackRange: raw.attackRange == null ? undefined : numberOr(raw.attackRange, target.attackRange, 1, 24),
                damage: raw.damage == null ? undefined : String(raw.damage).slice(0, 40),
                damageType: raw.damageType == null ? undefined : String(raw.damageType).slice(0, 20),
                speed: raw.speed == null ? undefined : numberOr(raw.speed, target.speed, 1, 30),
                notes: raw.notes == null ? undefined : String(raw.notes).slice(0, 500),
                glyph: raw.glyph == null ? undefined : String(raw.glyph).slice(0, 3),
                color: raw.color == null ? undefined : String(raw.color).slice(0, 30),
                skills,
                items,
                inventory,
                permanent: raw.permanent === true,
                rounds: raw.rounds == null ? 0 : numberOr(raw.rounds, 0, 0, 99),
            });
            continue;
        }
        if (type === 'terrain') {
            if (options.theater) {
                rejected.push('Terrain effects are not supported in traditional combat.');
                continue;
            }
            const areaKeys = Array.isArray(options.areaCells) && options.areaCells.length
                ? new Set(options.areaCells.map(cell => cellKey(Number(cell.x), Number(cell.y))))
                : null;
            const occupied = new Set(
                (state.units || [])
                    .filter(unit => unit && !unit.defeated && !unit.fled)
                    .map(unit => cellKey(Number(unit.x), Number(unit.y))),
            );
            const cells = Array.isArray(raw.cells) ? raw.cells : Array.isArray(raw.tiles) ? raw.tiles : [];
            const cleaned = cells.slice(0, 24).filter(cell => {
                const x = Number(cell?.x);
                const y = Number(cell?.y);
                if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= state.grid.cols || y >= state.grid.rows) return false;
                if (areaKeys && !areaKeys.has(cellKey(x, y))) return false;
                const terrain = String(cell.terrain || raw.terrain || '').toLowerCase();
                const definition = TC_TERRAIN[terrain];
                if (!definition) return false;
                // Never entomb a living unit with impassable terrain.
                if (definition.walkable === false && occupied.has(cellKey(x, y))) return false;
                return true;
            }).map(cell => ({
                x: Number(cell.x),
                y: Number(cell.y),
                terrain: String(cell.terrain || raw.terrain || '').toLowerCase(),
            })).filter(cell => Boolean(TC_TERRAIN[cell.terrain]));
            if (!cleaned.length) { rejected.push('Terrain effect had no valid cells/terrain.'); continue; }
            effects.push({ type, terrain: String(raw.terrain || '').toLowerCase(), cells: cleaned });
            continue;
        }
        if (type === 'summon') {
            const name = String(raw.name || raw.unit?.name || '').trim();
            if (!name) { rejected.push('Summon effect needs a name.'); continue; }
            effects.push({
                type,
                name: name.slice(0, 60),
                maxHp: numberOr(raw.maxHp ?? raw.hp, 12, 1, 300),
                maxWillpower: raw.maxWillpower == null ? undefined : numberOr(raw.maxWillpower, 0, 0, 99),
                ac: numberOr(raw.ac, 12, 1, 40),
                attackBonus: numberOr(raw.attackBonus, 3, -5, 30),
                damage: String(raw.damage || '1d6').slice(0, 40),
                attackRange: numberOr(raw.attackRange, 1, 1, 24),
            });
            continue;
        }
        if (type === 'log' || type === 'note') {
            if (raw.text) effects.push({ type: 'log', text: String(raw.text).slice(0, 400) });
            continue;
        }
        rejected.push(`Unsupported effect type "${type}".`);
    }
    return {
        effects,
        log: String(value?.log || '').slice(0, 500),
        rejected,
    };
}

const SKILL_INTENT_CACHE = new Map();
const MAX_SKILL_INTENT_BATCH = 24;

function skillIntentCacheKey(skill, chatId = '') {
    const name = String(skill?.name || '').trim().toLowerCase();
    const description = String(skill?.description || '').trim().toLowerCase();
    let hash = 0;
    for (let i = 0; i < description.length; i += 1) {
        hash = ((hash << 5) - hash + description.charCodeAt(i)) | 0;
    }
    return `${chatId}|${name}|${hash}`;
}

function statedExpression(value, description) {
    const expression = String(value || '').trim().slice(0, 40);
    if (!expression) return '';
    const source = String(description || '').replace(/\s+/g, '').toLowerCase();
    const needle = expression.replace(/\s+/g, '').toLowerCase();
    if (!needle || !source) return '';
    return source.includes(needle) ? expression : '';
}

function pendingSkillIntentUnits(context) {
    return [
        ...(Array.isArray(context?.playerUnits) ? context.playerUnits : []),
        ...(Array.isArray(context?.allies) ? context.allies : []),
        ...(Array.isArray(context?.enemies) ? context.enemies : []),
    ];
}

/**
 * True when the context still contains skills whose role could not be inferred
 * deterministically. The UI uses this to decide whether to run the AI intent pass.
 * @param {object} context
 * @returns {boolean}
 */
export function hasPendingSkillIntents(context) {
    return pendingSkillIntentUnits(context).some(unit =>
        (unit?.skills || []).some(skill => skill && skill.passive !== true && skill.intent === 'unknown'));
}

/**
 * Ask the model to classify a batch of ambiguous skills. This function never
 * invents mechanical values: it only copies expressions the model quotes from
 * the supplied ability text.
 * @param {object[]} skills
 * @param {Record<string, any>} settings
 * @param {{ mode?: 'tactical'|'traditional', signal?: AbortSignal, chatId?: string }} [options]
 * @returns {Promise<{ ok:boolean, results:object[], warnings:string[] }>}
 */
export async function classifySkillIntentsWithAgent(skills, settings, options = {}) {
    const mode = options.mode === 'traditional' ? 'traditional' : 'tactical';
    const chatId = String(options.chatId || getActiveChatId() || '');
    const unique = new Map();
    for (const skill of Array.isArray(skills) ? skills : []) {
        if (!skill?.name) continue;
        const key = String(skill.name).trim().toLowerCase();
        if (!key || unique.has(key)) continue;
        unique.set(key, skill);
    }
    const list = [...unique.values()];
    if (!list.length) return { ok: true, results: [], warnings: [] };
    const ownsChat = createChatCommitGuard(chatId, getActiveChatId, { signal: options.signal });
    const warnings = [];
    const results = [];
    for (let offset = 0; offset < list.length; offset += MAX_SKILL_INTENT_BATCH) {
        const batch = list.slice(offset, offset + MAX_SKILL_INTENT_BATCH);
        const cached = [];
        const missing = [];
        for (const skill of batch) {
            const hit = SKILL_INTENT_CACHE.get(skillIntentCacheKey(skill, chatId));
            if (hit) cached.push({ ...hit, name: skill.name });
            else missing.push(skill);
        }
        results.push(...cached);
        if (!missing.length) continue;
        const payload = {
            mode,
            skills: missing.map(skill => ({
                name: String(skill.name || '').slice(0, 80),
                type: String(skill.type || (skill.spell ? 'spell' : 'ability')).slice(0, 20),
                description: String(skill.description || '').slice(0, 600),
                classLabel: String(skill.classLabel || '').slice(0, 80),
                owner: String(skill.owner || '').slice(0, 80),
                currentKind: String(skill.kind || '').slice(0, 20),
                resource: String(skill.resource || '').slice(0, 12),
                damage: String(skill.damage || '').slice(0, 40),
                heal: String(skill.heal || '').slice(0, 40),
                maxUses: skill.maxUses ?? null,
            })),
            rules: {
                intents: ['attack', 'heal', 'buff', 'special', 'utility', 'passive', 'noncombat'],
                utility: 'Battlefield utility only. Never assign direct damage.',
                passive: 'Always-on or triggered trait. Never a clickable action.',
                noncombat: 'No combat application at all. Keep it in the campaign registry but hide it from combat.',
                willpower: 'Use resource "willpower" only for explicit mental, morale, fear, charm, domination, sleep, or psychic effects. Use "both" when HP and Willpower are both explicitly damaged.',
                damage: 'Never invent a damage expression. Copy only dice or numbers stated in the supplied text.',
            },
        };
        try {
            const raw = await sendStateRequest(
                requestSettingsFor(settings, mode),
                String(settings?.combatSkillIntentPrompt || DEFAULT_SKILL_INTENT_PROMPT),
                `## SKILL INTENT CLASSIFICATION\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n\nReturn exactly one JSON object: {"skills":[{"name":"...","intent":"attack|heal|buff|special|utility|passive|noncombat","resource":"hp|willpower|both","damage":"","willpowerDamage":"","willpowerOutcome":"defeat","heal":"","note":""}]}`,
                options.signal || null,
                { stream: false, debugSource: 'Combat Skill Intent Classifier' },
            );
            if (!ownsChat()) return { ok: false, results, warnings: [...warnings, 'The active chat changed during skill classification.'] };
            const parsed = parseTacticalResponse(raw, 'skills');
            const responseSkills = Array.isArray(parsed.value?.skills)
                ? parsed.value.skills
                : (Array.isArray(parsed.value) ? parsed.value : []);
            if (!responseSkills.length) {
                warnings.push(parsed.error || 'The skill intent classifier returned no skills.');
                continue;
            }
            for (const result of responseSkills) {
                if (!result || typeof result !== 'object') continue;
                const name = String(result.name || '').trim();
                const intent = normalizeSkillIntent(result.intent);
                if (!name || !intent) continue;
                const source = missing.find(skill => String(skill.name || '').trim().toLowerCase() === name.toLowerCase());
                const description = source?.description || '';
                const normalized = {
                    name,
                    intent,
                    resource: normalizeWillpowerResource(result.resource, 'hp'),
                    willpowerOutcome: normalizeWillpowerOutcome(result.willpowerOutcome ?? result.willOutcome, 'defeat'),
                    // Never accept a damage/healing expression the model invented.
                    damage: statedExpression(result.damage, description),
                    willpowerDamage: statedExpression(result.willpowerDamage ?? result.willDamage, description),
                    heal: statedExpression(result.heal, description),
                    acBonus: result.acBonus == null ? null : numberOr(result.acBonus, 0, -10, 20),
                    attackBonus: result.attackBonus == null ? null : numberOr(result.attackBonus, 0, -10, 20),
                    rounds: result.rounds == null ? null : numberOr(result.rounds, 2, 1, 10),
                    note: String(result.note || '').slice(0, 240),
                };
                results.push(normalized);
                if (source) SKILL_INTENT_CACHE.set(skillIntentCacheKey(source, chatId), normalized);
            }
        } catch (error) {
            warnings.push(`Skill intent classification failed: ${String(error?.message || error)}`);
        }
    }
    return { ok: results.length > 0, results, warnings };
}

function applyIntentResultToSkill(skill, result) {
    if (!skill || !result) return false;
    const intent = normalizeSkillIntent(result.intent);
    if (!intent || intent === 'unknown') return false;
    skill.intent = intent;
    skill.intentSource = 'ai';
    if (intent === 'noncombat') {
        skill.kind = 'special';
        skill.noncombat = true;
        skill.utility = false;
        skill.passive = false;
        skill.damage = '';
        skill.willpowerDamage = '';
        skill.heal = '';
        return true;
    }
    if (intent === 'passive') {
        skill.kind = 'special';
        skill.passive = true;
        skill.noncombat = false;
        skill.utility = false;
        skill.damage = '';
        skill.willpowerDamage = '';
        skill.heal = '';
        skill.unlimited = true;
        skill.maxUses = 0;
        skill.uses = 0;
        skill.trigger = normalizePassiveTrigger(skill.trigger);
        return true;
    }
    if (intent === 'utility') {
        skill.kind = 'special';
        skill.utility = true;
        skill.passive = false;
        skill.noncombat = false;
        skill.damage = '';
        skill.willpowerDamage = '';
        skill.heal = '';
        return true;
    }
    skill.passive = false;
    skill.utility = false;
    skill.noncombat = false;
    if (intent === 'attack') {
        skill.kind = 'attack';
        if (result.resource) skill.resource = result.resource;
        if (result.damage) skill.damage = result.damage;
        if (result.willpowerDamage) skill.willpowerDamage = result.willpowerDamage;
        if (result.willpowerOutcome) skill.willpowerOutcome = result.willpowerOutcome;
        return true;
    }
    if (intent === 'heal') {
        skill.kind = 'heal';
        if (result.resource) skill.resource = result.resource;
        if (result.heal) skill.heal = result.heal;
        skill.damage = '';
        skill.willpowerDamage = '';
        return true;
    }
    if (intent === 'buff') {
        skill.kind = 'buff';
        if (result.acBonus != null) skill.acBonus = result.acBonus;
        if (result.attackBonus != null) skill.attackBonus = result.attackBonus;
        if (result.rounds != null) skill.rounds = result.rounds;
        return true;
    }
    skill.kind = 'special';
    skill.damage = '';
    skill.willpowerDamage = '';
    skill.heal = '';
    return true;
}

/**
 * Run the AI intent pass for every ambiguous skill in a collected context.
 * Skills become passive, utility, noncombat, or keep a real combat kind; the
 * function never defaults an unresolved skill to attack.
 * @param {object} context
 * @param {Record<string, any>} settings
 * @param {{ mode?: 'tactical'|'traditional', signal?: AbortSignal, chatId?: string }} [options]
 * @returns {Promise<{ changed:number, warnings:string[] }>}
 */
export async function resolvePendingSkillIntents(context, settings, options = {}) {
    const units = pendingSkillIntentUnits(context);
    const pending = [];
    const byName = new Map();
    for (const unit of units) {
        for (const skill of unit?.skills || []) {
            if (!skill || skill.passive === true || skill.intent !== 'unknown') continue;
            const key = String(skill.name || '').trim().toLowerCase();
            if (!key) continue;
            if (!byName.has(key)) {
                byName.set(key, []);
                pending.push({ ...skill, classLabel: unit.classLabel || '', owner: unit.name || '' });
            }
            byName.get(key).push(skill);
        }
    }
    if (!pending.length) return { changed: 0, warnings: [] };
    const classified = await classifySkillIntentsWithAgent(pending, settings, options);
    let changed = 0;
    const resultByName = new Map(classified.results.map(result => [String(result.name || '').trim().toLowerCase(), result]));
    for (const [key, skills] of byName) {
        const result = resultByName.get(key);
        if (!result) continue;
        for (const skill of skills) {
            if (applyIntentResultToSkill(skill, result)) changed += 1;
        }
    }
    for (const unit of units) {
        if ((unit.skills || []).some(skill => !skill?.noncombat)) continue;
        unit.skills = [...(unit.skills || []), ...fallbackSkills(unit.side || 'player', unit.classLabel)];
        changed += 1;
    }
    return { changed, warnings: classified.warnings };
}

/**
 * Passive recipes never carry unit ids: the engine resolves role selectors
 * against whoever owns the passive at trigger time. The resolver may still
 * answer with `targetId` (the prompt does not forbid it), so remap those
 * effects to `$caster`/`$target` instead of discarding them. An effect that
 * already uses a role selector keeps it.
 * @param {object[]} effects sanitized effects
 * @param {object} entry registry/fallback entry for the passive
 * @param {{ casterId?: string, casterName?: string }} [options]
 * @returns {object[]}
 */
function remapPassiveEffectTargets(effects, entry, options = {}) {
    const casterKeys = new Set();
    const addKey = value => {
        const key = String(value ?? '').trim().toLowerCase();
        if (key) casterKeys.add(key);
    };
    addKey(options.casterId);
    addKey(options.casterName);
    for (const owner of entry?.owners || []) {
        addKey(owner?.name);
        addKey(owner?.id);
    }
    return (Array.isArray(effects) ? effects : []).map(effect => {
        if (!effect || effect.targetId == null) return effect;
        const out = { ...effect };
        const targetId = String(out.targetId).trim();
        const existingSelector = typeof out.target === 'string' && out.target.startsWith('$');
        if (!existingSelector) {
            out.target = casterKeys.has(targetId.toLowerCase()) ? '$caster' : '$target';
        }
        delete out.targetId;
        return out;
    });
}

/**
 * Compile a prose passive into a deterministic trigger/effect recipe with one
 * AI call. The result is cached in the Campaign Skill Registry.
 * @param {object} entry
 * @param {Record<string, any>} settings
 * @param {{ signal?: AbortSignal, mode?: 'tactical'|'traditional', casterId?: string, casterName?: string }} [options]
 * @returns {Promise<{ ok: boolean, trigger?: object, effects?: object[], error?: string }>}
 */
export async function resolvePassiveRecipeWithAgent(entry, settings, options = {}) {
    if (!entry?.name) return { ok: false, error: 'Missing passive entry.' };
    const mode = options.mode === 'traditional' ? 'traditional' : 'tactical';
    const chatId = getActiveChatId();
    const ownsChat = createChatCommitGuard(chatId, getActiveChatId, { signal: options.signal });
    const payload = {
        passive: {
            name: String(entry.name || '').slice(0, 80),
            type: String(entry.type || 'ability').slice(0, 20),
            brief: String(entry.brief || '').slice(0, 700),
            owners: Array.isArray(entry.owners) ? entry.owners.slice(0, 8) : [],
            mechanics: {
                kind: entry.mechanics?.kind || 'special',
                resource: entry.mechanics?.resource || 'hp',
                range: entry.mechanics?.range ?? null,
                damage: entry.mechanics?.damage || '',
                heal: entry.mechanics?.heal || '',
                target: entry.mechanics?.target || '',
            },
        },
        rules: {
            supportedEvents: [...PASSIVE_EVENT_LIST],
            supportedAttackFilters: [...PASSIVE_ATTACK_LIST],
            supportedActionFilters: [...PASSIVE_ACTION_LIST],
            supportedLimits: [...PASSIVE_LIMIT_LIST],
            selectors: ['$caster', '$target'],
            mode,
        },
    };
    try {
        const raw = await sendStateRequest(
            requestSettingsFor(settings, mode),
            String(settings?.combatPassiveResolutionPrompt || DEFAULT_COMBAT_PASSIVE_RESOLUTION_PROMPT),
            `## PASSIVE ABILITY\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n\nReturn only the JSON object with "trigger" and "effects".`,
            options.signal || null,
            { stream: false, debugSource: 'Combat Passive Resolver' },
        );
        if (!ownsChat()) return { ok: false, error: 'The active chat changed.' };
        const parsed = parseTacticalResponse(raw, 'effects');
        if (!parsed.value || Array.isArray(parsed.value)) {
            return { ok: false, error: parsed.error || 'The passive resolver returned no JSON.' };
        }
        const rawEffects = parsed.value.effects;
        if (!Array.isArray(rawEffects)) {
            return { ok: false, error: 'The passive resolver returned no "effects" array.', trigger: normalizePassiveTrigger(parsed.value.trigger) };
        }
        const trigger = normalizePassiveTrigger(parsed.value.trigger);
        const effects = remapPassiveEffectTargets(
            sanitizeEffectTemplate(rawEffects, { max: 16 }),
            entry,
            { casterId: options.casterId, casterName: options.casterName },
        ).map(effect => ({
            ...effect,
            ...(effect.type === 'status' && effect.damage && !effect.damageResource
                ? { damageResource: 'hp' }
                : {}),
        }));
        // The prompt explicitly allows `effects: []` for a passive with no
        // safely expressible mechanics. That is a *resolved* no-op, not a
        // failure: persisting it stops the passive being recompiled forever.
        // A non-empty list that sanitizes to nothing, however, is malformed.
        if (!effects.length && rawEffects.length) {
            return { ok: false, error: 'The passive resolver returned no usable effects.', trigger };
        }
        return { ok: true, trigger, effects };
    } catch (error) {
        return { ok: false, error: String(error?.message || error) };
    }
}

/**
 * Resolve every passive skill in a freshly collected context that does not yet
 * have a stored recipe. Mutates the context skills in place so the encounter
 * built immediately afterwards uses the compiled trigger.
 * @param {object} context
 * @param {Record<string, any>} settings
 * @param {{ signal?: AbortSignal, mode?: 'tactical'|'traditional', chatId?: string }} [options]
 * @returns {Promise<{ changed: number, warnings: string[] }>}
 */
export async function resolvePendingPassives(context, settings, options = {}) {
    const warnings = [];
    let changed = 0;
    const units = [
        ...(Array.isArray(context?.playerUnits) ? context.playerUnits : []),
        ...(Array.isArray(context?.allies) ? context.allies : []),
        ...(Array.isArray(context?.enemies) ? context.enemies : []),
    ];
    const recipes = new Map();
    const failed = new Set();
    const applyRecipe = (skill, recipe) => {
        if (!recipe) return false;
        skill.trigger = normalizePassiveTrigger(recipe.trigger);
        skill.effectTemplate = Array.isArray(recipe.effects) ? recipe.effects : [];
        skill.registryId = recipe.registryId || skill.registryId || '';
        skill.registryStatus = 'resolved';
        return true;
    };
    for (const unit of units) {
        for (const skill of unit?.skills || []) {
            if (skill?.passive !== true) continue;
            const key = String(skill.name || '').trim().toLowerCase();
            if (!key) continue;
            if (recipes.has(key)) {
                applyRecipe(skill, recipes.get(key));
                continue;
            }
            if (failed.has(key)) continue;
            const existingEntry = findSkillRegistryEntry(settings, skill.name, { ownerName: unit.name });
            const existingTemplate = existingEntry?.mechanics?.effectTemplate;
            if (Array.isArray(existingTemplate) && existingTemplate.length) {
                const recipe = {
                    trigger: existingEntry.mechanics.trigger,
                    effects: existingTemplate,
                    registryId: existingEntry.id || '',
                };
                recipes.set(key, recipe);
                applyRecipe(skill, recipe);
                continue;
            }
            // A registry entry already marked resolved with an empty template is a
            // persisted flavour-only recipe. Reusing it avoids an AI call every
            // encounter for a passive that can never have mechanics.
            if (existingEntry?.status === 'resolved' && existingEntry?.mechanics?.passive === true) {
                const recipe = {
                    trigger: existingEntry.mechanics.trigger,
                    effects: [],
                    registryId: existingEntry.id || '',
                };
                recipes.set(key, recipe);
                applyRecipe(skill, recipe);
                continue;
            }
            const entry = existingEntry || {
                name: skill.name,
                type: 'ability',
                brief: skill.description || '',
                owners: [{ type: unit.side === 'enemy' ? 'enemy' : 'character', name: unit.name }],
                mechanics: {
                    kind: skill.kind,
                    resource: skill.resource,
                    range: skill.range,
                    damage: skill.damage,
                    heal: skill.heal,
                    target: skill.target,
                },
            };
            const builtin = builtinPassiveRecipe(skill.name);
            if (builtin) {
                const remembered = rememberPassiveResolution(settings, entry, builtin.trigger, builtin.effects);
                const recipe = {
                    trigger: remembered.entry?.mechanics?.trigger || builtin.trigger,
                    effects: remembered.entry?.mechanics?.effectTemplate || builtin.effects,
                    registryId: remembered.entry?.id || '',
                };
                recipes.set(key, recipe);
                applyRecipe(skill, recipe);
                changed += 1;
                continue;
            }
            const compiled = await resolvePassiveRecipeWithAgent(entry, settings, {
                signal: options.signal,
                mode: options.mode,
                casterId: unit.id || '',
                casterName: unit.name || '',
            });
            if (!compiled.ok) {
                failed.add(key);
                warnings.push(`${skill.name} could not be compiled into a passive recipe: ${compiled.error || 'unknown error'}. It will remain read-only.`);
                continue;
            }
            const remembered = rememberPassiveResolution(settings, entry, compiled.trigger, compiled.effects);
            const recipe = {
                trigger: remembered.entry?.mechanics?.trigger || compiled.trigger,
                effects: remembered.entry?.mechanics?.effectTemplate || compiled.effects,
                registryId: remembered.entry?.id || '',
            };
            recipes.set(key, recipe);
            applyRecipe(skill, recipe);
            changed += 1;
        }
    }
    if (changed) {
        const chatId = options.chatId || getActiveChatId();
        markSkillRegistryDirty(chatId);
        try {
            persistSkillRegistry(settings, chatId, { force: false });
        } catch (error) {
            if (settings?.debugMode) console.warn('[RPG Tracker] Passive recipe persistence failed:', error);
        }
    }
    return { changed, warnings };
}

/**
 * True when a context contains at least one passive without a stored recipe.
 * @param {object} context
 * @returns {boolean}
 */
export function hasPendingPassiveRecipes(context) {
    const units = [
        ...(Array.isArray(context?.playerUnits) ? context.playerUnits : []),
        ...(Array.isArray(context?.allies) ? context.allies : []),
        ...(Array.isArray(context?.enemies) ? context.enemies : []),
    ];
    return units.some(unit => (unit?.skills || []).some(skill => isPassiveRecipePending(skill)));
}

/**
 * True when an agent-authored encounter contains at least one pending passive.
 * @param {object|null} agentEncounter
 * @returns {boolean}
 */
export function hasPendingAgentPassives(agentEncounter) {
    return (Array.isArray(agentEncounter?.enemies) ? agentEncounter.enemies : [])
        .some(enemy => (enemy?.skills || []).some(skill => isPassiveRecipePending(skill)));
}

/**
 * Compile pending passive recipes for an encounter that may use an
 * agent-authored enemy roster. `selectEncounterEnemies` replaces the context
 * enemies with `agentEncounter.enemies`, so without this merge the architect's
 * `"passive": true` skills never reach `hasPendingPassiveRecipes` /
 * `resolvePendingPassives` and stay pending forever.
 *
 * The merged context shares its enemy skill objects with `agentEncounter`, so a
 * recipe compiled here is copied onto the board by `buildEncounterFromContext`
 * (tactical) or `buildTraditionalEncounterFromContext` (traditional). Only the
 * architect's enemies are compiled here; the caller already attempted context
 * passives, and retrying a just-failed one would double every AI call.
 * @param {object} context
 * @param {object|null} agentEncounter
 * @param {Record<string, any>} settings
 * @param {{ source?: string, signal?: AbortSignal, mode?: 'tactical'|'traditional', chatId?: string }} [options]
 * @returns {Promise<{ context: object, changed: number, warnings: string[], pending: boolean }>}
 */
export async function resolveAgentEncounterPassives(context, agentEncounter, settings, options = {}) {
    const merged = mergeAgentEncounterPassives(context, agentEncounter, { source: options.source });
    if (merged === context) return { context, changed: 0, warnings: [], pending: false };
    // Only the architect's enemies are new here: context passives were already
    // attempted by the caller. Restricting the compile set avoids a second AI
    // call for a context passive that just failed.
    const agentUnits = (Array.isArray(merged.enemies) ? merged.enemies : [])
        .filter(unit => (unit?.skills || []).some(skill => isPassiveRecipePending(skill)));
    if (!agentUnits.length) return { context: merged, changed: 0, warnings: [], pending: false };
    const compiled = await resolvePendingPassives({ ...merged, playerUnits: [], allies: [], enemies: agentUnits }, settings, {
        signal: options.signal,
        mode: options.mode,
        chatId: options.chatId,
    });
    return {
        context: merged,
        changed: compiled.changed,
        warnings: compiled.warnings,
        pending: agentUnits.some(unit => (unit?.skills || []).some(skill => isPassiveRecipePending(skill))),
    };
}

/**
 * Copy freshly compiled passive recipes from a collected context into an
 * already-built encounter state. Used by the narrator-triggered background
 * compile path, where the board may be built before the resolver returns.
 *
 * Matching prefers `registryId` (stable across renames/suffixes such as
 * "Goblin Archer" -> "Goblin Archer (elite)"), then falls back to the lowercase
 * skill name, and only then to the passive name when the skill list names the
 * owner. Flavour-only recipes (empty effect template) are copied too so the
 * board stops reporting them as pending.
 * @param {object} context
 * @param {object} state
 * @returns {number} number of skills updated
 */
export function applyPassiveRecipesToState(context, state) {
    const recipeById = new Map();
    const recipeByName = new Map();
    const units = [
        ...(Array.isArray(context?.playerUnits) ? context.playerUnits.map(unit => ({ unit, side: 'player' })) : []),
        ...(Array.isArray(context?.allies) ? context.allies.map(unit => ({ unit, side: 'ally' })) : []),
        ...(Array.isArray(context?.enemies) ? context.enemies.map(unit => ({ unit, side: 'enemy' })) : []),
    ];
    for (const { unit, side } of units) {
        for (const skill of unit?.skills || []) {
            if (skill?.passive !== true || !isPassiveRecipeResolved(skill)) continue;
            const recipe = {
                trigger: normalizePassiveTrigger(skill.trigger),
                effectTemplate: Array.isArray(skill.effectTemplate) ? skill.effectTemplate : [],
                registryId: skill.registryId || '',
            };
            const nameKey = String(skill.name || '').trim().toLowerCase();
            if (recipe.registryId) recipeById.set(String(recipe.registryId), recipe);
            if (nameKey) {
                if (!recipeByName.has(nameKey)) recipeByName.set(nameKey, new Map());
                const bySide = recipeByName.get(nameKey);
                if (!bySide.has(side)) bySide.set(side, recipe);
            }
        }
    }
    if (!recipeById.size && !recipeByName.size) return 0;
    const recipeForSkill = (skill, side) => {
        if (skill.registryId) {
            const byId = recipeById.get(String(skill.registryId));
            if (byId) return byId;
        }
        const bySide = recipeByName.get(String(skill.name || '').trim().toLowerCase());
        if (!bySide) return null;
        // Never cross-apply a same-named passive across sides: two units on
        // opposite teams can both be "Goblin" or share a generic trait name.
        return bySide.get(side) || null;
    };
    let changed = 0;
    for (const unit of state?.units || []) {
        for (const skill of unit?.skills || []) {
            if (!isPassiveRecipePending(skill)) continue;
            const recipe = recipeForSkill(skill, unit.side || 'enemy');
            if (!recipe) continue;
            skill.trigger = normalizePassiveTrigger(recipe.trigger);
            skill.effectTemplate = recipe.effectTemplate;
            skill.registryId = recipe.registryId || skill.registryId || '';
            skill.registryStatus = 'resolved';
            changed += 1;
        }
    }
    return changed;
}

/**
 * Compile one pending passive on a running board (click-to-retry). Applies and
 * persists the recipe immediately; it does not touch any other skill. Callers
 * own the guards (active state, matching chat, not busy, narrator idle).
 * @param {object} state
 * @param {string} unitId
 * @param {string} skillId
 * @param {Record<string, any>} settings
 * @param {{ signal?: AbortSignal, mode?: 'tactical'|'traditional', chatId?: string }} [options]
 * @returns {Promise<{ ok: boolean, changed?: boolean, alreadyResolved?: boolean, flavour?: boolean, trigger?: object, effects?: object[], error?: string }>}
 */
export async function resolvePassiveSkillWithAgent(state, unitId, skillId, settings, options = {}) {
    const unit = (Array.isArray(state?.units) ? state.units : []).find(candidate => candidate.id === unitId);
    const skill = (unit?.skills || []).find(candidate => candidate.id === skillId);
    if (!unit || !skill) return { ok: false, error: 'That passive is no longer on the board.' };
    if (state?.status && state.status !== 'active') return { ok: false, error: 'That encounter is no longer active.' };
    if (skill.passive !== true) return { ok: false, error: 'Only passive abilities can be re-resolved.' };
    if (isPassiveRecipeResolved(skill)) return { ok: true, alreadyResolved: true, changed: false };
    const chatId = options.chatId || getActiveChatId();
    try {
        const existingEntry = findSkillRegistryEntry(settings, skill.name, { ownerName: unit.name });
        const entry = existingEntry || {
            name: skill.name,
            type: 'ability',
            brief: skill.description || '',
            owners: [{ type: unit.side === 'enemy' ? 'enemy' : 'character', name: unit.name }],
            mechanics: {
                kind: skill.kind,
                resource: skill.resource,
                range: skill.range,
                damage: skill.damage,
                heal: skill.heal,
                target: skill.target,
            },
        };
        const compiled = await resolvePassiveRecipeWithAgent(entry, settings, {
            signal: options.signal,
            mode: options.mode,
            casterId: unit.id || '',
            casterName: unit.name || '',
        });
        if (!compiled.ok) return { ok: false, error: compiled.error || 'The passive resolver failed.' };
        const remembered = rememberPassiveResolution(settings, entry, compiled.trigger, compiled.effects);
        const stored = remembered.effects;
        const effects = Array.isArray(stored) && stored.length ? stored : compiled.effects;
        skill.trigger = normalizePassiveTrigger(remembered.entry?.mechanics?.trigger || compiled.trigger);
        skill.effectTemplate = Array.isArray(effects) ? effects : [];
        skill.registryId = remembered.entry?.id || skill.registryId || '';
        skill.registryStatus = 'resolved';
        markSkillRegistryDirty(chatId);
        try {
            persistSkillRegistry(settings, chatId, { force: false });
        } catch (error) {
            if (settings?.debugMode) console.warn('[RPG Tracker] Passive recipe persistence failed:', error);
        }
        return {
            ok: true,
            changed: true,
            flavour: !skill.effectTemplate.length,
            trigger: skill.trigger,
            effects: skill.effectTemplate,
        };
    } catch (error) {
        return { ok: false, error: String(error?.message || error) };
    }
}

/**
 * Resolve one special ability/item into engine primitives. Called only when a
 * `kind: 'special'` skill or item is actually used, so ordinary combat spends
 * no extra tokens.
 *
 * @param {object} state
 * @param {object} caster
 * @param {{ kind: 'skill'|'item', name: string, description: string, area?: object }} source
 * @param {object|null} target
 * @param {Record<string, any>} settings
 * @param {{ signal?: AbortSignal, mode?: 'tactical'|'traditional', targets?: object[], area?: object, anchor?: object, areaCells?: object[], maxEffects?: number, allowedTargetIds?: string[] }} [options]
 * @returns {Promise<{ ok: boolean, effects?: object[], log?: string, error?: string }>}
 */
export async function resolveSpecialEffectWithAgent(state, caster, source, target, settings, options = {}) {
    if (!state || !caster || !source) return { ok: false, error: 'Missing special ability context.' };
    const mode = options.mode === 'traditional' ? 'traditional' : 'tactical';
    const chatId = getActiveChatId();
    const ownsChat = createChatCommitGuard(chatId, getActiveChatId, { signal: options.signal });
    const targets = Array.isArray(options.targets)
        ? options.targets.filter(unit => unit && !unit.defeated && !unit.fled)
        : (target ? [target] : []);
    const area = mode === 'traditional' ? null : normalizeArea(options.area ?? source.area ?? source.aoe);
    const areaTargets = area ? targets : [];
    const allowedTargetIds = Array.isArray(options.allowedTargetIds)
        ? options.allowedTargetIds.map(String)
        : (area
            ? [...new Set(areaTargets.map(unit => unit.id))]
            : [caster.id, target?.id].filter(Boolean).map(String));
    const maxEffects = Math.max(
        1,
        Math.min(64, Number(options.maxEffects) || (area ? Math.min(24, 6 * Math.max(1, areaTargets.length)) : 6)),
    );
    const payload = {
        ability: {
            kind: source.kind,
            name: String(source.name || 'Special ability'),
            description: String(source.description || '').slice(0, 700),
            resource: normalizeWillpowerResource(source.resource, 'hp'),
            willpowerOutcome: normalizeWillpowerOutcome(source.willpowerOutcome ?? source.willOutcome, 'defeat'),
            area: mode === 'traditional' ? null : area,
        },
        caster: compactSpecialUnit(caster),
        target: target ? compactSpecialUnit(target) : null,
        battlefield: mode === 'traditional'
            ? {
                mode: 'traditional',
                grid: 'none',
                terrain: 'none',
                units: state.units.filter(unit => !unit.defeated && !unit.fled).map(compactSpecialUnit),
            }
            : {
                rows: state.grid.rows,
                cols: state.grid.cols,
                terrainLegend: Object.fromEntries(Object.entries(TC_TERRAIN_CHARS).map(([char, id]) => [id, TC_TERRAIN[id]?.label || id])),
                terrain: state.terrain.map(row => row.map(id => terrainChar(id)).join('')),
                units: state.units.filter(unit => !unit.defeated && !unit.fled).map(compactSpecialUnit),
            },
        ...(mode === 'traditional' ? {} : {
            areaTargets: areaTargets.map(compactSpecialUnit),
            anchor: options.anchor || null,
            areaCells: Array.isArray(options.areaCells) ? options.areaCells.slice(0, 169) : [],
        }),
        rules: {
            actorSide: caster.side,
            willpower: 'Willpower is separate from HP. To break Willpower, apply damage with resource "willpower". Set willpowerOutcome on the damage effect. A defeat effect is only legal after Willpower is already 0.',
            permanentEnemyEffects: 'Permanent transformations are disabled for enemy-authored specials. Use temporary transformations unless the source is a player unit.',
            ...(mode === 'traditional' ? {} : {
                areaTargets: 'When ability.area is present, unit-targeted effects must use ids from areaTargets only. Apply the effect to each affected unit as appropriate. Do not damage allies unless friendlyFire is true.',
            }),
        },
        limits: { maxEffects },
    };
    try {
        const raw = await sendStateRequest(
            requestSettingsFor(settings, mode),
            String(mode === 'traditional'
                ? (settings?.traditionalCombatSpecialPrompt || DEFAULT_TRADITIONAL_SPECIAL_RESOLUTION_PROMPT)
                : (settings?.tacticalCombatSpecialPrompt || DEFAULT_TACTICAL_SPECIAL_RESOLUTION_PROMPT)),
            `## SPECIAL ABILITY\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n\nReturn only the JSON object with "log" and "effects".`,
            options.signal || null,
            { stream: false, debugSource: mode === 'traditional' ? 'Traditional Combat Special' : 'Tactical Combat Special' },
        );
        if (!ownsChat()) return { ok: false, error: 'The active chat changed.' };
        const parsed = parseTacticalResponse(raw, 'effects');
        if (!parsed.value) return { ok: false, error: parsed.error || 'The resolver returned no JSON.' };
        const normalized = normalizeSpecialEffects(parsed.value, state, {
            theater: mode === 'traditional',
            maxEffects,
            allowedTargetIds,
            areaCells: options.areaCells,
        });
        await fillPlayerTransformationLoadouts(state, normalized.effects, caster, source, settings, {
            mode,
            signal: options.signal,
        });
        if (!ownsChat()) return { ok: false, error: 'The active chat changed.' };
        if (!normalized.effects.length) {
            return { ok: false, error: normalized.rejected.join(' ') || 'The resolver returned no usable effects.' };
        }
        return { ok: true, effects: normalized.effects, log: normalized.log };
    } catch (error) {
        return { ok: false, error: String(error?.message || error) };
    }
}

/**
 * Resolve a declared special through the campaign registry first. A stored
 * recipe is expanded deterministically; only an unknown special reaches the AI
 * resolver, and its successful result is recorded for all later uses.
 *
 * @param {object} state
 * @param {object} prepared result of prepareSpecialAction
 * @param {{ kind?: 'skill'|'item', name: string, description?: string, resource?: string, willpowerOutcome?: string, area?: object, target?: string, damage?: string, heal?: string, willpowerDamage?: string, maxUses?: number, effectTemplate?: object[], registryId?: string, save?: string, range?: number }} source
 * @param {Record<string, any>} settings
 * @param {{ signal?: AbortSignal, mode?: 'tactical'|'traditional', allowAiFallback?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, effects?: object[], log?: string, error?: string, fromRegistry?: boolean, fromTemplate?: boolean }>}
 */
export async function resolveSpecialSource(state, prepared, source, settings, options = {}) {
    if (!state || !prepared?.ok || !prepared?.unit) {
        return { ok: false, error: prepared?.error || 'The special action could not be prepared.' };
    }
    const mode = options.mode === 'traditional' ? 'traditional' : 'tactical';
    const caster = prepared.unit;
    const targets = Array.isArray(prepared.targets) && prepared.targets.length
        ? prepared.targets.filter(unit => unit && !unit.defeated && !unit.fled)
        : (prepared.target ? [prepared.target] : []);
    const targetIds = targets.map(unit => unit.id).filter(Boolean);
    const friendlyIds = [];
    const hostileIds = [];
    for (const target of targets) {
        if (hostileTo(caster, target)) hostileIds.push(target.id);
        else if (target.id !== caster.id) friendlyIds.push(target.id);
        else friendlyIds.push(target.id);
    }
    const allowedTargetIds = allowedSpecialTargetIds(prepared);
    const maxEffects = Math.max(
        1,
        Math.min(64, Number(options.maxEffects) || (prepared.area
            ? Math.min(24, 6 * Math.max(1, targets.length))
            : 6)),
    );
    const anchor = prepared.anchor
        || (prepared.target && Number.isFinite(Number(prepared.target.x))
            ? { x: Number(prepared.target.x), y: Number(prepared.target.y) }
            : (Number.isFinite(Number(caster.x)) ? { x: Number(caster.x), y: Number(caster.y) } : null));
    const registry = getSkillRegistry(settings);
    let entry = null;
    if (source?.registryId) {
        entry = Object.values(registry.skills || {}).find(candidate => candidate.id === source.registryId) || null;
    }
    if (!entry) {
        entry = findSkillRegistryEntry(registry, source?.name || prepared.label || '', {
            ownerName: caster.name,
        });
    }
    const registryTemplate = entry?.mechanics?.effectTemplate?.length
        ? entry.mechanics.effectTemplate
        : null;
    const sourceTemplate = Array.isArray(source?.effectTemplate) && source.effectTemplate.length
        ? source.effectTemplate
        : null;
    let template = registryTemplate || sourceTemplate;
    const incompleteForm = (template || []).find(effect => effect?.formId
        && registry.forms?.[effect.formId]?.incomplete === true);
    if (incompleteForm) {
        // A previous friendly transformation could not generate a loadout. Do not
        // freeze that partial form; retry the loadout authoring once.
        template = null;
    }
    if (template?.length) {
        const expanded = resolveEffectTemplate(template, {
            casterId: caster.id,
            casterName: caster.name,
            casterX: caster.x,
            casterY: caster.y,
            targetId: prepared.target?.id || caster.id,
            targetName: prepared.target?.name || '',
            targetIds,
            friendlyIds,
            hostileIds,
            anchor,
            forms: registry.forms,
        });
        const missingForm = expanded.find(effect => effect?.type === 'transform'
            && effect.formId
            && !effect.name
            && effect.maxHp == null
            && effect.ac == null
            && !Array.isArray(effect.skills));
        if (missingForm) {
            return {
                ok: false,
                error: `The registered transformation form "${missingForm.formId}" is missing from the Skill Registry.`,
                fromRegistry: !!registryTemplate,
                fromTemplate: true,
            };
        }
        const normalized = normalizeSpecialEffects({ effects: expanded }, state, {
            theater: mode === 'traditional',
            maxEffects: Math.max(maxEffects, expanded.length),
            allowedTargetIds,
            areaCells: prepared.areaCells,
        });
        if (!normalized.effects.length) {
            return {
                ok: false,
                error: normalized.rejected.join(' ') || `${source?.name || 'The special ability'} has no legal registered effect in this situation.`,
                fromRegistry: !!registryTemplate,
                fromTemplate: true,
            };
        }
        if (!registryTemplate && sourceTemplate) {
            try {
                rememberSpecialResolution(settings, prepared, source, normalized.effects, { force: false });
                markSkillRegistryDirty(getActiveChatId());
            } catch (error) {
                if (settings?.debugMode) {
                    console.warn('[RPG Tracker] Could not record authored special template:', error);
                }
            }
        }
        return {
            ok: true,
            effects: normalized.effects,
            log: '',
            fromRegistry: !!registryTemplate,
            fromTemplate: true,
        };
    }
    if (options.allowAiFallback === false) {
        return { ok: false, error: `${source?.name || 'The special ability'} has no deterministic recipe.` };
    }
    const resolved = await resolveSpecialEffectWithAgent(
        state,
        caster,
        {
            ...source,
            kind: source?.kind || 'skill',
            name: source?.name || prepared.label || 'Special ability',
            description: source?.description || '',
            resource: source?.resource,
            willpowerOutcome: source?.willpowerOutcome,
            area: source?.area ?? prepared.area,
            target: source?.target,
            damage: source?.damage,
            heal: source?.heal,
            willpowerDamage: source?.willpowerDamage,
            maxUses: source?.maxUses,
        },
        prepared.target,
        settings,
        {
            signal: options.signal,
            mode,
            targets,
            area: prepared.area,
            anchor: prepared.anchor,
            areaCells: prepared.areaCells,
            maxEffects,
            allowedTargetIds,
        },
    );
    if (!resolved.ok) return { ok: false, error: resolved.error || 'The special resolver failed.' };
    try {
        rememberSpecialResolution(settings, prepared, source, resolved.effects || [], {
            force: options.force === true,
        });
        markSkillRegistryDirty(getActiveChatId());
    } catch (error) {
        if (settings?.debugMode) {
            console.warn('[RPG Tracker] Could not record special resolution:', error);
        }
    }
    return {
        ok: true,
        effects: resolved.effects || [],
        log: resolved.log || '',
        fromRegistry: false,
        fromTemplate: false,
    };
}

function isAdjacentEnough(state, unit, target) {
    if (state?.theater) return true;
    if (chebyshev(unit, target) > (Number(unit.attackRange) || 1)) return false;
    return (Number(unit.attackRange) || 1) <= 1 || hasLineOfSight(state, unit, target);
}

function chooseStrategicCell(state, unit, target) {
    const reachable = computeReachableCells(state, unit);
    let best = null;
    for (const [key, cost] of reachable.entries()) {
        const [x, y] = key.split(',').map(Number);
        const distance = Math.max(Math.abs(x - target.x), Math.abs(y - target.y));
        const terrain = getTerrain(state, x, y);
        let score = distance * 10 + cost;
        if (distance <= (Number(unit.attackRange) || 1)) score -= 100;
        if (terrain.cover) score -= 4;
        if (terrain.attackBonus > 0) score -= 3;
        if (terrain.id === 'hazard') score += 12;
        if (!best || score < best.score) best = { x, y, score, distance, cost };
    }
    return best;
}

function chooseBestAreaAttack(state, caster, unit, targets) {
    let best = null;
    for (const skill of unit.skills || []) {
        const area = normalizeArea(skill.area);
        if (skill.kind !== 'attack' || !area || !hasUses(skill, caster)) continue;
        if (skill.bonusAction ? unit.bonusUsed : unit.actionUsed) continue;
        const anchors = area.origin === 'self'
            ? [{ targetId: unit.id, cell: { x: caster.x, y: caster.y } }]
            : targets.map(target => ({ targetId: target.id, cell: { x: target.x, y: target.y } }));
        for (const anchor of anchors) {
            const result = getAreaTargets(state, caster, skill, anchor.cell, { allowEmpty: false });
            if (!result.ok) continue;
            const hostiles = result.targets.filter(target => hostileTo(unit, target));
            if (hostiles.length < 2) continue;
            if (result.targets.some(target => !hostileTo(unit, target))) continue;
            const score = hostiles.length * 100 + Math.max(0, Number(skill.damage ? 1 : 0));
            if (!best || score > best.score) {
                best = { skill, anchor, targets: hostiles, score };
            }
        }
    }
    return best;
}

/**
 * Deterministic local tactics. Returns declarative actions (does not mutate).
 * @param {object} state
 * @param {string[]} unitIds
 * @param {{ rng?: () => number, allowMove?: boolean, theater?: boolean }} [options]
 * @returns {object[]}
 */
export function buildLocalAiActions(state, unitIds, options = {}) {
    const actions = [];
    const ids = Array.isArray(unitIds) ? unitIds : [];
    const allowMove = options.allowMove !== false;
    const theater = options.theater === true || state?.theater === true;
    const catalog = Array.isArray(options.catalog) ? options.catalog : null;
    const canUse = (type) => !catalog || catalog.some(entry => entry.type === type && entry.enabled !== false);
    for (const unitId of ids) {
        const unit = state.units.find(candidate => candidate.id === unitId);
        if (!unit || unit.defeated || unit.fled || unit.downed || unit.doneForRound || unit.observing || unit.surrendered) continue;
        const allTargets = livingUnits(state).filter(target => target.id !== unit.id && !target.observing && !target.surrendered && hostileTo(unit, target));
        if (!allTargets.length) {
            if (canUse('wait')) actions.push({ type: 'wait', unitId: unit.id });
            continue;
        }
        const isMeleeBasic = (Number(unit.attackRange) || 1) <= 1;
        const targets = theater && isMeleeBasic
            ? allTargets.filter(t => (t.row || 'front') !== 'back' || !hasFrontlineScreen(state, t.side))
            : allTargets;
        const activeTargets = targets.length ? targets : allTargets;
        activeTargets.sort((a, b) => {
            const da = theater ? 0 : chebyshev(unit, a);
            const db = theater ? 0 : chebyshev(unit, b);
            const durabilityA = Number(a.hp || 0) + Number(a.willpower || 0) * 0.5;
            const durabilityB = Number(b.hp || 0) + Number(b.willpower || 0) * 0.5;
            return da - db || durabilityA - durabilityB;
        });
        const target = activeTargets[0];

        let actionUsed = !!unit.actionUsed;
        let bonusUsed = !!unit.bonusUsed;
        let performed = false;

        // In Traditional mode, fragile ranged/caster units shift to Back Row if a frontline ally exists.
        if (theater && canUse('switch_row') && !bonusUsed && (Number(unit.attackRange) || 1) >= 3 && (unit.row || 'front') === 'front') {
            const hasFrontAlly = livingUnits(state).some(u => u.id !== unit.id && !hostileTo(unit, u) && (u.row || 'front') === 'front');
            if (hasFrontAlly) {
                actions.push({ type: 'switch_row', unitId: unit.id, row: 'back' });
                bonusUsed = true;
                performed = true;
            }
        }

        // Stabilize an adjacent/theater downed ally if safe.
        if (canUse('stabilize') && !actionUsed) {
            const downedAlly = (state.units || []).find(other =>
                other.id !== unit.id
                && other.downed
                && !other.defeated
                && !other.fled
                && !other.observing
                && !other.surrendered
                && !other.stabilized
                && !hostileTo(unit, other)
                && (theater || chebyshev(unit, other) <= 1));
            if (downedAlly) {
                actions.push({ type: 'stabilize', unitId: unit.id, targetId: downedAlly.id });
                actionUsed = true;
                performed = true;
            }
        }

        // Low-health / low-Willpower self-heal before engaging.
        if (canUse('skill') && !actionUsed && unit.hp <= unit.maxHp * 0.35) {
            const heal = (unit.skills || []).find(skill =>
                skill.kind === 'heal'
                && hasUses(skill, unit)
                && skill.resource !== 'willpower');
            if (heal && (!heal.bonusAction || !bonusUsed)) {
                actions.push({ type: 'skill', unitId: unit.id, skillId: heal.id, targetId: unit.id });
                if (heal.bonusAction) bonusUsed = true;
                else actionUsed = true;
                performed = true;
            }
        }
        if (canUse('skill') && !actionUsed && Number(unit.maxWillpower) > 0 && unit.willpower <= unit.maxWillpower * 0.35) {
            const heal = (unit.skills || []).find(skill =>
                skill.kind === 'heal'
                && hasUses(skill, unit)
                && skill.resource === 'willpower');
            if (heal && (!heal.bonusAction || !bonusUsed)) {
                actions.push({ type: 'skill', unitId: unit.id, skillId: heal.id, targetId: unit.id });
                if (heal.bonusAction) bonusUsed = true;
                else actionUsed = true;
                performed = true;
            }
        }

        let moved = false;
        const projected = { ...unit };
        if (!theater && allowMove && canUse('move') && !isAdjacentEnough(state, projected, target) && unit.movementUsed < unit.speed) {
            const best = chooseStrategicCell(state, unit, target);
            if (best && (best.x !== unit.x || best.y !== unit.y)) {
                actions.push({ type: 'move', unitId: unit.id, to: { x: best.x, y: best.y } });
                projected.x = best.x;
                projected.y = best.y;
                moved = true;
                performed = true;
            }
        }

        if (canUse('skill') && !actionUsed) {
            const areaAttack = chooseBestAreaAttack(
                state,
                projected,
                { ...unit, actionUsed, bonusUsed },
                activeTargets,
            );
            if (areaAttack) {
                actions.push({
                    type: 'skill',
                    unitId: unit.id,
                    skillId: areaAttack.skill.id,
                    targetId: areaAttack.anchor.targetId,
                });
                if (areaAttack.skill.bonusAction) bonusUsed = true;
                else actionUsed = true;
                performed = true;
            }
        }

        if (!actionUsed && isAdjacentEnough(state, projected, target)) {
            const willpowerSkill = canUse('skill') ? (unit.skills || []).find(skill =>
                skill.kind === 'attack'
                && skill.resource === 'willpower'
                && hasUses(skill, unit)
                && (skill.bonusAction ? !bonusUsed : !actionUsed)
                && (theater || (chebyshev(projected, target) <= (Number(skill.range) || 1)
                    && ((Number(skill.range) || 1) <= 1 || hasLineOfSight(state, projected, target))))) : null;
            if (willpowerSkill && Number(target.maxWillpower) > 0) {
                actions.push({ type: 'skill', unitId: unit.id, skillId: willpowerSkill.id, targetId: target.id });
                if (willpowerSkill.bonusAction) bonusUsed = true;
                else actionUsed = true;
                performed = true;
            } else if (canUse('attack')) {
                actions.push({ type: 'attack', unitId: unit.id, targetId: target.id });
                actionUsed = true;
                performed = true;
            } else if (canUse('skill')) {
                const attackSkill = (unit.skills || []).find(skill => skill.kind === 'attack' && hasUses(skill, unit));
                if (attackSkill) {
                    actions.push({ type: 'skill', unitId: unit.id, skillId: attackSkill.id, targetId: target.id });
                    actionUsed = true;
                    performed = true;
                }
            }
        } else if (!actionUsed && !theater && moved && allowMove && canUse('dash')) {
            // Still out of attack range after moving — Dash to close the gap.
            actions.push({ type: 'dash', unitId: unit.id });
            actionUsed = true;
            performed = true;
        } else if (!actionUsed && !moved && canUse('defend')) {
            actions.push({ type: 'defend', unitId: unit.id });
            actionUsed = true;
            performed = true;
        }

        // Every unit must produce at least one action so the batch is complete.
        if (!performed && canUse('wait')) actions.push({ type: 'wait', unitId: unit.id });
    }
    return actions;
}

export function allowedSpecialTargetIds(prepared) {
    const targets = Array.isArray(prepared?.targets)
        ? prepared.targets
        : (prepared?.target ? [prepared.target] : []);
    if (!prepared?.area) {
        return [...new Set([prepared?.unit?.id, prepared?.target?.id].filter(Boolean).map(String))];
    }
    // Area support effects already include the caster when they are inside the
    // self-centered aura or target burst. Never add the caster unconditionally:
    // that would let a heal burst reach a caster standing outside it.
    return [...new Set(targets.map(target => target.id).filter(Boolean).map(String))];
}

async function executeAgentAction(state, action, settings, options = {}) {
    const unit = state.units.find(candidate => candidate.id === action.unitId);
    const skill = action.skillId
        ? (unit?.skills || []).find(entry => entry.id === action.skillId || entry.name === action.skillId)
        : null;
    const item = action.itemId
        ? (unit?.items || []).find(entry => entry.id === action.itemId || entry.name === action.itemId)
        : null;
    const isSpecial = skill?.kind === 'special' || item?.kind === 'special';
    if (!isSpecial) {
        const result = applyAction(state, action, {
            rng: options.rng,
            actorSide: 'agent',
            source: 'agent',
        });
        return { result, special: false, applied: result.ok ? [{ action }] : [] };
    }

    const prepared = prepareSpecialAction(state, action, { actorSide: 'agent' });
    if (!prepared.ok) {
        return { result: { ok: false, error: prepared.error }, special: true, applied: [] };
    }
    const source = prepared.skill || prepared.item;
    const resolved = await resolveSpecialSource(state, prepared, {
        kind: prepared.skill ? 'skill' : 'item',
        name: source.name,
        description: source.description || '',
        resource: source.resource,
        willpowerOutcome: source.willpowerOutcome,
        area: source.area,
        target: source.target,
        damage: source.damage,
        heal: source.heal,
        willpowerDamage: source.willpowerDamage,
        maxUses: source.maxUses,
        effectTemplate: source.effectTemplate,
        registryId: source.registryId,
        save: source.save,
        range: source.range,
    }, settings, {
        signal: options.signal,
        mode: options.mode,
    });
    if (!resolved.ok) {
        return { result: { ok: false, error: resolved.error || 'The special resolver failed.' }, special: true, applied: [] };
    }
    const effects = resolved.effects || [];
    const log = resolved.log || '';
    const result = applySpecialEffects(state, effects, {
        casterId: prepared.unit.id,
        skillId: prepared.skill?.id,
        itemId: prepared.item?.id,
        label: source.name,
        narrative: log,
        rng: options.rng,
        maxEffects: Math.max(32, effects.length),
    });
    return {
        result: { ok: result.ok, error: result.error, ended: result.ended, applied: result.applied, rejected: result.rejected },
        special: true,
        applied: result.ok ? [{ action, effects: result.applied }] : [],
    };
}

function maybeDeclareBossTelegraph(state, boss) {
    if (!state || state.status !== 'active' || !boss || boss.defeated || boss.fled || boss.downed) return;
    if (!boss.isBoss || !boss.bossMeta || boss.bossMeta.activeTelegraph) return;
    if (!isBossOutnumbered(state, boss)) return;
    const round = Number(state.round) || 1;
    if (round < 2 || (!boss.bossMeta.bloodiedTriggered && round % 2 !== 0)) return;
    const hostiles = livingUnits(state).filter(u => hostileTo(boss, u));
    if (!hostiles.length) return;
    const primary = hostiles[0];
    const teleSkill = (boss.skills || []).find(s => s.telegraphed)
        || (boss.skills || []).find(s => s.kind === 'attack' && s.area)
        || null;
    if (state.theater) {
        const frontCount = hostiles.filter(u => (u.row || 'front') === 'front').length;
        const targetRow = frontCount > 0 ? 'front' : 'back';
        declareBossTelegraph(state, boss, {
            name: teleSkill?.name || 'Crushing Sweep',
            row: targetRow,
            damage: teleSkill?.damage || boss.damage || '2d8+4',
            damageType: teleSkill?.damageType || boss.damageType || 'bludgeoning',
            save: teleSkill?.save || 'ref',
        });
        return;
    }
    const cells = [];
    for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
            const x = Number(primary.x) + dx;
            const y = Number(primary.y) + dy;
            if (x >= 0 && y >= 0 && state.grid && x < state.grid.cols && y < state.grid.rows) {
                cells.push({ x, y });
            }
        }
    }
    if (cells.length) {
        declareBossTelegraph(state, boss, {
            name: teleSkill?.name || 'Telegraphed Slam',
            cells,
            damage: teleSkill?.damage || boss.damage || '2d8+4',
            damageType: teleSkill?.damageType || boss.damageType || 'bludgeoning',
            save: teleSkill?.save || 'ref',
        });
    }
}

/**
 * Run one enemy/ally activation batch: ask the agent, interpret its actions,
 * and fill any unhandled units with the local tactics fallback.
 *
 * @param {object} state
 * @param {string[]} unitIds
 * @param {Record<string, any>} settings
 * @param {{ signal?: AbortSignal, rng?: () => number, catalog?: object[], mode?: 'tactical'|'traditional', prompts?: object, allowMove?: boolean }} [options]
 * @returns {Promise<{ source: string, applied: object[], rejected: object[], ended: boolean, error: string, attempts: number }>}
 */
export async function runAgentTurn(state, unitIds, settings, options = {}) {
    const mode = options.mode === 'traditional' ? 'traditional' : 'tactical';
    const ids = (Array.isArray(unitIds) ? unitIds : []).filter(id => {
        const unit = state.units.find(candidate => candidate.id === id);
        return unit && !unit.defeated && !unit.fled && !unit.downed && !unit.observing && !unit.surrendered;
    });
    if (!ids.length) return { source: 'none', applied: [], rejected: [], ended: state.status !== 'active', error: '', attempts: 0 };

    const runChatId = getActiveChatId();
    const ownsRun = () => String(getActiveChatId() || '') === String(runChatId || '');
    const catalogResult = getActionCatalog(settings, mode === 'traditional' ? 'traditionalCombatActionCatalogJson' : 'tacticalCombatActionCatalogJson');
    const catalog = options.catalog || catalogResult.catalog;
    const responses = await requestAgentActions(state, ids, settings, { ...options, catalog, mode });
    if (!ownsRun()) {
        return { source: 'cancelled', applied: [], rejected: [], ended: false, error: 'The active chat changed.', attempts: responses.attempts };
    }
    if (options.signal?.aborted) {
        return { source: 'cancelled', applied: [], rejected: [], ended: false, error: 'Agent turn cancelled.', attempts: responses.attempts };
    }

    let source = 'agent';
    let actions = responses.actions || [];
    let rejected = [...(responses.rejected || [])];
    let error = responses.error || '';
    if (!responses.ok || !actions.length) {
        actions = buildLocalAiActions(state, ids, options);
        source = 'local';
        if (!error) error = responses.error || 'The agent returned no usable actions; local tactics took over.';
    }

    const allowed = new Set(ids);
    const applied = [];
    const actedUnitIds = [];
    const engineRejected = [];
    const maxSpecialResolutions = maxSpecialResolutionsFor(settings, mode);
    let specialResolutions = 0;
    let attempts = responses.attempts;
    const executeBatch = async (batch) => {
        for (const action of batch) {
            if (state.status !== 'active') break;
            if (!allowed.has(action.unitId)) {
                rejected.push({ action, error: `Unit "${action.unitId}" is not in the units-to-move list.` });
                continue;
            }
            const unit = state.units.find(candidate => candidate.id === action.unitId);
            const skill = action.skillId
                ? (unit?.skills || []).find(entry => entry.id === action.skillId || entry.name === action.skillId)
                : null;
            const item = action.itemId
                ? (unit?.items || []).find(entry => entry.id === action.itemId || entry.name === action.itemId)
                : null;
            const isSpecial = skill?.kind === 'special' || item?.kind === 'special';
            const deterministicSpecial = isSpecial && hasDeterministicSpecialRecipe(settings, skill || item);
            if (isSpecial && !deterministicSpecial && specialResolutions >= maxSpecialResolutions) {
                rejected.push({ action, error: `Special resolution limit reached (${maxSpecialResolutions} per activation).` });
                continue;
            }
            if (isSpecial && !deterministicSpecial) specialResolutions += 1;
            const executed = await executeAgentAction(state, action, settings, options);
            if (executed.result.ok) {
                applied.push(...executed.applied);
                if (!actedUnitIds.includes(action.unitId)) actedUnitIds.push(action.unitId);
            } else {
                const entry = { action, error: executed.result.error || 'Rejected.' };
                rejected.push(entry);
                engineRejected.push(entry);
            }
        }
    };

    await executeBatch(actions);

    let acted = new Set(actedUnitIds);
    let missing = ids.filter(id => !acted.has(id));
    // One corrective agent call after the local engine rejects actions. This is
    // cheaper and more reliable than immediately replacing the model with local
    // tactics, while still bounded to a single retry.
    if (source === 'agent' && state.status === 'active' && engineRejected.length && missing.length) {
        const correction = engineRejected.slice(0, 8)
            .map(entry => `- ${entry.action?.unitId || 'unknown unit'} (${entry.action?.type || 'action'}): ${entry.error}`)
            .join('\n');
        const corrected = await requestAgentActions(state, missing, settings, {
            ...options,
            catalog,
            mode,
            prompts: undefined,
            correction: `The engine rejected these declared actions:\n${correction}\nUse only legal target ids, current resources, and the action vocabulary.`,
        });
        attempts += corrected.attempts || 0;
        if (ownsRun() && !options.signal?.aborted) {
            if (corrected.ok && corrected.actions?.length) {
                rejected.push(...(corrected.rejected || []));
                await executeBatch(corrected.actions);
            } else if (corrected.error) {
                error = corrected.error;
            }
        }
        acted = new Set(actedUnitIds);
        missing = ids.filter(id => !acted.has(id));
    }

    if (missing.length && state.status === 'active') {
        const fallbackActions = buildLocalAiActions(state, missing, options);
        const secondPass = interpretActions(state, fallbackActions, {
            unitIds: missing,
            actorSide: 'agent',
            source: 'agent',
            rng: options.rng,
        });
        source = source === 'local' ? 'local' : 'mixed';
        applied.push(...secondPass.applied);
        rejected.push(...secondPass.rejected);
    }

    if (state.status === 'active') {
        for (const id of ids) {
            const unit = state.units.find(candidate => candidate.id === id);
            maybeDeclareBossTelegraph(state, unit);
        }
    }

    return {
        source,
        applied,
        rejected,
        ended: state.status !== 'active',
        error,
        attempts,
    };
}

/**
 * Small probe used by the settings "Test connection" button.
 * @param {Record<string, any>} settings
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
export async function probeCombatAgent(settings, signal = null) {
    try {
        const raw = await sendStateRequest(
            tacticalRequestSettings(settings),
            'You are a connection probe. Reply with exactly {"actions":[]} and nothing else.',
            'Reply with {"actions":[]}.',
            signal,
            { stream: false, debugSource: 'Tactical Combat Probe' },
        );
        const parsed = parseActionsResponse(raw);
        if (parsed.error) return { ok: false, message: parsed.error };
        return { ok: true, message: 'Combat agent responded with a valid action list.' };
    } catch (error) {
        return { ok: false, message: String(error?.message || error) };
    }
}
