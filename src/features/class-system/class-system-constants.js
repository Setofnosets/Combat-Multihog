/**
 * class-system-constants.js — shared constants, bounded-accuracy caps, and
 * pure mastery-tier helpers for the opt-in Dynamic Class System.
 *
 * Deliberately dependency-free so every class-system module and test can
 * import it without risk of circular dependencies.
 */

export const CLASS_SYSTEM_VERSION = 1;
export const CLASS_SYSTEM_BY_CHAT_KEY = 'classSystemByChat';
export const CLASS_SYSTEM_MAX_SNAPSHOTS = 20;
export const CLASS_SYSTEM_MAX_APPLIED_KEYS = 50;
export const CLASS_SYSTEM_MAX_RECENT_EVENTS = 24;

export const CLASS_KINDS = Object.freeze([
    'base',
    'promotion',
    'hybrid',
    'discoverable',
    'forced',
]);

export const CLASS_MASTERY_TIERS = Object.freeze([
    Object.freeze({ id: 'novice', label: 'Novice', min: 0, max: 24 }),
    Object.freeze({ id: 'apprentice', label: 'Apprentice', min: 25, max: 49 }),
    Object.freeze({ id: 'adept', label: 'Adept', min: 50, max: 74 }),
    Object.freeze({ id: 'expert', label: 'Expert', min: 75, max: 99 }),
    Object.freeze({ id: 'mastered', label: 'Mastered', min: 100, max: 100 }),
]);

export const CLASS_MASTERY_TIER_IDS = Object.freeze(
    CLASS_MASTERY_TIERS.map(tier => tier.id),
);

export const CLASS_MASTERY_TICK_AMOUNTS = Object.freeze({
    minor: 5,
    moderate: 12,
    major: 25,
    combatMinion: 6,
    combatSoldier: 8,
    combatElite: 12,
    combatBoss: 18,
    combatLegendary: 25,
    skillUse: 3,
    skillUseEncounterCap: 9,
    levelUp: 15,
});

/** Bounded accuracy caps for cumulative permanent mastery bonuses across all mastered classes. */
export const CLASS_MAX_CUMULATIVE_SAVE_BONUS = 2;
export const CLASS_MAX_CUMULATIVE_SKILL_BONUS = 3;

/**
 * Resolve the mastery tier descriptor for a numeric mastery score (`0–100`).
 * @param {number} mastery
 * @returns {{ id: string, label: string, min: number, max: number }}
 */
export function getMasteryTier(mastery) {
    const raw = Number(mastery);
    const value = Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 0;
    for (let index = CLASS_MASTERY_TIERS.length - 1; index >= 0; index -= 1) {
        const tier = CLASS_MASTERY_TIERS[index];
        if (value >= tier.min) return tier;
    }
    return CLASS_MASTERY_TIERS[0];
}

/**
 * Return the `0..4` index for either a tier id (`'novice'..'mastered'`) or a numeric mastery value.
 * @param {string|number} tierIdOrMastery
 * @returns {number}
 */
export function getMasteryTierIndex(tierIdOrMastery) {
    if (typeof tierIdOrMastery === 'number') {
        const tier = getMasteryTier(tierIdOrMastery);
        return CLASS_MASTERY_TIER_IDS.indexOf(tier.id);
    }
    const id = String(tierIdOrMastery || '').trim().toLowerCase();
    const idx = CLASS_MASTERY_TIER_IDS.indexOf(id);
    if (idx >= 0) return idx;
    const numeric = Number(tierIdOrMastery);
    if (Number.isFinite(numeric)) {
        return CLASS_MASTERY_TIER_IDS.indexOf(getMasteryTier(numeric).id);
    }
    return 0;
}

/**
 * Clamp a mastery score into `0–100`, honoring the optional Capstone Gate.
 * When `requireCapstone` is true and `!capstoneCompleted`, normal progression
 * holds at `99` and sets `capstonePending = true` until the Capstone Trial is completed.
 *
 * @param {number} value
 * @param {{ requireCapstone?: boolean, capstoneCompleted?: boolean }} [options]
 * @returns {{ mastery: number, capstonePending: boolean, mastered: boolean, tier: { id: string, label: string, min: number, max: number } }}
 */
export function clampMastery(value, options = {}) {
    const requireCapstone = options?.requireCapstone === true;
    const capstoneCompleted = options?.capstoneCompleted === true;
    const numeric = Number(value);
    const bounded = Number.isFinite(numeric)
        ? Math.max(0, Math.min(100, Math.round(numeric)))
        : 0;

    if (requireCapstone && !capstoneCompleted && bounded >= 100) {
        return {
            mastery: 99,
            capstonePending: true,
            mastered: false,
            tier: getMasteryTier(99),
        };
    }

    const mastered = bounded >= 100;
    return {
        mastery: bounded,
        capstonePending: false,
        mastered,
        tier: getMasteryTier(bounded),
    };
}
