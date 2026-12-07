import { describe, expect, it, vi } from 'vitest';

const mockState = {
    settings: {},
    chatId: 'chat-creator-test',
    savedCount: 0,
    chatStateSaved: [],
    mirrored: [],
};

vi.mock('../../../../script.js', () => ({
    getRequestHeaders: () => ({}),
}));

vi.mock('../state-manager.js', () => ({
    getSettings: () => mockState.settings,
    saveChatState: (id) => { mockState.chatStateSaved.push(id); },
    DEFAULT_PC_SECTIONS: [],
    getActiveChatId: () => mockState.chatId,
}));

vi.mock('../llm-client.js', () => ({
    sendStateRequest: vi.fn().mockRejectedValue(new Error('offline in test')),
}));

vi.mock('../src/app/runtime-bridge.js', () => ({
    saveSettings: () => { mockState.savedCount += 1; },
    sendDirectPrompt: vi.fn(),
    refreshAgentManifestNow: vi.fn(),
    refreshRenderedView: vi.fn(),
    syncTimeFormatSettingsUi: vi.fn(),
}));

vi.mock('../ui-editors.js', () => ({
    openPcSectionEditor: vi.fn(),
}));

vi.mock('../src/features/skill-registry/skill-lorebook.js', () => ({
    scheduleSkillLorebookMirror: (settings, opts) => { mockState.mirrored.push(opts?.chatId || ''); },
}));

import { initializeClassSystemForNewCharacter } from '../character-creator.js';
import { getClassSystemState } from '../src/features/class-system/class-system-store.js';
import { findSkillClass, findSkillRace } from '../src/features/skill-registry/skill-registry.js';

describe('Character Creator Dynamic Class System auto-initialization', () => {
    it('compiles starting class card, seeds promotion paths, updates [CLASS_SYSTEM] and [ABILITIES], and respects chat ownership', async () => {
        mockState.settings = {
            classSystemEnabled: true,
            classSystemAllowLewdClasses: true,
            chatLinkEnabled: true,
            currentMemo: [
                '[CHARACTER]',
                'Name: Seraphina',
                'Class: Velvet Courtesan (Level 1)',
                'HP: 14/14',
                '[/CHARACTER]',
                '[ABILITIES]',
                '[/ABILITIES]',
            ].join('\n'),
            skillRegistry: { version: 2, entries: {}, classes: {} },
            classSystemByChat: {},
        };
        mockState.savedCount = 0;
        mockState.chatStateSaved = [];
        mockState.mirrored = [];

        const res = await initializeClassSystemForNewCharacter({
            settings: mockState.settings,
            chatId: 'chat-creator-test',
            canCommit: () => true,
            fallbackClassName: 'Adventurer',
            charName: 'Seraphina',
            genre: 'fantasy',
        });

        expect(res.ok).toBe(true);
        expect(res.className).toBe('Velvet Courtesan');

        const card = findSkillClass(mockState.settings, 'Velvet Courtesan');
        expect(card).toBeTruthy();
        expect(card.compiled).toBe(true);
        expect(card.lewdCompatible).toBe(true);

        const csState = getClassSystemState(mockState.settings, 'chat-creator-test');
        expect(csState.activeClassName).toBe('Velvet Courtesan');
        expect(csState.roster.promotions.length).toBeGreaterThanOrEqual(1);

        expect(mockState.settings.currentMemo).toContain('[CLASS_SYSTEM]');
        expect(mockState.settings.currentMemo).toContain('Velvet Courtesan');
        expect(mockState.settings.currentMemo).toContain("Velvet Courtesan's Allure");
        expect(mockState.savedCount).toBeGreaterThanOrEqual(1);
        expect(mockState.chatStateSaved).toContain('chat-creator-test');
        expect(mockState.mirrored).toContain('chat-creator-test');

        // Respects chat ownership guard (canCommit returning false skips commit)
        const skipped = await initializeClassSystemForNewCharacter({
            settings: mockState.settings,
            chatId: 'chat-other',
            canCommit: () => false,
            fallbackClassName: 'Knight',
            charName: 'Other',
        });
        expect(skipped.ok).toBe(false);
        expect(skipped.skipped).toBe(true);
        expect(getClassSystemState(mockState.settings, 'chat-other')).toBeNull();
    });

    it('extracts starting class from standard Multihog [CHARACTER] header format (Name (Class): HP) without needing a Class: line', async () => {
        mockState.settings = {
            classSystemEnabled: true,
            classSystemAllowLewdClasses: false,
            chatLinkEnabled: false,
            currentMemo: [
                '[CHARACTER]',
                'Korgath Iron-Hide (Dwarven Warrior): 32/32 HP',
                'Willpower: 12/12',
                '[/CHARACTER]',
                '[ABILITIES]',
                '[/ABILITIES]',
            ].join('\n'),
            skillRegistry: { version: 2, entries: {}, classes: {} },
            classSystemByChat: {},
        };

        const res = await initializeClassSystemForNewCharacter({
            settings: mockState.settings,
            chatId: 'chat-multihog-header',
            canCommit: () => true,
        });

        expect(res.ok).toBe(true);
        expect(res.className).toBe('Dwarven Warrior');
        expect(findSkillClass(mockState.settings, 'Dwarven Warrior')?.compiled).toBe(true);
        expect(mockState.settings.currentMemo).toContain('[CLASS_SYSTEM]');
        expect(mockState.settings.currentMemo).toContain('Active Class: ((BADGE)) Dwarven Warrior (Novice)');
    });

    it('seeds player race and Draft registry entry when classSystemRacesEnabled is true (from memo or fallbackRaceName)', async () => {
        mockState.settings = {
            classSystemEnabled: true,
            classSystemRacesEnabled: true,
            classSystemRaceEvolutionsEnabled: false,
            classSystemTransformationsEnabled: false,
            classSystemAllowLewdClasses: false,
            chatLinkEnabled: false,
            currentMemo: [
                '[CHARACTER]',
                'Aria (Paladin): 24/24 HP',
                'Species: High Elf',
                '[/CHARACTER]',
                '[ABILITIES]',
                '[/ABILITIES]',
            ].join('\n'),
            skillRegistry: { version: 2, skills: {}, forms: {}, classes: {}, races: {} },
            classSystemByChat: {},
        };

        const res = await initializeClassSystemForNewCharacter({
            settings: mockState.settings,
            chatId: 'chat-creator-race-memo',
            canCommit: () => true,
        });

        expect(res.ok).toBe(true);
        expect(res.raceName).toBe('High Elf');
        const csState = getClassSystemState(mockState.settings, 'chat-creator-race-memo');
        expect(csState.raceId).toBe('high-elf');
        expect(csState.raceName).toBe('High Elf');

        const raceEntry = findSkillRace(mockState.settings, 'High Elf');
        expect(raceEntry).toBeTruthy();
        expect(raceEntry.compiled).toBe(false);
        expect(raceEntry.owners).toEqual(expect.arrayContaining([{ type: 'character', name: 'Aria' }]));
        expect(mockState.settings.currentMemo).toContain('Race: ((BADGE)) High Elf');

        // Fallback race name from creator Species field when [CHARACTER] omitted Species
        mockState.settings.currentMemo = [
            '[CHARACTER]',
            'Bram (Fighter): 20/20 HP',
            '[/CHARACTER]',
            '[ABILITIES]',
            '[/ABILITIES]',
        ].join('\n');
        const fallbackRes = await initializeClassSystemForNewCharacter({
            settings: mockState.settings,
            chatId: 'chat-creator-race-fallback',
            canCommit: () => true,
            fallbackRaceName: 'Tiefling',
            charName: 'Bram',
        });

        expect(fallbackRes.ok).toBe(true);
        expect(fallbackRes.raceName).toBe('Tiefling');
        const tieflingEntry = findSkillRace(mockState.settings, 'Tiefling');
        expect(tieflingEntry).toBeTruthy();
        expect(tieflingEntry.compiled).toBe(false);
        expect(tieflingEntry.owners).toEqual(expect.arrayContaining([{ type: 'character', name: 'Bram' }]));
        expect(mockState.settings.currentMemo).toContain('Race: ((BADGE)) Tiefling');
    });
});
