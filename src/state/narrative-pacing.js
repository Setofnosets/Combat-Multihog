const SHARED_NARRATIVE_RULES = `- Simulate realistic time passage; advance the time in the status footer accordingly.
- Multiple skill checks per output are fine when appropriate.
- NPCs are autonomous with their own agendas — {{user}} isn't default leader unless established.
- High-competence/alpha NPCs (e.g. Jack Bauer types) dictate tactics on their own judgment; {{user}}'s agency comes from reacting/executing/leveraging skills within that frame, not commanding it.
- NPCs can express opinions about things, and they can even leave over serious value conflicts.
- NPCs only know what they'd realistically know based on established narrative and their archetype; they're not omniscient.
- NPC tone and behavior is guided by their injected permanent profile (the identity fields above any chronicle lines).`;

const VOICE_LINE = `- Voice: may expand {{user}}'s dialogue/actions consistent with their character.`;

const COMBAT_PACING_HINTS = Object.freeze({
    shorter_outputs: `- In combat: keep action beats punchy and concise — resolve one round of NPC actions cleanly and pause for {{user}} without verbose play-by-play padding.`,
    high_agency: `- In combat: stop after one round of NPC reactions, telegraph enemy intent clearly, and leave room for {{user}} to call tactical moves, positioning, or parley without narrating {{user}}'s actions.`,
    downtime: `- In combat: avoid escalating minor tensions into lethal brawls unless {{user}} initiates hostilities; when a fight does occur, keep stakes grounded and allow quick de-escalation, surrender, or retreat.`,
    normal: `- In combat: resolve one round of NPC actions cleanly, fight only with established present combatants (never conjure unestablished reinforcements), and stop for {{user}}'s next move.`,
});

/**
 * Combat-aware pacing guidance tailored to the active narrative pacing mode.
 * @param {string} pacing
 * @returns {string}
 */
export function buildCombatPacingHint(pacing) {
    if (pacing === 'shorter_outputs') return COMBAT_PACING_HINTS.shorter_outputs;
    if (pacing === 'high_agency') return COMBAT_PACING_HINTS.high_agency;
    if (pacing === 'downtime') return COMBAT_PACING_HINTS.downtime;
    return COMBAT_PACING_HINTS.normal;
}

function wantsCombatHints(options) {
    return !!(options && (options.inCombat || options.includeCombatHints));
}

/**
 * Mode-specific pacing tags for Main `<narrative>` and periodic injection.
 * @param {string} pacing
 * @param {{ inCombat?: boolean, includeCombatHints?: boolean }} [options]
 * @returns {string} empty for normal without combat hints
 */
export function buildNarrativeModeTags(pacing, options = {}) {
    const withCombat = wantsCombatHints(options);
    if (pacing === 'high_agency') {
        const lines = [
            `- Emphasize player-agency. Keep outputs short-to moderate-length to maintain high player agency/room for input.`,
        ];
        if (withCombat) lines.push(buildCombatPacingHint('high_agency'));
        return `<high_agency_mode_on>\n${lines.join('\n')}\n</high_agency_mode_on>`;
    }
    if (pacing === 'shorter_outputs') {
        const lines = [
            `- Keep the output length short/modest; don't let it drift out of control.`,
        ];
        if (withCombat) lines.push(buildCombatPacingHint('shorter_outputs'));
        return `<output_length>\n${lines.join('\n')}\n</output_length>`;
    }
    if (pacing === 'downtime') {
        const lines = [
            `- Keep the pacing relaxed; don't enforce action or "save the world" plots. This is a "slice of life" type of roleplay.`,
        ];
        if (withCombat) lines.push(buildCombatPacingHint('downtime'));
        return `<slice_of_life_mode_on>\n${lines.join('\n')}\n</slice_of_life_mode_on>`;
    }
    if (withCombat) {
        return `<combat_pacing_mode>\n${buildCombatPacingHint('normal')}\n</combat_pacing_mode>`;
    }
    return '';
}

/**
 * True when pacing mode (or active combat hints) has injectable pacing tags.
 * @param {string} pacing
 * @param {{ inCombat?: boolean, includeCombatHints?: boolean }} [options]
 */
export function hasInjectableNarrativePacing(pacing, options = {}) {
    return pacing === 'high_agency'
        || pacing === 'shorter_outputs'
        || pacing === 'downtime'
        || wantsCombatHints(options);
}

/**
 * @param {string} pacing
 * @param {{ inCombat?: boolean, includeCombatHints?: boolean }} [options]
 */
export function buildNarrativePacingSection(pacing, options = {}) {
    const parts = [SHARED_NARRATIVE_RULES];
    if (pacing === 'normal' || pacing === 'shorter_outputs') {
        parts.push(VOICE_LINE);
    }
    const modeTags = buildNarrativeModeTags(pacing, options);
    if (modeTags) parts.push(modeTags);
    return `<narrative>\n${parts.join('\n')}\n</narrative>`;
}
