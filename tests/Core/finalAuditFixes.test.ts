/**
 * Регрессионные тесты финальных исправлений аудита 3.2.0:
 * утилиты, NLU/валидаторы, память сессий, хуки и редакция URL.
 */
import {
    AppContext,
    MemorySessionStorage,
    Nlu,
    Text,
    safeStringify,
    type BotController,
} from '../../src';
import { validators } from '../../src/validate';
import { TurnHooks } from '../../src/core/utils/TurnHooks';
import { isRegexLikelySafe } from '../../src/core/utils/utils';
import { isPrivateOrReservedHost } from '../../src/api/request/hosts';
import { redactUrl } from '../../src/utils/standard/redact';

describe('ReDoS: управляющие escape, классы и регистр', () => {
    it.each([
        '^\\n+\\x0a+$',
        '^(?<x>\\w+)z\\k<x>{2,}$',
        '^' + '\\cJ+\\x0a+'.repeat(4) + '$',
        '^' + '[\\n]+[\\x0a]+'.repeat(4) + '$',
        '^' + '\\0+\\x00+'.repeat(4) + '$',
        '^' + '[\\t]+[\\x09]+'.repeat(4) + '$',
        '^' + '[\\x61-\\x7a]+[a-z]+'.repeat(4) + '$',
        '^' + '\\s+\\u00a0+'.repeat(4) + '$',
        '^' + ' + +'.repeat(4) + '$',
    ])('опасный шаблон %s не проходит проверку', (pattern) => {
        expect(isRegexLikelySafe(pattern, true)).toBe(false);
    });

    it('флаг i делает однобуквенные классы пересекающимися', () => {
        const pattern = '^' + 'a+A+'.repeat(4) + '$';
        expect(isRegexLikelySafe(pattern, true, 'i')).toBe(false);
        expect(isRegexLikelySafe(pattern, true)).toBe(true);
    });

    it('обычное выражение остаётся безопасным', () => {
        expect(isRegexLikelySafe('^\\d{2,4}$', true)).toBe(true);
        expect(isRegexLikelySafe('^[a-z]+[0-9]+x$', true, 'ium')).toBe(true);
    });
});

describe('MemorySessionStorage: дробный maxSize', () => {
    it('maxSize=0.5 превращается в один слот, а не в ноль', () => {
        const storage = new MemorySessionStorage<number>({ maxSize: 0.5 });
        expect(storage.maxSize).toBe(1);
        storage.set('a', 1);
        storage.set('b', 2);
        expect(storage.size).toBe(1);
        expect(storage.get('b')).toBe(2);
    });
});

describe('Утилиты и URL', () => {
    it('Text.isUrl не зависит от регистра схемы', () => {
        expect(Text.isUrl('HTTP://example.com')).toBe(true);
        expect(Text.isUrl('HtTpS://example.com/path')).toBe(true);
    });

    it('safeStringify(undefined) возвращает строку по контракту', () => {
        expect(safeStringify(undefined)).toBe('undefined');
        expect(safeStringify(Symbol('s'))).toBe('Symbol(s)');
    });

    it('isPrivateOrReservedHost блокирует localhost.. и localhost.localdomain', () => {
        expect(isPrivateOrReservedHost('localhost..')).toBe(true);
        expect(isPrivateOrReservedHost('localhost.localdomain')).toBe(true);
        expect(isPrivateOrReservedHost('localhost.localdomain.')).toBe(true);
        expect(isPrivateOrReservedHost('cdn.platform.example')).toBe(false);
    });

    it('redactUrl скрывает key/session/auth/code/jwt и сохраняет путь SPA-фрагмента', () => {
        const masked = redactUrl(
            'https://api.example.com/cb?api_key=1&session_id=2&auth_code=3&jwt=4&code=5&page=6',
        );
        expect(masked).not.toMatch(/=(?:1|2|3|4|5)(?:&|$)/);
        expect(masked).toContain('page=6');

        const spa = redactUrl('https://example.com/app#/orders?access_token=secret&tab=2');
        expect(spa).toContain('#/orders?access_token=***&tab=2');
        expect(spa).not.toContain('secret');
    });
});

describe('NLU: телефон, дата и время не ловят лишнее', () => {
    it('телефон отклоняет даты и короткие числа, а совпадение обрезает по краям', () => {
        expect(Nlu.getPhone('12-05-2024').status).toBe(false);
        expect(Nlu.getPhone('12 05 2024').status).toBe(false);
        expect(Nlu.getPhone('в 2026 году').status).toBe(false);
        expect(Nlu.getPhone('123456')).toEqual({ status: true, result: ['123456'] });
        expect(Nlu.getPhone('Москва 123456')).toEqual({ status: true, result: ['123456'] });
    });

    it('голый час принимается только у времени/даты, но не после произвольного слова', () => {
        expect(Nlu.getTime('дом 5').status).toBe(false);
        expect(Nlu.getTime('завтра в 9')).toEqual({ status: true, result: '09:00' });
        expect(Nlu.getDateTime('дом 5', '2026-11-17').status).toBe(false);
        expect(Nlu.getDateTime('завтра 9', '2026-11-17')).toEqual({
            status: true,
            result: '2026-11-18T09:00',
        });
    });
});

describe('validators.date: нативная сущность NLU проверяется и в validate', () => {
    const nativeCtx = {
        nlu: {
            getDateTime: (): {
                status: true;
                result: { year: number; month: number; day: number }[];
            } => ({ status: true, result: [{ year: 2027, month: 3, day: 14 }] }),
        },
    } as unknown as BotController;

    it('validate принимает текст с нативной датой и учитывает ограничения', () => {
        expect(
            validators.date({ future: true, today: '2026-11-17' }).validate('мусор', nativeCtx),
        ).toBe(true);
        expect(
            validators.date({ past: true, today: '2026-11-17' }).validate('мусор', nativeCtx),
        ).toBe('Дата должна быть в прошлом');
    });
});

describe('TurnHooks: повторная подписка одного объекта', () => {
    it('отписка одной из двух подписок не удаляет хук', () => {
        const context = new AppContext();
        context.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        const registry = new TurnHooks(context);
        const hook = { beforeTurn: (): void => undefined };

        const off1 = registry.add(hook);
        const off2 = registry.add(hook);
        expect(registry.snapshot().stages.beforeTurn).toBe(1);

        off1();
        expect(registry.snapshot().stages.beforeTurn).toBe(1);

        off2();
        expect(registry.snapshot().stages.beforeTurn).toBe(0);
        expect(registry.size).toBe(0);
    });
});
