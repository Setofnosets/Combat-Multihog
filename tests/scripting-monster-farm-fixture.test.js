import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import './setup.js';

vi.mock('../portrait-storage.js', () => ({
    lookupCustomPortraitSrc: () => '',
}));

import {
    buildToolSchemaFromActions,
    getScriptTrackerMeta,
    parseScriptFromJson,
    validateScriptDefinition,
} from '../src/features/scripting/core/script-schema.js';
import {
    createTurnLedger,
    ensureScriptState,
    renderScriptMemo,
    runScriptToolAction,
    runScriptsAfterGenerate,
    runScriptsBeforeGenerate,
} from '../src/features/scripting/core/script-engine.js';
import { registerScriptCardMetaResolver, renderMemoAsCards } from '../renderer.js';

const FIXTURE_RAW = readFileSync(
    new URL('./fixtures/my-monster-farm-v2.script.json', import.meta.url),
    'utf8',
);

function loadScript() {
    const parsed = parseScriptFromJson(FIXTURE_RAW);
    expect(parsed.ok).toBe(true);
    const validation = validateScriptDefinition(parsed.script);
    expect(validation.valid).toBe(true);
    return parsed.script;
}

describe('My Monster Farm v.2 Python Companion Script', () => {
    it('passes schema validation, character binding, and tool schema compilation', () => {
        const script = loadScript();
        expect(script.id).toBe('my_monster_farm_v2');
        expect(script.name).toBe('My Monster Farm v.2');
        expect(script.lang).toBe('python');
        expect(script.scope).toBe('character');
        expect(script.boundCharacters).toEqual(['My Monster Farm v.2']);
        expect(script.trackerTag).toBe('FARM_LEDGER');
        expect(script.trackerLabel).toBe('Farm Ledger');
        expect(script.extraTrackerTags).toEqual([
            { tag: 'FARM_RELATIONSHIPS', label: 'Farm Relationships', icon: '💞' },
        ]);
        expect(script.commandPrefix).toBe('!farm');
        expect(script.toolEnabled).toBe(true);
        expect(script.toolName).toBe('Script_MonsterFarm');
        expect(script.toolActions.length).toBe(13);

        const toolSchema = buildToolSchemaFromActions(script);
        expect(toolSchema.name).toBe('Script_MonsterFarm');
        expect(toolSchema.parameters.properties.action.enum).toContain('set_active_path');
        expect(toolSchema.parameters.properties.action.enum).toContain('feed_request');
    });

    it('initializes Day 1 farm state, residents, and hornet scouts quest', async () => {
        const script = loadScript();
        const ensured = await ensureScriptState(script, null, {});
        expect(ensured.ok).toBe(true);
        const s = ensured.state;
        expect(s.day).toBe(1);
        expect(s.season).toBe('Early Spring');
        expect(s.funds).toBe(120);
        expect(s.debt).toBe(0);
        expect(s.food).toEqual({ general_feed: 35, fresh_greens: 8, meat: 1 });
        expect(Object.keys(s.residents)).toEqual(['mira', 'nettie', 'lopa', 'brielle']);
        expect(s.quests[0]).toMatchObject({
            id: 'hornet_scouts',
            status: 'active',
            reward_flag: 'hornet_scouts_cleared',
        });
    }, 15000);

    it('supports both !farm plumbing commands (stripped) and raw /commands (kept for RP)', async () => {
        const script = loadScript();
        let state = (await ensureScriptState(script, null, {})).state;

        // Meta plumbing command -> stripCommand: true
        const flagRun = await runScriptsBeforeGenerate(
            [script],
            { [script.id]: state },
            { userMessage: '!farm flag holstaur_asked_halter true' },
        );
        expect(flagRun.stripCommand).toBe(true);
        state = flagRun.updatedStates[script.id];
        expect(state.flags.holstaur_asked_halter).toBe(true);

        // Raw card /command -> stripCommand: false
        const marketRun = await runScriptsBeforeGenerate(
            [script],
            { [script.id]: state },
            { userMessage: '/market silk' },
        );
        expect(marketRun.stripCommand).toBe(false);
        expect(marketRun.promptInjections[0].text).toContain('Silk Lane');
        expect(marketRun.promptInjections[0].text).toContain('spider_silk 14g');
    }, 15000);

    it('enforces gate prerequisites strictly, applies Fx on 3-stage TF paths, and supports --force', async () => {
        const script = loadScript();
        let state = (await ensureScriptState(script, null, {})).state;

        // Unmet gate should block
        const blocked = await runScriptToolAction(
            script,
            state,
            'set_active_path',
            { resident: 'mira', target_id: 'holstaur_halter_and_bell' },
            {},
            createTurnLedger(),
        );
        expect(blocked.toolResult.ok).toBe(false);
        expect(blocked.toolResult.blocked).toBe(true);
        expect(blocked.toolResult.missing.length).toBeGreaterThan(0);

        // Satisfy gates for holstaur_herd_kindred S1 -> S2 -> S3
        state.residents.mira.trust = 88;
        state.upgrades.mineral_lick = 1;
        state.ecology.field_health = 60;
        state.counters.direct_milk_scenes = 5;
        state.counters.pasture_nights = 6;
        state.flags.player_consent_holstaur_tf_1 = true;
        state.flags.player_consent_holstaur_tf_2 = true;
        state.flags.holstaur_cream_gift_accepted = true;
        state.flags.player_confirm_holstaur_tf_3 = true;

        const s2Res = await runScriptToolAction(
            script,
            state,
            'set_active_path',
            { resident: 'mira', target_id: 'holstaur_herd_kindred', stage: 'S2' },
            {},
            createTurnLedger(),
        );
        expect(s2Res.toolResult.ok).toBe(true);
        state = s2Res.state;
        expect(state.residents.mira.active_path).toBe('holstaur_herd_kindred');
        expect(state.residents.mira.path_stage).toBe('S2');
        expect(state.player.tf.holstaur).toBe(2);
        expect(state.player.traits.herd_empathy).toBe(true);

        const s3Res = await runScriptToolAction(
            script,
            state,
            'set_active_path',
            { resident: 'mira', target_id: 'holstaur_herd_kindred', stage: 'S3' },
            {},
            createTurnLedger(),
        );
        expect(s3Res.toolResult.ok).toBe(true);
        state = s3Res.state;
        expect(state.player.tf.holstaur).toBe(3);
        expect(state.player.traits.pasture_kin).toBe(true);

        // Stage-3 TF purify blocked without Unicorn Purge, allowed with flag
        const purifyBlocked = await runScriptToolAction(
            script,
            state,
            'farm_action',
            { op: 'purify', target: 'holstaur' },
            {},
            createTurnLedger(),
        );
        expect(purifyBlocked.toolResult.ok).toBe(false);

        state.flags.unicorn_purge_available = true;
        const purifyOk = await runScriptToolAction(
            script,
            state,
            'farm_action',
            { op: 'purify', target: 'holstaur' },
            {},
            createTurnLedger(),
        );
        expect(purifyOk.toolResult.ok).toBe(true);
        expect(purifyOk.state.player.tf.holstaur).toBeUndefined();
    }, 15000);

    it('enforces safeword consent boundary, Bad Ending Warning Gate sequence, and /feed confirmation', async () => {
        const script = loadScript();
        let state = (await ensureScriptState(script, null, {})).state;

        // 1. Two-step /feed -> /confirm feed safety gate
        const reqRun = await runScriptsBeforeGenerate(
            [script],
            { [script.id]: state },
            { userMessage: '/feed Fenris with Lopa' },
        );
        state = reqRun.updatedStates[script.id];
        expect(state.pending_feed).toEqual({ predator: 'Fenris', target: 'Lopa' });
        expect(state.residents.lopa).toBeDefined();

        const confRun = await runScriptsBeforeGenerate(
            [script],
            { [script.id]: state },
            { userMessage: '/confirm feed' },
        );
        state = confRun.updatedStates[script.id];
        expect(state.pending_feed).toBeNull();
        expect(state.residents.lopa).toBeUndefined();
        expect(state.reputation.dark_whispers).toBe(15);

        // 2. Wild Threat route refuses safeword, and Bad Ending requires Warning Gate first
        state.flags.lamia_grapple_lost = true;
        const threatRes = await runScriptToolAction(
            script,
            state,
            'set_active_path',
            { target_id: 'threat_lamia_coiled_and_kept' },
            {},
            createTurnLedger(),
        );
        expect(threatRes.toolResult.ok).toBe(true);
        state = threatRes.state;
        expect(state.player.statuses.captive_lamia).toBe(true);

        const safewordDenied = await runScriptToolAction(
            script,
            state,
            'farm_action',
            { op: 'safeword' },
            {},
            createTurnLedger(),
        );
        expect(safewordDenied.toolResult.ok).toBe(false);

        // Trigger Warning Gate on /endday when Autumn/Winter, days_captive >= 8, food.meat == 0
        state.season = 'Winter';
        state.food.meat = 0;
        state.player.days_captive = 8;
        const dayRes = await runScriptToolAction(
            script,
            state,
            'end_day',
            { days: 1 },
            {},
            createTurnLedger(),
        );
        state = dayRes.state;
        expect(state.flags.lamia_hunger_warning).toBe(true);
    }, 15000);

    it('handles Corvin Vale 5% merchant fee, species aliases, quests, turn dedup, and HUD rendering', async () => {
        const script = loadScript();
        let state = (await ensureScriptState(script, null, {})).state;
        state.products.spider_silk = 10; // 10 * 14g = 140g gross, 5% fee = 7g, net = 133g

        const sellRes = await runScriptToolAction(
            script,
            state,
            'economy_tx',
            { op: 'sell', target: 'spider_silk', amount: 10 },
            {},
            createTurnLedger(),
        );
        expect(sellRes.toolResult.ok).toBe(true);
        state = sellRes.state;
        expect(state.funds).toBe(120 + 133);
        expect(state.products.spider_silk).toBe(0);

        // Species alias canonicalization (Drider -> arachne)
        const addRes = await runScriptToolAction(
            script,
            state,
            'manage_resident',
            { op: 'add', resident: 'Vespera', species: 'Drider', subtype: 'Drider' },
            {},
            createTurnLedger(),
        );
        state = addRes.state;
        expect(state.residents.vespera.species).toBe('arachne');

        // Quest completion sets hornet_scouts_cleared
        const qRes = await runScriptToolAction(
            script,
            state,
            'farm_action',
            { op: 'quest_complete', target: 'hornet_scouts' },
            {},
            createTurnLedger(),
        );
        state = qRes.state;
        expect(state.flags.hornet_scouts_cleared).toBe(true);

        // Pre-turn command + turn-ledger deduplication
        const beforeRun = await runScriptsBeforeGenerate(
            [script],
            { [script.id]: state },
            { userMessage: '!farm end_day' },
        );
        state = beforeRun.updatedStates[script.id];
        expect(state.day).toBe(2);

        const dupTool = await runScriptToolAction(
            script,
            state,
            'end_day',
            {},
            {},
            beforeRun.ledger,
        );
        expect(dupTool.deduped).toBe(true);

        const afterRun = await runScriptsAfterGenerate(
            [script],
            { [script.id]: state },
            { assistantMessage: 'Day 2 dawns over Thalorim.' },
            beforeRun.ledger,
        );
        state = afterRun.updatedStates[script.id];

        // HUD rendering with ((BAR)) and ((PILLS)) across both FARM_LEDGER and FARM_RELATIONSHIPS
        const memoRes = await renderScriptMemo(script, state, {});
        const ledgerBody = memoRes.memoBlocks.FARM_LEDGER;
        const relBody = memoRes.memoBlocks.FARM_RELATIONSHIPS;
        expect(memoRes.memoBlock).toBe(ledgerBody);
        expect(ledgerBody).toContain('Day 2 | Early Spring');
        expect(ledgerBody).toContain('((BARGREEN))');
        expect(ledgerBody).toContain('((PILLS))');
        expect(relBody).toContain('((NPC)) Mira');

        registerScriptCardMetaResolver((tag) => getScriptTrackerMeta(script, tag));
        const html = renderMemoAsCards(
            `[FARM_LEDGER]\n${ledgerBody}\n[/FARM_LEDGER]\n[FARM_RELATIONSHIPS]\n${relBody}\n[/FARM_RELATIONSHIPS]`,
            null,
            {},
        );
        expect(html).toContain('🌾 Farm Ledger');
        expect(html).toContain('💞 Farm Relationships');
        expect(html).toContain('rt-multi-marker-row--columns');
        expect(html).toContain('rt-entity-row');
        expect(html).toContain('rt-unit-pill');
        expect(html).not.toContain('((BAR');
        expect(html).not.toContain('((PILLS');
        expect(html).not.toContain('||');
    }, 15000);

    it('renders complete Day 1 FARM_LEDGER metrics and drives manual + automatic Concerns & Leads lifecycle', async () => {
        const script = loadScript();
        let state = await ensureScriptState(script, undefined, { characterName: 'My Monster Farm v.2' });

        const day1Memo = await renderScriptMemo(script, state, {});
        const ledger = day1Memo.memoBlocks.FARM_LEDGER;
        expect(ledger).toContain('((GOLD)) Funds: 120g || ((INFO)) Debt: 0g');
        expect(ledger).toContain('35 feed | 8 greens | 1 meat | 3 compost | 0 parts');
        expect(ledger).toContain('Products: none stocked');
        expect(ledger).toContain('Barn 4/10 | Pasture 2/8 | Hive 1/2 | Garden 1/6 | Cellar 0/4');
        expect(ledger).toContain('Village Trust 8, Market Fame 4, Dark Whispers 0');
        for (const label of [
            'Herd Trust: 31/100',
            'Herd Morale: 50/100',
            'Herd Fatigue: 12/100',
            'Herd Safety: 24/100',
            'Discipline: 18/100',
            'Autonomy: 10/100',
            'Pest Pressure: 22/100',
            'Disease Risk: 14/100',
            'Predator Pressure: 9/100',
            'Visitor Safety: 52/100',
            'Field Health: 38/100',
            'Pollination: 24/100',
            'Biosecurity: 20/100',
            'Compost Quality: 16/100',
        ]) {
            expect(ledger).toContain(label);
        }
        expect(ledger).toContain('leaking barn roof, hornet scouts, chewed grain bin, tracks near lower fence');
        expect(ledger).toContain('textile guild seeking spider silk, broken rafters could become web-loft anchors');

        // Manual concern/lead tool actions + lead promotion to quest
        const cAdd = await runScriptToolAction(script, state, 'farm_action', {
            op: 'concern_add',
            target: 'frost draft in cellar',
        }, {}, createTurnLedger());
        expect(cAdd.ok).toBe(true);
        state = cAdd.state;
        expect(cAdd.memoBlocks.FARM_LEDGER).toContain('frost draft in cellar');

        const cRes = await runScriptToolAction(script, state, 'farm_action', {
            op: 'concern_resolve',
            target: 'frost draft',
        }, {}, createTurnLedger());
        expect(cRes.ok).toBe(true);
        state = cRes.state;
        expect(cRes.memoBlocks.FARM_LEDGER).not.toContain('frost draft in cellar');

        const lAdd = await runScriptToolAction(script, state, 'farm_action', {
            op: 'lead_add',
            target: 'apothecary wants honey',
        }, {}, createTurnLedger());
        state = lAdd.state;
        expect(lAdd.memoBlocks.FARM_LEDGER).toContain('apothecary wants honey');

        const lProm = await runScriptToolAction(script, state, 'farm_action', {
            op: 'lead_promote',
            target: 'apothecary wants honey',
            note: 'apothecary_honey_contract',
        }, {}, createTurnLedger());
        expect(lProm.ok).toBe(true);
        state = lProm.state;
        expect(lProm.memoBlocks.FARM_LEDGER).not.toContain('Possible Leads: ((PILLS)) textile guild seeking spider silk, broken rafters could become web-loft anchors, apothecary wants honey');
        expect(state.quests.some((q) => q.id === 'apothecary_wants_honey' && q.status === 'active')).toBe(true);

        // Pre-turn !farm concern / lead commands
        const cmdConcern = await runScriptsBeforeGenerate([script], { [script.id]: state }, { userMessage: '!farm concern resolve chewed grain bin' });
        state = cmdConcern.updatedStates[script.id];
        expect(cmdConcern.memoPatches.FARM_LEDGER).not.toContain('chewed grain bin');

        // Auto-resolution hooks via flags & upgrades
        state = (await runScriptToolAction(script, state, 'set_flag', { flag: 'hornet_scouts_cleared', value: true }, {}, createTurnLedger())).state;
        state = (await runScriptToolAction(script, state, 'set_flag', { flag: 'barn_roof_repaired', value: true }, {}, createTurnLedger())).state;
        state = (await runScriptToolAction(script, state, 'set_flag', { flag: 'silk_contract_active', value: true }, {}, createTurnLedger())).state;
        state = (await runScriptToolAction(script, state, 'economy_tx', { op: 'upgrade', target: 'web_loft', unit_price: 50 }, {}, createTurnLedger())).state;

        const finalLedger = (await renderScriptMemo(script, state, {})).memoBlocks.FARM_LEDGER;
        expect(finalLedger).not.toContain('hornet scouts');
        expect(finalLedger).not.toContain('leaking barn roof');
        expect(finalLedger).not.toContain('textile guild seeking spider silk');
        expect(finalLedger).not.toContain('broken rafters could become web-loft anchors');
        expect(finalLedger).toContain('Web Loft 0/1');
    }, 15000);

    it('renders FARM_RELATIONSHIPS NPC cards, resident-scoped flags/flavors/notes, readiness hints, and Wild Threat cards', async () => {
        const script = loadScript();
        let state = await ensureScriptState(script, undefined, { characterName: 'My Monster Farm v.2' });

        const day1Rel = (await renderScriptMemo(script, state, {})).memoBlocks.FARM_RELATIONSHIPS;
        expect(day1Rel).toContain('((NPC)) Mira (holstaur | female | task: dairy)');
        expect(day1Rel).toContain('((NPC)) Nettie (kikimora | female | task: upkeep)');
        expect(day1Rel).toContain('((NPC)) Lopa (wererabbit | female | task: garden)');
        expect(day1Rel).toContain('((NPC)) Brielle (honey_bee | female | task: hive)');
        expect(day1Rel).toContain('Profile: ((PILLS)) gentle, steadfast');
        expect(day1Rel).toContain('Trust: 35/100 || ((BAR)) Morale: 52/100 || ((BAR)) Fatigue: 12/100');
        expect(day1Rel).toContain('Next:');

        // Flavors capped at 2 + note via manage_resident
        const mrRes = await runScriptToolAction(script, state, 'manage_resident', {
            op: 'update',
            resident: 'Mira',
            trust_delta: 25,
            morale_delta: 10,
            flavors: 'warm, patient, third_ignored',
            note: 'Prefers evening brushing',
        }, {}, createTurnLedger());
        expect(mrRes.ok).toBe(true);
        state = mrRes.state;
        expect(state.residents.mira.flavors).toEqual(['warm', 'patient']);
        expect(state.residents.mira.note).toBe('Prefers evening brushing');

        // Add soft_halter + another Holstaur resident (Bella) without the flag
        state = (await runScriptToolAction(script, state, 'economy_tx', { op: 'buy', target: 'soft_halter', amount: 1, unit_price: 20 }, {}, createTurnLedger())).state;
        state = (await runScriptToolAction(script, state, 'manage_resident', {
            op: 'add',
            resident: 'Bella',
            species: 'holstaur',
            trust_delta: 60,
            morale_delta: 60,
        }, {}, createTurnLedger())).state;

        // Set resident-scoped flag ONLY on Mira
        state = (await runScriptToolAction(script, state, 'set_flag', {
            flag: 'holstaur_asked_halter',
            value: true,
            resident: 'Mira',
        }, {}, createTurnLedger())).state;
        expect(state.flags.holstaur_asked_halter).toBeUndefined();
        expect(state.residents.mira.flags.holstaur_asked_halter).toBe(true);

        const miraEval = await runScriptToolAction(script, state, 'evaluate_gates', {
            target_id: 'holstaur_halter_and_bell',
            resident: 'Mira',
        }, {}, createTurnLedger());
        expect(miraEval.toolResult.passed).toBe(true);

        const bellaEval = await runScriptToolAction(script, state, 'evaluate_gates', {
            target_id: 'holstaur_halter_and_bell',
            resident: 'Bella',
        }, {}, createTurnLedger());
        expect(bellaEval.toolResult.passed).toBe(false);

        // Pre-turn !farm flavor / note / rflag commands
        const cmdRes = await runScriptsBeforeGenerate([script], { [script.id]: state }, { userMessage: '!farm note Nettie Guarding cellar keys' });
        state = cmdRes.updatedStates[script.id];
        expect(state.residents.nettie.note).toBe('Guarding cellar keys');

        // Activate Wild Threat -> appears as [THREAT] ((NPC)) card; contain removes it
        state = (await runScriptToolAction(script, state, 'set_active_path', {
            target_id: 'threat_lamia_coiled_and_kept',
            force: true,
        }, {}, createTurnLedger())).state;

        const withThreatRel = (await renderScriptMemo(script, state, {})).memoBlocks.FARM_RELATIONSHIPS;
        expect(withThreatRel).toContain('Note: Prefers evening brushing');
        expect(withThreatRel).toContain('Flags: ((PILLS)) flag:holstaur_asked_halter');
        expect(withThreatRel).toContain('Ready: ((SUCCESS)) Halter & Bell (holstaur_halter_and_bell)');
        expect(withThreatRel).toContain('((NPC)) Lamia [THREAT] (lamia)');
        expect(withThreatRel).toContain('Threat Route: Coiled & Kept (threat_lamia_coiled_and_kept)');

        const contained = await runScriptToolAction(script, state, 'farm_action', {
            op: 'contain',
            target: 'lamia',
        }, {}, createTurnLedger());
        expect(contained.memoBlocks.FARM_RELATIONSHIPS).not.toContain('[THREAT]');

        registerScriptCardMetaResolver((tag) => getScriptTrackerMeta(script, tag));
        const html = renderMemoAsCards(`[FARM_RELATIONSHIPS]\n${withThreatRel}\n[/FARM_RELATIONSHIPS]`, null, {});
        expect(html).toContain('💞 Farm Relationships');
        expect(html).toContain('rt-entity-row');
        expect(html).toContain('rt-multi-marker-row--columns');
        expect(html).not.toContain('((BAR');
        expect(html).not.toContain('((PILLS');
        expect(html).not.toContain('||');
    }, 15000);
});
