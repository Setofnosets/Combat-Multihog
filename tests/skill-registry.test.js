import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sendStateRequest } = vi.hoisted(() => ({ sendStateRequest: vi.fn() }));
vi.mock('../llm-client.js', () => ({ sendStateRequest }));

import {
    MAX_REGISTRY_RACES,
    buildSkillCatalog,
    canonicalizeSpecialEffects,
    createEmptySkillRegistry,
    deleteSkillRace,
    findSkillClass,
    findSkillForm,
    findSkillRace,
    findSkillRegistryEntry,
    mergeSkillRegistries,
    normalizeSkillClass,
    normalizeSkillForm,
    normalizeSkillRace,
    normalizeSkillRegistry,
    registerSkillsFromUnits,
    rememberPassiveResolution,
    rememberSpecialResolution,
    upsertSkillClass,
    upsertSkillForm,
    upsertSkillRace,
    upsertSkillRegistryEntry,
} from '../src/features/skill-registry/skill-registry.js';
import { buildEncounterRequestPayload, resolveAgentEncounterPassives, resolvePassiveRecipeWithAgent, resolvePassiveSkillWithAgent, resolveSpecialSource, normalizeEncounterPayload, runAgentTurn } from '../src/features/tactical-combat/tactical-combat-agent.js';
import { isPassiveRecipePending, PASSIVE_ACTION_LIST, PASSIVE_ATTACK_LIST, PASSIVE_EVENTS, PASSIVE_EVENT_LIST, PASSIVE_LIMIT_LIST } from '../src/features/tactical-combat/tactical-combat-passives.js';
import {
    buildEncounterFromContext,
    collectEncounterContext,
    mergeAgentEncounterPassives,
} from '../src/features/tactical-combat/tactical-combat-context.js';
import {
    applySpecialEffects,
    createEncounterState,
    getUnitById,
    prepareSpecialAction,
    resolveEffectTemplate,
    restoreCombatScopedState,
} from '../src/features/tactical-combat/tactical-combat-engine.js';

function makeState() {
    const state = createEncounterState({
        seed: 21,
        grid: { rows: 8, cols: 8 },
        terrainRows: Array.from({ length: 8 }, () => '........'),
        turnStyle: 'phase',
        movement: 6,
        units: [
            { id: 'pc-1', name: 'Aria', side: 'player', maxHp: 30, hp: 30, ac: 14, attackBonus: 5, damage: '1d8+2' },
            { id: 'enemy-2', name: 'Goblin', side: 'enemy', maxHp: 14, hp: 14, ac: 12, attackBonus: 3, damage: '1d6' },
        ],
    });
    state.units[0].x = 1;
    state.units[0].y = 1;
    state.units[1].x = 3;
    state.units[1].y = 1;
    return state;
}

function makeSettings() {
    return {
        skillRegistry: createEmptySkillRegistry(),
        tacticalCombatAgentPrompt: 'agent',
        tacticalCombatSpecialPrompt: 'special',
        traditionalCombatSpecialPrompt: 'special',
        tacticalCombatConnectionSource: 'default',
        tacticalCombatMaxTokens: 4000,
    };
}

describe('passive compiler', () => {
    it('compiles a prose passive and caches the trigger/effect recipe', async () => {
        sendStateRequest.mockReset();
        sendStateRequest.mockResolvedValue(JSON.stringify({
            trigger: { event: 'hit', attack: 'melee', action: 'any', limit: 'per-hit' },
            effects: [
                { type: 'drain', target: '$target', amount: '1d6', resource: 'hp', healRatio: 0.5 },
                { type: 'status', target: '$target', label: 'Bleed', rounds: 1, damage: '1d4', damageResource: 'hp', damageType: 'Arts' },
            ],
        }));
        const settings = makeSettings();
        const entry = {
            name: 'Blood Bank',
            type: 'ability',
            brief: 'Passive: each melee hit drains 1d6 HP and heals half; lingering bleed 1d4 Arts damage next turn.',
            owners: [{ type: 'character', name: 'Entelechia' }],
            mechanics: { kind: 'heal', heal: '1d6', passive: true },
        };
        const compiled = await resolvePassiveRecipeWithAgent(entry, settings, { mode: 'tactical' });
        expect(compiled.ok).toBe(true);
        expect(compiled.trigger).toMatchObject({ event: 'hit', attack: 'melee' });
        expect(compiled.effects[0]).toMatchObject({ type: 'drain', amount: '1d6', healRatio: 0.5 });
        expect(sendStateRequest).toHaveBeenCalledTimes(1);

        const remembered = rememberPassiveResolution(settings, entry, compiled.trigger, compiled.effects);
        expect(remembered.entry.mechanics.passive).toBe(true);
        expect(remembered.entry.mechanics.trigger).toMatchObject({ event: 'hit', attack: 'melee' });
        expect(remembered.entry.mechanics.effectTemplate[0].type).toBe('drain');
        expect(findSkillRegistryEntry(settings, 'Blood Bank').status).toBe('resolved');
    });

    it('accepts an empty effect list as a resolved flavour passive (no recompile)', async () => {
        sendStateRequest.mockReset();
        sendStateRequest.mockResolvedValue(JSON.stringify({
            trigger: { event: 'battle-start', limit: 'per-encounter' },
            effects: [],
        }));
        const settings = makeSettings();
        const entry = {
            name: 'Noble Bearing',
            type: 'ability',
            brief: 'Passive: the character carries themselves with quiet authority.',
            owners: [{ type: 'character', name: 'Aria' }],
            mechanics: { kind: 'special', passive: true },
        };
        const compiled = await resolvePassiveRecipeWithAgent(entry, settings, { mode: 'tactical' });
        expect(compiled.ok).toBe(true);
        expect(compiled.effects).toEqual([]);
        expect(compiled.trigger).toMatchObject({ event: 'battle-start' });

        const remembered = rememberPassiveResolution(settings, entry, compiled.trigger, compiled.effects);
        expect(remembered.entry.status).toBe('resolved');
        expect(remembered.entry.mechanics.effectTemplate).toEqual([]);
        expect(isPassiveRecipePending({
            passive: true,
            registryStatus: 'resolved',
            effectTemplate: [],
        })).toBe(false);
    });

    it('rejects a response without an effects array instead of persisting a false no-op', async () => {
        sendStateRequest.mockReset();
        sendStateRequest.mockResolvedValue(JSON.stringify({
            trigger: { event: 'hit', attack: 'melee' },
        }));
        const settings = makeSettings();
        const entry = {
            name: 'Unclear Passive',
            type: 'ability',
            brief: 'Passive: something happens, somehow.',
            mechanics: { kind: 'special', passive: true },
        };
        const compiled = await resolvePassiveRecipeWithAgent(entry, settings, { mode: 'tactical' });
        expect(compiled.ok).toBe(false);
    });

    it('remaps targetId-only effects to role selectors instead of dropping them', async () => {
        sendStateRequest.mockReset();
        sendStateRequest.mockResolvedValue(JSON.stringify({
            trigger: { event: 'round-start' },
            effects: [
                { type: 'status', targetId: 'aria-1', label: 'Shielded', rounds: 1, acBonus: 1 },
                { type: 'damage', targetId: 'goblin-1', amount: '1d4', resource: 'hp' },
            ],
        }));
        const settings = makeSettings();
        const entry = {
            name: 'Warded Stance',
            type: 'ability',
            brief: 'Passive: shields the owner and pricks an attacker each round.',
            owners: [{ type: 'character', name: 'Aria' }],
            mechanics: { kind: 'special', passive: true },
        };
        const compiled = await resolvePassiveRecipeWithAgent(entry, settings, {
            mode: 'tactical',
            casterId: 'aria-1',
            casterName: 'Aria',
        });
        expect(compiled.ok).toBe(true);
        expect(compiled.effects).toHaveLength(2);
        expect(compiled.effects[0]).toMatchObject({ type: 'status', target: '$caster', label: 'Shielded' });
        expect(compiled.effects[0].targetId).toBeUndefined();
        expect(compiled.effects[1]).toMatchObject({ type: 'damage', target: '$target' });
    });

    it('advertises exactly the events the prompt documents and the engine implements', async () => {
        sendStateRequest.mockReset();
        sendStateRequest.mockResolvedValue(JSON.stringify({ trigger: { event: 'hit' }, effects: [] }));
        const settings = makeSettings();
        await resolvePassiveRecipeWithAgent({
            name: 'Event Vocabulary Probe',
            type: 'ability',
            brief: 'Passive: probe.',
            mechanics: { kind: 'special', passive: true },
        }, settings, { mode: 'tactical' });
        const userPrompt = sendStateRequest.mock.calls[0][2];
        const systemPrompt = sendStateRequest.mock.calls[0][1];
        const payloadMatch = userPrompt.match(/```json\n([\s\S]*?)\n```/);
        expect(payloadMatch).toBeTruthy();
        const payload = JSON.parse(payloadMatch[1]);
        expect(payload.rules.supportedEvents).toEqual(PASSIVE_EVENT_LIST);
        expect([...PASSIVE_EVENT_LIST].sort()).toEqual([...PASSIVE_EVENTS].sort());
        for (const event of PASSIVE_EVENT_LIST) {
            expect(userPrompt).toContain(`"${event}"`);
            expect(systemPrompt).toContain(`"${event}"`);
        }
        expect(payload.rules.supportedAttackFilters).toEqual(PASSIVE_ATTACK_LIST);
        expect(payload.rules.supportedActionFilters).toEqual(PASSIVE_ACTION_LIST);
        expect(payload.rules.supportedLimits).toEqual(PASSIVE_LIMIT_LIST);
    });

    it('re-resolves a single pending passive on a running board (retry helper)', async () => {
        sendStateRequest.mockReset();
        sendStateRequest.mockResolvedValue(JSON.stringify({
            trigger: { event: 'attacked' },
            effects: [{ type: 'damage', target: '$target', amount: '1d4', resource: 'hp' }],
        }));
        const settings = makeSettings();
        const state = makeState();
        state.units[0].skills = [{
            id: 'thorn-mail',
            name: 'Thorn Mail',
            kind: 'special',
            passive: true,
            unlimited: true,
            maxUses: 0,
            uses: 0,
            trigger: null,
            effectTemplate: null,
        }];
        const result = await resolvePassiveSkillWithAgent(state, 'pc-1', 'thorn-mail', settings, { mode: 'tactical' });
        expect(result.ok).toBe(true);
        expect(result.changed).toBe(true);
        expect(result.flavour).toBe(false);
        const skill = state.units[0].skills[0];
        expect(skill.registryStatus).toBe('resolved');
        expect(skill.trigger).toMatchObject({ event: 'attacked' });
        expect(skill.effectTemplate[0]).toMatchObject({ type: 'damage', target: '$target' });
    });

    it('retry helper is a no-op for an already resolved passive', async () => {
        sendStateRequest.mockReset();
        const settings = makeSettings();
        const state = makeState();
        state.units[0].skills = [{
            id: 'noble-bearing',
            name: 'Noble Bearing',
            kind: 'special',
            passive: true,
            unlimited: true,
            maxUses: 0,
            uses: 0,
            trigger: { event: 'battle-start' },
            effectTemplate: [],
            registryStatus: 'resolved',
        }];
        const result = await resolvePassiveSkillWithAgent(state, 'pc-1', 'noble-bearing', settings, { mode: 'tactical' });
        expect(result).toMatchObject({ ok: true, alreadyResolved: true, changed: false });
        expect(sendStateRequest).not.toHaveBeenCalled();
    });

    it('retry helper rejects unknown units or skills', async () => {
        sendStateRequest.mockReset();
        const settings = makeSettings();
        const state = makeState();
        await expect(resolvePassiveSkillWithAgent(state, 'nope', 'nope', settings)).resolves.toMatchObject({ ok: false });
        await expect(resolvePassiveSkillWithAgent(state, 'pc-1', 'nope', settings)).resolves.toMatchObject({ ok: false });
        expect(sendStateRequest).not.toHaveBeenCalled();
    });

    it('compiles an architect-authored enemy passive before the board is built', async () => {
        sendStateRequest.mockReset();
        sendStateRequest.mockResolvedValue(JSON.stringify({
            trigger: { event: 'round-start' },
            effects: [{ type: 'heal', target: '$caster', amount: '1d4', resource: 'hp' }],
        }));
        const settings = makeSettings();
        const normalized = normalizeEncounterPayload({
            title: 'Rooftop Ambush',
            enemies: [{
                name: 'Goblin Archer',
                maxHp: 12,
                ac: 12,
                attackBonus: 3,
                damage: '1d6',
                skills: [{ name: 'Steady Aim', passive: true, description: 'Passive: steadies the shot each round.' }],
            }],
        }, { skillRegistry: settings.skillRegistry });
        expect(normalized.ok).toBe(true);
        const agentEncounter = normalized.encounter;
        const context = {
            chatId: 'vitest-chat',
            playerUnits: [{ id: 'pc-1', name: 'Aria', side: 'player', maxHp: 20, hp: 20, ac: 12, attackBonus: 3, damage: '1d6', skills: [] }],
            allies: [],
            enemies: [],
            existingCombat: false,
            movement: 6,
            willpowerMaxPercent: 30,
            theme: 'plain',
        };
        const compileSet = mergeAgentEncounterPassives(context, agentEncounter, { source: 'agent' });
        expect(compileSet).not.toBe(context);
        const compiled = await resolveAgentEncounterPassives(context, agentEncounter, settings, {
            mode: 'tactical',
            source: 'agent',
            chatId: 'vitest-chat',
        });
        expect(compiled.warnings).toEqual([]);
        expect(compiled.pending).toBe(false);
        expect(compiled.changed).toBe(1);
        expect(sendStateRequest).toHaveBeenCalledTimes(1);
        const built = buildEncounterFromContext(compiled.context, settings, {
            agentEncounter,
            source: 'agent',
            seed: 12,
        });
        expect(built.state.round).toBe(1);
        const enemy = built.state.units.find(unit => unit.name === 'Goblin Archer');
        const passive = enemy.skills.find(skill => skill.name === 'Steady Aim');
        expect(passive).toMatchObject({ passive: true, registryStatus: 'resolved' });
        expect(passive.trigger).toMatchObject({ event: 'round-start' });
        expect(passive.effectTemplate[0]).toMatchObject({ type: 'heal', target: '$caster' });
    });

    it('reports pending agent passives when the resolver fails', async () => {
        sendStateRequest.mockReset();
        sendStateRequest.mockRejectedValue(new Error('offline'));
        const settings = makeSettings();
        const agentEncounter = {
            enemies: [{
                name: 'Goblin Archer',
                side: 'enemy',
                skills: [{ name: 'Steady Aim', passive: true, description: 'Passive: steady.' }],
            }],
        };
        const context = {
            chatId: 'vitest-chat',
            playerUnits: [],
            allies: [],
            enemies: [],
            existingCombat: false,
        };
        const compiled = await resolveAgentEncounterPassives(context, agentEncounter, settings, {
            mode: 'tactical',
            source: 'agent',
            chatId: 'vitest-chat',
        });
        expect(compiled.pending).toBe(true);
        expect(compiled.warnings).toHaveLength(1);
        expect(compiled.warnings[0]).toContain('Steady Aim');
        expect(compiled.warnings[0]).toContain('could not be compiled');
    });
});

describe('skill registry normalization and merge', () => {
    it('normalizes skills, classes, and forms into one versioned registry', () => {
        const parsed = normalizeSkillRegistry(JSON.stringify({
            skills: {
                fireball: {
                    name: 'Fireball',
                    type: 'spell',
                    brief: 'A roaring ball of fire.',
                    status: 'confirmed',
                    mechanics: {
                        kind: 'attack',
                        damage: '8d6',
                        range: 8,
                        area: { shape: 'burst', radius: 2, origin: 'target' },
                        effectTemplate: [{ type: 'damage', target: '$target', amount: '8d6' }],
                    },
                },
            },
            forms: {
                dragon: { name: 'Dragon Form', maxHp: 40, ac: 17, skills: [{ name: 'Dragon Breath', kind: 'attack', damage: '4d6' }] },
            },
            classes: {
                wizard: { name: 'Wizard', skillIds: ['Fireball'] },
            },
        }));
        expect(parsed.ok).toBe(true);
        expect(parsed.registry.skills.fireball).toMatchObject({ name: 'Fireball', status: 'confirmed' });
        expect(parsed.registry.skills.fireball.mechanics.effectTemplate).toHaveLength(1);
        expect(parsed.registry.forms.dragon.skills[0].name).toBe('Dragon Breath');
        expect(parsed.registry.classes.wizard.skillIds).toEqual(['Fireball']);
    });

    it('upgrades a confirmed special with the first resolved recipe', () => {
        const registry = createEmptySkillRegistry();
        upsertSkillRegistryEntry(registry, {
            name: 'Cinder Burst',
            source: 'memo',
            status: 'confirmed',
            mechanics: { kind: 'special', range: 6 },
        });
        const result = upsertSkillRegistryEntry(registry, {
            name: 'Cinder Burst',
            source: 'architect',
            status: 'resolved',
            mechanics: {
                kind: 'special',
                effectTemplate: [{ type: 'damage', target: '$target', amount: '3d6' }],
            },
        });
        expect(result.entry.status).toBe('resolved');
        expect(result.entry.mechanics.effectTemplate[0].amount).toBe('3d6');
    });


    it('does not overwrite a resolved recipe or locked entry with a conflicting auto-discovery', () => {
        const registry = createEmptySkillRegistry();
        upsertSkillRegistryEntry(registry, {
            name: 'Dread Wail',
            source: 'resolver',
            status: 'resolved',
            mechanics: { kind: 'special', effectTemplate: [{ type: 'damage', target: '$target', amount: '2d6' }] },
        });
        const entry = findSkillRegistryEntry(registry, 'Dread Wail');
        entry.locked = true;
        const result = upsertSkillRegistryEntry(registry, {
            name: 'Dread Wail',
            source: 'memo',
            status: 'confirmed',
            mechanics: { kind: 'attack', damage: '1d4' },
        });
        expect(result.entry.mechanics.effectTemplate[0].amount).toBe('2d6');
        expect(result.entry.mechanics.damage).toBe('');
        expect(result.entry.status).toBe('resolved');
    });

    it('merges a confirmed registry entry over the global compendium in the catalog', () => {
        const settings = makeSettings();
        upsertSkillRegistryEntry(settings.skillRegistry, {
            name: 'Fireball',
            source: 'resolver',
            status: 'resolved',
            mechanics: {
                kind: 'special',
                effectTemplate: [{ type: 'damage', target: '$areaHostile', amount: '10d6' }],
            },
        });
        const catalog = buildSkillCatalog(settings, 'Spells: Level 3 (1/1): Fireball');
        expect(catalog.spells.fireball.kind).toBe('special');
        expect(catalog.spells.fireball.effectTemplate[0].amount).toBe('10d6');
    });
});

describe('effect template expansion', () => {
    it('expands role selectors and re-anchors terrain offsets', () => {
        const expanded = resolveEffectTemplate([
            { type: 'damage', target: '$areaHostile', amount: '2d6' },
            { type: 'heal', target: '$areaFriendly', amount: '1d6' },
            { type: 'terrain', terrain: 'water', cellOffsets: [{ dx: -1, dy: 0 }, { dx: 0, dy: 0 }] },
        ], {
            casterId: 'pc-1',
            targetId: 'enemy-2',
            targetIds: ['enemy-2', 'pc-1'],
            hostileIds: ['enemy-2'],
            friendlyIds: ['pc-1'],
            anchor: { x: 4, y: 4 },
        });
        expect(expanded).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'damage', targetId: 'enemy-2' }),
            expect.objectContaining({ type: 'heal', targetId: 'pc-1' }),
            expect.objectContaining({
                type: 'terrain',
                cells: [{ x: 3, y: 4, terrain: 'water' }, { x: 4, y: 4, terrain: 'water' }],
            }),
        ]));
    });

    it('expands a stored transformation form into a complete transform effect', () => {
        const expanded = resolveEffectTemplate([
            { type: 'transform', target: '$caster', formId: 'dragon', rounds: 3 },
        ], {
            casterId: 'pc-1',
            targetId: 'pc-1',
            forms: {
                dragon: {
                    id: 'dragon',
                    name: 'Dragon Form',
                    maxHp: 45,
                    ac: 17,
                    attackBonus: 7,
                    damage: '2d8+4',
                    replaceSkills: true,
                    skills: [{ name: 'Dragon Breath', kind: 'attack', damage: '4d6', range: 6 }],
                    duration: { rounds: 3, permanent: false },
                },
            },
        });
        expect(expanded[0]).toMatchObject({
            type: 'transform',
            targetId: 'pc-1',
            name: 'Dragon Form',
            maxHp: 45,
            ac: 17,
            rounds: 3,
        });
        expect(expanded[0].skills[0].name).toBe('Dragon Breath');
    });
});

describe('resolved special reuse', () => {
    beforeEach(() => {
        sendStateRequest.mockReset();
    });

    it('resolves a special once and reuses its recipe without another AI call', async () => {
        const state = makeState();
        const settings = makeSettings();
        const caster = getUnitById(state, 'pc-1');
        const enemy = getUnitById(state, 'enemy-2');
        caster.skills = [{
            id: 'dread-wail',
            name: 'Dread Wail',
            kind: 'special',
            range: 6,
            maxUses: 2,
            uses: 2,
            description: 'A wail that breaks resolve.',
        }];
        sendStateRequest.mockResolvedValue(JSON.stringify({
            log: 'The wail cuts through the air.',
            effects: [{ type: 'damage', targetId: 'enemy-2', amount: '2d6', resource: 'hp' }],
        }));
        const prepared = prepareSpecialAction(state, {
            type: 'skill', unitId: 'pc-1', skillId: 'dread-wail', targetId: 'enemy-2',
        }, { actorSide: 'player' });
        expect(prepared.ok).toBe(true);
        const first = await resolveSpecialSource(state, prepared, {
            kind: 'skill',
            name: 'Dread Wail',
            description: 'A wail that breaks resolve.',
            range: 6,
            maxUses: 2,
        }, settings);
        expect(first.ok).toBe(true);
        expect(sendStateRequest).toHaveBeenCalledTimes(1);
        const entry = findSkillRegistryEntry(settings, 'Dread Wail');
        expect(entry.status).toBe('resolved');
        expect(entry.mechanics.effectTemplate[0]).toMatchObject({ type: 'damage', target: '$target', amount: '2d6' });

        sendStateRequest.mockReset();
        caster.actionUsed = false;
        const secondPrepared = prepareSpecialAction(state, {
            type: 'skill', unitId: 'pc-1', skillId: 'dread-wail', targetId: 'enemy-2',
        }, { actorSide: 'player' });
        const second = await resolveSpecialSource(state, secondPrepared, {
            kind: 'skill',
            name: 'Dread Wail',
            description: 'A wail that breaks resolve.',
            range: 6,
            maxUses: 2,
        }, settings);
        expect(second.ok).toBe(true);
        expect(second.fromRegistry).toBe(true);
        expect(sendStateRequest).not.toHaveBeenCalled();
        expect(second.effects[0]).toMatchObject({ type: 'damage', targetId: 'enemy-2', amount: '2d6' });
    });

    it('stores transformation forms and reuses the same skills on later casts', async () => {
        const state = makeState();
        const settings = makeSettings();
        const caster = getUnitById(state, 'pc-1');
        caster.skills = [{
            id: 'dragon-form',
            name: 'Dragon Form',
            kind: 'special',
            range: 0,
            target: 'self',
            maxUses: 2,
            uses: 2,
            description: 'Become a dragon.',
        }];
        sendStateRequest.mockResolvedValue(JSON.stringify({
            log: 'Aria becomes a dragon.',
            effects: [{
                type: 'transform',
                targetId: 'pc-1',
                name: 'Dragon Form',
                classLabel: 'Dragon',
                maxHp: 45,
                ac: 17,
                attackBonus: 7,
                damage: '2d8+4',
                skills: [
                    { name: 'Dragon Breath', kind: 'attack', damage: '4d6', range: 6, maxUses: 2 },
                    { name: 'Claw and Bite', kind: 'attack', damage: '2d8+4', range: 1, unlimited: true },
                ],
                rounds: 3,
            }],
        }));
        const prepared = prepareSpecialAction(state, {
            type: 'skill', unitId: 'pc-1', skillId: 'dragon-form', targetId: 'pc-1',
        }, { actorSide: 'player' });
        const first = await resolveSpecialSource(state, prepared, {
            kind: 'skill',
            name: 'Dragon Form',
            description: 'Become a dragon.',
            range: 0,
            target: 'self',
            maxUses: 2,
        }, settings);
        expect(first.ok).toBe(true);
        const form = settings.skillRegistry.forms['dragon-form'];
        expect(form).toBeTruthy();
        expect(form.skills.map(skill => skill.name)).toEqual(['Dragon Breath', 'Claw and Bite']);

        sendStateRequest.mockReset();
        caster.actionUsed = false;
        const secondPrepared = prepareSpecialAction(state, {
            type: 'skill', unitId: 'pc-1', skillId: 'dragon-form', targetId: 'pc-1',
        }, { actorSide: 'player' });
        const second = await resolveSpecialSource(state, secondPrepared, {
            kind: 'skill',
            name: 'Dragon Form',
            description: 'Become a dragon.',
            range: 0,
            target: 'self',
            maxUses: 2,
        }, settings);
        expect(second.ok).toBe(true);
        expect(sendStateRequest).not.toHaveBeenCalled();
        expect(second.effects[0].name).toBe('Dragon Form');
        expect(second.effects[0].skills.map(skill => skill.name)).toEqual(['Dragon Breath', 'Claw and Bite']);
        expect(second.effects[0].rounds).toBe(3);
    });

    it('reuses a registered enemy special across encounters through the agent loop', async () => {
        const settings = makeSettings();
        const prepareEnemy = () => {
            const state = makeState();
            const enemy = getUnitById(state, 'enemy-2');
            enemy.skills = [{
                id: 'dread-wail',
                name: 'Dread Wail',
                kind: 'special',
                range: 6,
                maxUses: 1,
                uses: 1,
                description: 'A wail that breaks resolve.',
            }];
            state.phase = 'enemy';
            state.pendingAgentUnitIds = ['enemy-2'];
            return state;
        };
        sendStateRequest
            .mockResolvedValueOnce('{"actions":[{"type":"skill","unitId":"enemy-2","skillId":"dread-wail","targetId":"pc-1"}]}')
            .mockResolvedValueOnce(JSON.stringify({
                effects: [{ type: 'damage', targetId: 'pc-1', amount: '2d6', resource: 'hp' }],
            }));
        const firstState = prepareEnemy();
        const first = await runAgentTurn(firstState, ['enemy-2'], settings, { rng: () => 0.5 });
        expect(first.applied).toHaveLength(1);
        expect(sendStateRequest).toHaveBeenCalledTimes(2);

        sendStateRequest.mockReset();
        sendStateRequest.mockResolvedValueOnce('{"actions":[{"type":"skill","unitId":"enemy-2","skillId":"dread-wail","targetId":"pc-1"}]}');
        const secondState = prepareEnemy();
        const second = await runAgentTurn(secondState, ['enemy-2'], settings, { rng: () => 0.5 });
        expect(second.applied).toHaveLength(1);
        expect(sendStateRequest).toHaveBeenCalledTimes(1);
        expect(getUnitById(secondState, 'pc-1').hp).toBeLessThan(30);
    });

    it('applies a resolved registry special to an architect-authored enemy skill', () => {
        const settings = makeSettings();
        upsertSkillRegistryEntry(settings.skillRegistry, {
            name: 'Dread Wail',
            source: 'resolver',
            status: 'resolved',
            mechanics: {
                kind: 'special',
                resource: 'willpower',
                effectTemplate: [{ type: 'damage', target: '$target', amount: '2d6', resource: 'willpower', willpowerOutcome: 'flee' }],
            },
        });
        const normalized = normalizeEncounterPayload({
            title: 'Wail in the Dark',
            enemies: [{
                name: 'Wailing Horror',
                maxHp: 20,
                ac: 12,
                attackBonus: 4,
                damage: '1d6+1',
                skills: [{ name: 'Dread Wail', kind: 'attack', range: 6, damage: '1d4', maxUses: 2 }],
            }],
        }, { skillRegistry: settings.skillRegistry });
        expect(normalized.ok).toBe(true);
        const skill = normalized.encounter.enemies[0].skills[0];
        expect(skill.kind).toBe('special');
        expect(skill.effectTemplate[0].amount).toBe('2d6');
        expect(skill.resource).toBe('willpower');
    });

    it('attaches a registered effect template to a memo spell', () => {
        const settings = {
            ...makeSettings(),
            currentMemo: `[CHARACTER]
Aria (Mage): 20/20 HP
Spells: Level 1 (1/1): Dread Wail
Status: Healthy
[/CHARACTER]`,
        };
        upsertSkillRegistryEntry(settings.skillRegistry, {
            name: 'Dread Wail',
            type: 'spell',
            source: 'resolver',
            status: 'resolved',
            mechanics: {
                kind: 'special',
                effectTemplate: [{ type: 'damage', target: '$target', amount: '2d6', resource: 'willpower' }],
            },
        });
        const context = collectEncounterContext(settings, { name1: 'Aria', chatId: 'registry-context', chat: [] });
        const skill = context.playerUnits[0].skills.find(entry => entry.name === 'Dread Wail');
        expect(skill.kind).toBe('special');
        expect(skill.effectTemplate[0].amount).toBe('2d6');
        expect(skill.registryId).toBe('dread-wail');
    });

    it('does not count a cached deterministic special against the resolver cap', async () => {
        const settings = {
            ...makeSettings(),
            tacticalCombatMaxSpecialResolutions: 0,
        };
        upsertSkillRegistryEntry(settings.skillRegistry, {
            name: 'Dread Wail',
            source: 'resolver',
            status: 'resolved',
            mechanics: {
                kind: 'special',
                effectTemplate: [{ type: 'damage', target: '$target', amount: '2d6', resource: 'hp' }],
            },
        });
        const state = makeState();
        const enemy = getUnitById(state, 'enemy-2');
        enemy.skills = [{ id: 'dread-wail', name: 'Dread Wail', kind: 'special', range: 6, maxUses: 1, uses: 1 }];
        state.phase = 'enemy';
        state.pendingAgentUnitIds = ['enemy-2'];
        sendStateRequest.mockReset();
        sendStateRequest.mockResolvedValueOnce('{"actions":[{"type":"skill","unitId":"enemy-2","skillId":"dread-wail","targetId":"pc-1"}]}');
        const result = await runAgentTurn(state, ['enemy-2'], settings, { rng: () => 0.5 });
        expect(result.applied).toHaveLength(1);
        expect(sendStateRequest).toHaveBeenCalledTimes(1);
        expect(result.rejected.some(entry => /Special resolution limit/.test(entry.error))).toBe(false);
    });

    it('retries loadout authoring instead of freezing an incomplete transformation form', async () => {
        const state = makeState();
        const settings = makeSettings();
        const caster = getUnitById(state, 'pc-1');
        caster.skills = [{ id: 'dragon-form', name: 'Dragon Form', kind: 'special', range: 0, target: 'self', maxUses: 2, uses: 2 }];
        upsertSkillRegistryEntry(settings.skillRegistry, {
            name: 'Dragon Form',
            source: 'resolver',
            status: 'resolved',
            mechanics: {
                kind: 'special',
                effectTemplate: [{ type: 'transform', target: '$caster', formId: 'dragon-form', rounds: 3 }],
            },
        });
        settings.skillRegistry.forms['dragon-form'] = {
            id: 'dragon-form',
            name: 'Dragon Form',
            ac: 17,
            maxHp: 45,
            replaceSkills: false,
            skills: [],
            status: 'inferred',
            incomplete: true,
            duration: { rounds: 3, permanent: false },
        };
        sendStateRequest.mockReset();
        sendStateRequest.mockResolvedValueOnce(JSON.stringify({
            effects: [{
                type: 'transform',
                targetId: 'pc-1',
                name: 'Dragon Form',
                maxHp: 45,
                ac: 17,
                skills: [{ name: 'Dragon Breath', kind: 'attack', damage: '4d6', range: 6, maxUses: 2 }],
                rounds: 3,
            }],
        }));
        const prepared = prepareSpecialAction(state, {
            type: 'skill', unitId: 'pc-1', skillId: 'dragon-form', targetId: 'pc-1',
        }, { actorSide: 'player' });
        const resolved = await resolveSpecialSource(state, prepared, {
            kind: 'skill',
            name: 'Dragon Form',
            range: 0,
            target: 'self',
            maxUses: 2,
        }, settings);
        expect(resolved.ok).toBe(true);
        expect(sendStateRequest).toHaveBeenCalledTimes(1);
        const form = settings.skillRegistry.forms['dragon-form'];
        expect(form.incomplete).toBe(false);
        expect(form.skills.map(skill => skill.name)).toEqual(['Dragon Breath']);
    });

    it('records parsed unit skills and class skeletons', () => {
        const settings = makeSettings();
        const state = makeState();
        const caster = getUnitById(state, 'pc-1');
        caster.classLabel = 'Wizard';
        caster.skills = [{ name: 'Magic Missile', kind: 'attack', damage: '3d4+3', range: 6, maxUses: 2, spell: true }];
        const changed = registerSkillsFromUnits(settings, { playerUnits: [caster], enemies: [] });
        expect(changed).toBeGreaterThan(0);
        expect(findSkillRegistryEntry(settings, 'Magic Missile')).toMatchObject({ type: 'spell' });
        expect(settings.skillRegistry.classes.wizard.skillIds).toContain('Magic Missile');
    });
});

describe('canonicalization', () => {
    it('turns concrete resolver targets into role selectors and stable terrain offsets', () => {        const result = canonicalizeSpecialEffects([
            { type: 'damage', targetId: 'enemy-1', amount: '2d6' },
            { type: 'damage', targetId: 'enemy-2', amount: '2d6' },
            { type: 'heal', targetId: 'pc-1', amount: '1d6' },
            { type: 'terrain', terrain: 'water', cells: [{ x: 4, y: 4 }, { x: 5, y: 4 }] },
        ], {
            casterId: 'pc-1',
            primaryTargetId: 'enemy-2',
            targetIds: ['enemy-1', 'enemy-2', 'pc-1'],
            hostileIds: ['enemy-1', 'enemy-2'],
            friendlyIds: ['pc-1'],
            anchor: { x: 5, y: 4 },
            isArea: true,
        });
        expect(result.effects).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'damage', target: '$areaHostile', amount: '2d6' }),
            expect.objectContaining({ type: 'heal', target: '$areaFriendly', amount: '1d6' }),
            expect.objectContaining({ type: 'terrain', cellOffsets: [{ dx: -1, dy: 0 }, { dx: 0, dy: 0 }] }),
        ]));
    });
});

describe('enriched class card schema', () => {
    it('supports both minimal legacy class skeletons and full compiled Class Cards', () => {
        const legacy = normalizeSkillClass({ name: 'Wizard', skillIds: ['Fireball'] });
        expect(legacy).toMatchObject({
            id: 'wizard',
            name: 'Wizard',
            kind: 'base',
            parents: [],
            lewdCompatible: false,
            progression: null,
            promotionSeeds: [],
            compiled: false,
            skillIds: ['Fireball'],
        });
        expect(legacy.unlocks).toEqual({
            novice: null,
            apprentice: null,
            adept: null,
            expert: null,
            mastered: null,
        });

        const compiled = normalizeSkillClass({
            name: 'Warrior Maid',
            brief: 'Frontline protector combining steel discipline with impeccable grace.',
            kind: 'hybrid',
            parents: ['Warrior', 'Maid'],
            lewdCompatible: true,
            compiled: true,
            source: 'compiler',
            progression: {
                combatTier: 'high',
                hitDie: 'd10',
                favoredSaves: ['fortitude', 'reflex'],
                preferredRow: 'front',
                primaryStats: ['str', 'dex'],
            },
            unlocks: {
                novice: {
                    skill: { name: 'Poised Footwork', brief: 'Passive: flawless balance in heels or boots.', passive: true },
                },
                apprentice: {
                    skill: { name: 'Sweeping Parry', kind: 'attack', damage: '1d8+2', range: 1, maxUses: 2 },
                    bonus: { type: 'skill', target: 'Acrobatics', value: 1 },
                },
                mastered: {
                    skill: { name: 'Unflappable Blade', brief: 'Passive: immune to distraction.', passive: true },
                    capstoneTrial: 'Defend the manor single-handedly without spilling tea.',
                },
            },
            promotionSeeds: [
                { name: 'Royal Battle-Maid', condition: 'Master Warrior Maid and serve a sovereign house.', brief: 'Elite court guardian.' },
            ],
        });

        expect(compiled).toMatchObject({
            id: 'warrior-maid',
            name: 'Warrior Maid',
            kind: 'hybrid',
            parents: ['Warrior', 'Maid'],
            lewdCompatible: true,
            compiled: true,
            progression: {
                combatTier: 'high',
                hitDie: 'd10',
                favoredSaves: ['fort', 'ref'],
                preferredRow: 'front',
                primaryStats: ['STR', 'DEX'],
            },
        });
        expect(compiled.unlocks.novice.skill.mechanics.passive).toBe(true);
        expect(compiled.unlocks.apprentice.skill.mechanics.passive).toBe(false);
        expect(compiled.unlocks.apprentice.skill.mechanics.damage).toBe('1d8+2');
        expect(compiled.unlocks.apprentice.bonus).toEqual({ type: 'skill', target: 'Acrobatics', value: 1 });
        expect(compiled.unlocks.mastered.capstoneTrial).toContain('Defend the manor');
        expect(compiled.promotionSeeds).toHaveLength(1);
        expect(compiled.skillIds).toEqual(expect.arrayContaining(['Poised Footwork', 'Sweeping Parry', 'Unflappable Blade']));
    });

    it('upserts, finds, and merges Class Cards without downgrading compiled entries', () => {
        const settings = makeSettings();
        upsertSkillClass(settings, {
            name: 'Knight',
            brief: 'Oathbound armored vanguard.',
            kind: 'promotion',
            parents: ['Warrior'],
            compiled: true,
            source: 'compiler',
            progression: { combatTier: 'high', hitDie: 'd10', favoredSaves: ['fort', 'will'], preferredRow: 'front', primaryStats: ['STR', 'CHA'] },
            unlocks: {
                novice: { skill: { name: 'Shield Oath', brief: 'Passive: +1 AC near allies.', passive: true } },
                mastered: { skill: { name: 'Aegis of the Realm', brief: 'Passive: unbreakable bastion.', passive: true }, capstoneTrial: 'Hold the gate alone.' },
            },
            promotionSeeds: [{ name: 'Paladin', condition: 'Swear a sacred vow.' }],
            owners: [{ type: 'character', name: 'Aria' }],
        });

        expect(findSkillClass(settings, 'knight')?.compiled).toBe(true);
        expect(findSkillClass(settings, 'KNIGHT')?.name).toBe('Knight');

        // Attempting to upsert an uncompiled memo skeleton must NOT downgrade the compiled card.
        upsertSkillClass(settings, {
            name: 'Knight',
            skillIds: ['Shield Bash'],
            source: 'memo',
            compiled: false,
            owners: [{ type: 'character', name: 'Garrick' }],
        });

        const afterUpsert = findSkillClass(settings, 'Knight');
        expect(afterUpsert.compiled).toBe(true);
        expect(afterUpsert.progression.hitDie).toBe('d10');
        expect(afterUpsert.unlocks.mastered.skill.name).toBe('Aegis of the Realm');
        expect(afterUpsert.skillIds).toContain('Shield Bash');
        expect(afterUpsert.owners.map(o => o.name)).toEqual(expect.arrayContaining(['Aria', 'Garrick']));

        // Merging a compiled primary with an uncompiled secondary preserves compiled fields.
        const secondary = createEmptySkillRegistry();
        upsertSkillClass(secondary, { name: 'Knight', skillIds: ['Rally'], compiled: false, source: 'memo' });
        const merged = mergeSkillRegistries(settings.skillRegistry, secondary);
        expect(merged.classes.knight.compiled).toBe(true);
        expect(merged.classes.knight.progression.hitDie).toBe('d10');
        expect(merged.classes.knight.promotionSeeds).toHaveLength(1);
        expect(merged.classes.knight.skillIds).toContain('Rally');

        // Merging an uncompiled primary with a compiled secondary upgrades cleanly.
        const upgraded = mergeSkillRegistries(secondary, settings.skillRegistry);
        expect(upgraded.classes.knight.compiled).toBe(true);
        expect(upgraded.classes.knight.unlocks.mastered.skill.name).toBe('Aegis of the Realm');
    });
});

describe('race card schema and CRUD', () => {
    it('normalizes minimal and compiled Race Cards with innate skills, awakening, traits, and race owners', () => {
        expect(MAX_REGISTRY_RACES).toBe(80);
        const minimal = normalizeSkillRace({ name: 'High Elf' });
        expect(minimal).toMatchObject({
            id: 'high-elf',
            name: 'High Elf',
            kind: 'base',
            parents: [],
            lewdCompatible: false,
            traits: { summary: '', affinities: [], weaknesses: [] },
            innateSkills: [],
            bonus: null,
            awakened: null,
            evolutionSeeds: [],
            compiled: false,
            skillIds: [],
        });

        const compiled = normalizeSkillRace({
            name: 'Moon-Fey Hybrid',
            brief: 'Starlit sylvan bloodline attuned to lunar tides.',
            kind: 'hybrid',
            parents: ['High Elf', 'Moon Fey'],
            lewdCompatible: true,
            source: 'compiler',
            traits: {
                summary: 'Keen nightvision and silvered grace.',
                affinities: ['Arcane', 'Moonlight'],
                weaknesses: ['Cold Iron'],
            },
            innateSkills: [
                { name: 'Starlight Step', kind: 'special', range: 4, maxUses: 2 },
                { name: 'Fey Glamour', brief: 'Passive: advantage on social charm.', passive: true },
            ],
            bonus: { type: 'save', target: 'willpower', value: 1 },
            awakened: {
                minLevel: 6,
                skill: { name: 'Lunar Eclipse', kind: 'attack', damage: '3d8', range: 6, maxUses: 1 },
                trigger: 'Stand beneath a blood moon.',
            },
            evolutionSeeds: [
                { name: 'Archfey Ascendant', condition: 'Awaken Lunar Eclipse and claim a courtly throne.', brief: 'Sovereign fey.' },
            ],
            tags: ['fey', 'nocturnal'],
            owners: [{ type: 'race', name: 'Moon-Fey Hybrid' }, { type: 'character', name: 'Aria' }],
        });

        expect(compiled).toMatchObject({
            id: 'moon-fey-hybrid',
            name: 'Moon-Fey Hybrid',
            kind: 'hybrid',
            parents: ['High Elf', 'Moon Fey'],
            lewdCompatible: true,
            compiled: true,
            traits: {
                summary: 'Keen nightvision and silvered grace.',
                affinities: ['Arcane', 'Moonlight'],
                weaknesses: ['Cold Iron'],
            },
            bonus: { type: 'save', target: 'will', value: 1 },
        });
        expect(compiled.innateSkills).toHaveLength(2);
        expect(compiled.innateSkills[1].mechanics.passive).toBe(true);
        expect(compiled.awakened).toMatchObject({
            minLevel: 6,
            awakeningTrigger: 'Stand beneath a blood moon.',
        });
        expect(compiled.awakened.skill.name).toBe('Lunar Eclipse');
        expect(compiled.skillIds).toEqual(expect.arrayContaining(['Starlight Step', 'Fey Glamour', 'Lunar Eclipse']));
        expect(compiled.owners).toEqual([
            { type: 'race', name: 'Moon-Fey Hybrid' },
            { type: 'character', name: 'Aria' },
        ]);
    });

    it('upserts, finds, merges, and deletes Race Cards without downgrading compiled entries', () => {
        const settings = makeSettings();
        const created = upsertSkillRace(settings, {
            name: 'Lamia',
            brief: 'Serpentine lower body with hypnotic poise.',
            kind: 'base',
            compiled: true,
            source: 'compiler',
            traits: { summary: 'Constricting coils.', affinities: ['Heat'], weaknesses: ['Frost'] },
            innateSkills: [{ name: 'Coil Crush', kind: 'attack', damage: '1d10', range: 1, maxUses: 2 }],
            awakened: { minLevel: 5, skill: { name: 'Siren Gaze', kind: 'special', range: 4 }, awakeningTrigger: 'Dominate a strong foe.' },
            owners: [{ type: 'character', name: 'Vesper' }],
        });
        expect(created.created).toBe(true);
        expect(findSkillRace(settings, 'lamia')?.compiled).toBe(true);

        // Uncompiled skeleton does not downgrade compiled race.
        upsertSkillRace(settings, {
            name: 'Lamia',
            skillIds: ['Tail Sweep'],
            compiled: false,
            source: 'memo',
            owners: [{ type: 'character', name: 'Nyx' }],
        });
        const after = findSkillRace(settings, 'Lamia');
        expect(after.compiled).toBe(true);
        expect(after.traits.affinities).toEqual(['Heat']);
        expect(after.skillIds).toContain('Tail Sweep');
        expect(after.owners.map(o => o.name)).toEqual(expect.arrayContaining(['Vesper', 'Nyx']));

        // Round-trips through normalizeSkillRegistry and mergeSkillRegistries.
        const roundTripped = normalizeSkillRegistry(JSON.stringify(settings.skillRegistry));
        expect(roundTripped.ok).toBe(true);
        expect(roundTripped.registry.races.lamia.awakened.skill.name).toBe('Siren Gaze');

        const secondary = createEmptySkillRegistry();
        upsertSkillRace(secondary, { name: 'Lamia', skillIds: ['Shed Skin'], compiled: false, source: 'memo' });
        const merged = mergeSkillRegistries(secondary, settings.skillRegistry);
        expect(merged.races.lamia.compiled).toBe(true);
        expect(merged.races.lamia.skillIds).toContain('Shed Skin');
        expect(merged.races.lamia.innateSkills[0].name).toBe('Coil Crush');

        expect(deleteSkillRace(settings, 'Lamia')).toBe(true);
        expect(findSkillRace(settings, 'Lamia')).toBeNull();
        expect(deleteSkillRace(settings, 'Lamia')).toBe(false);
    });
});

describe('additive aspect and full-shift transformation forms', () => {
    it('preserves skills on additive aspect forms (replaceSkills === false) and supports findSkillForm/upsertSkillForm', () => {
        const additive = normalizeSkillForm({
            name: 'Wolf Aspect',
            brief: 'Manifest lupine fangs and heightened senses.',
            condition: 'When moonlit fury rises.',
            lewdCompatible: true,
            source: 'compiler',
            tags: ['aspect', 'beast'],
            statNotes: '+2 speed, keen scent',
            replaceSkills: false,
            skills: [{ name: 'Lupine Bite', kind: 'attack', damage: '1d8+2', range: 1 }],
            rounds: 4,
        });
        expect(additive).toMatchObject({
            id: 'wolf-aspect',
            name: 'Wolf Aspect',
            brief: 'Manifest lupine fangs and heightened senses.',
            condition: 'When moonlit fury rises.',
            lewdCompatible: true,
            compiled: true,
            tags: ['aspect', 'beast'],
            statNotes: '+2 speed, keen scent',
            replaceSkills: false,
        });
        expect(additive.skills).toHaveLength(1);
        expect(additive.skills[0].name).toBe('Lupine Bite');

        // Default behavior when replaceSkills is omitted and skills array is given remains true.
        const fullShift = normalizeSkillForm({
            name: 'Wyvern Shift',
            skills: [{ name: 'Tail Sting', kind: 'attack', damage: '2d6' }],
        });
        expect(fullShift.replaceSkills).toBe(true);
        expect(fullShift.skills).toHaveLength(1);

        const settings = makeSettings();
        const upserted = upsertSkillForm(settings, additive);
        expect(upserted.created).toBe(true);
        expect(findSkillForm(settings, 'wolf-aspect')?.skills[0].name).toBe('Lupine Bite');
        expect(findSkillForm(settings, 'WOLF ASPECT')?.replaceSkills).toBe(false);

        // Uncompiled update does not strip compiled metadata or additive skills.
        upsertSkillForm(settings, { name: 'Wolf Aspect', compiled: false, source: 'memo', owners: [{ type: 'race', name: 'Werewolf' }] });
        const reloaded = findSkillForm(settings, 'Wolf Aspect');
        expect(reloaded.compiled).toBe(true);
        expect(reloaded.replaceSkills).toBe(false);
        expect(reloaded.skills[0].name).toBe('Lupine Bite');
        expect(reloaded.owners).toEqual([{ type: 'race', name: 'Werewolf' }]);
    });

    it('appends deduplicated additive form skills onto target.skills and restores originalSkills on revert', () => {
        const state = makeState();
        const caster = getUnitById(state, 'pc-1');
        caster.skills = [
            { id: 'skill-slash', name: 'Slash', kind: 'attack', damage: '1d8', range: 1, maxUses: 0, unlimited: true },
            { id: 'skill-lupine-bite', name: 'Lupine Bite', kind: 'attack', damage: '1d6', range: 1, maxUses: 1, uses: 1 },
            { id: 'wolf-aspect', name: 'Wolf Aspect', kind: 'special', target: 'self', range: 0, maxUses: 2, uses: 2 },
        ];
        const expanded = resolveEffectTemplate([
            { type: 'transform', target: '$caster', formId: 'wolf-aspect', rounds: 3 },
        ], {
            casterId: 'pc-1',
            targetId: 'pc-1',
            forms: {
                'wolf-aspect': {
                    id: 'wolf-aspect',
                    name: 'Wolf Aspect',
                    ac: 15,
                    replaceSkills: false,
                    skills: [
                        { name: ' lupine bite ', kind: 'attack', damage: '1d8+2', range: 1 },
                        { name: 'Moonlit Howl', kind: 'buff', acBonus: 2, range: 0, maxUses: 2 },
                    ],
                    duration: { rounds: 3, permanent: false },
                },
            },
        });
        expect(expanded[0].replaceSkills).toBe(false);
        expect(expanded[0].skills).toHaveLength(2);

        const applied = applySpecialEffects(state, expanded, { casterId: 'pc-1', skillId: 'wolf-aspect' });
        expect(applied.applied).toHaveLength(1);
        expect(caster.skills.map(s => s.name)).toEqual(['Slash', 'Lupine Bite', 'Wolf Aspect', 'Moonlit Howl']);
        const howl = caster.skills.find(s => s.name === 'Moonlit Howl');
        expect(howl).toMatchObject({ kind: 'buff', acBonus: 2, maxUses: 2, side: 'player' });

        restoreCombatScopedState(state);
        expect(caster.transform).toBeNull();
        expect(caster.skills.map(s => s.name)).toEqual(['Slash', 'Lupine Bite', 'Wolf Aspect']);
        expect(caster.skills.find(s => s.id === 'wolf-aspect')?.uses).toBe(1);
    });

    it('attaches compact knownRaces and knownForms to encounter payloads when populated and omits them when empty', () => {
        const emptySettings = makeSettings();
        const baseContext = { playerUnits: [], allies: [], enemies: [], skillRegistry: emptySettings.skillRegistry };
        const emptyPayload = buildEncounterRequestPayload(baseContext, emptySettings, { mode: 'tactical' });
        expect(emptyPayload.knownRaces).toBeUndefined();
        expect(emptyPayload.knownForms).toBeUndefined();

        upsertSkillRace(emptySettings, {
            name: 'Moon Fey',
            brief: 'Luminous sylvan folk.',
            compiled: true,
            traits: { summary: 'Nightvision', weaknesses: ['Cold Iron'] },
            innateSkills: [{ name: 'Starlight Step', kind: 'special', range: 4 }],
            awakened: { minLevel: 5, skill: { name: 'Lunar Eclipse', kind: 'attack', damage: '3d8' } },
        });
        upsertSkillForm(emptySettings, {
            name: 'Wolf Aspect',
            brief: 'Manifest lupine fangs.',
            replaceSkills: false,
            skills: [{ name: 'Lupine Bite', kind: 'attack', damage: '1d8+2', range: 1 }],
        });

        for (const mode of ['tactical', 'traditional']) {
            const payload = buildEncounterRequestPayload(baseContext, emptySettings, { mode });
            expect(payload.knownRaces).toEqual([
                {
                    name: 'Moon Fey',
                    brief: 'Luminous sylvan folk.',
                    traits: 'Nightvision',
                    weaknesses: ['Cold Iron'],
                    innateSkills: ['Starlight Step'],
                    awakenedSkill: 'Lunar Eclipse',
                },
            ]);
            expect(payload.knownForms).toEqual([
                {
                    id: 'wolf-aspect',
                    name: 'Wolf Aspect',
                    replaceSkills: false,
                    brief: 'Manifest lupine fangs.',
                    skills: ['Lupine Bite'],
                },
            ]);
        }
    });
});


