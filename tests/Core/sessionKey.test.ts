/**
 * Ключ разговорной сессии: форма ключа для строковых id с «_» и для id, похожих
 * на JSON, совпадает с `JSON.stringify([...])` — записи БД и memory-сессий
 * прежних версий читаются без миграции.
 */
import { formatSessionKey } from '../../src/core/utils/sessionKey';

describe('formatSessionKey', () => {
    it('личный диалог с числовым id и строковым без «_» сохраняет ключ id', () => {
        expect(formatSessionKey(42, null, null)).toBe('42');
        expect(formatSessionKey('abc', null, null)).toBe('abc');
        expect(formatSessionKey(42, 42, null)).toBe('42');
        expect(formatSessionKey(42, 42, undefined)).toBe('42');
    });

    it('строковый id с «_» собирается в JSON-массив — как JSON.stringify', () => {
        expect(formatSessionKey('U_1', null, null)).toBe('["U_1"]');
        // Идентификатор с кавычкой, слешем и эмодзи кодируется так же, как сериализацией.
        const tricky = 'a_"b\\c😀';
        expect(formatSessionKey(tricky, null, null)).toBe(JSON.stringify([tricky]));
    });

    it('id, похожий на JSON, не делит сессию с таким же ключом другого вида', () => {
        expect(formatSessionKey('["1", "2"]', null, null)).toBe(JSON.stringify(['["1", "2"]']));
        // persistent сохраняет прежний формат записей БД: без JSON-обёртки.
        expect(formatSessionKey('["1", "2"]', null, null, true)).toBe('["1", "2"]');
    });

    it('сохраняет JSON-формат для id с разделителем или зарезервированным префиксом', () => {
        // Детерминированный генератор: воспроизводимо и без внешних зависимостей.
        let seed = 20261220;
        const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
        const chars = [
            'a',
            'Z',
            '0',
            '_',
            '-',
            '"',
            '\\',
            '\n',
            '\t',
            '\u0000',
            'ю',
            '😀',
            '\ud83d',
            ' ',
            '[',
            ']',
        ];
        for (let k = 0; k < 20000; k++) {
            let id = '';
            for (let i = Math.floor(rnd() * 8); i > 0; i--) {
                id += chars[Math.floor(rnd() * chars.length)] as string;
            }
            const withUnderscore = `${id}_x`;
            expect(formatSessionKey(withUnderscore, null, null)).toBe(
                JSON.stringify([withUnderscore]),
            );
            expect(formatSessionKey(`[${id}`, null, null)).toBe(JSON.stringify([`[${id}`]));
        }
    });

    it('группа или тема с «_» в любой части ключа собирается в JSON-массив', () => {
        expect(formatSessionKey('U_1', 'C_9', null)).toBe('["U_1","C_9"]');
        expect(formatSessionKey(42, 'C_9', null)).toBe('["42","C_9"]');
        expect(formatSessionKey(42, 7, 'T_1')).toBe('["42","7","T_1"]');
        expect(formatSessionKey(42, 7, 9)).toBe('42_7_9');
    });
});
