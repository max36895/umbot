/**
 * Хелперы для авторов адаптеров (pUtils): универсальный HMAC-SHA256
 * (hex/base64, префикс), timing-safe сравнение секретов, безопасный разбор
 * form-urlencoded и кодирование сегмента URL-пути.
 */
import { createHmac } from 'crypto';
import { pUtils } from '../../src/plugins';

describe('pUtils: хелперы верификации вебхуков', () => {
    describe('verifyHmacSha256', () => {
        const secret = 'test-secret';
        const body = Buffer.from('{"hello":"мир"}');

        function sign(value: Buffer | string, encoding: 'hex' | 'base64' = 'hex'): string {
            return createHmac('sha256', secret).update(value).digest(encoding);
        }

        it('верная hex-подпись по байтам тела', () => {
            expect(pUtils.verifyHmacSha256(secret, body, sign(body))).toBe(true);
        });

        it('верная base64-подпись', () => {
            expect(
                pUtils.verifyHmacSha256(secret, body, sign(body, 'base64'), { encoding: 'base64' }),
            ).toBe(true);
        });

        it('подпись с версионным префиксом сверяется после отбрасывания префикса', () => {
            expect(
                pUtils.verifyHmacSha256(secret, body, `v0=${sign(body)}`, { prefix: 'v0=' }),
            ).toBe(true);
            expect(
                pUtils.verifyHmacSha256(secret, body, `sha256=${sign(body)}`, {
                    prefix: 'sha256=',
                }),
            ).toBe(true);
        });

        it('неверная подпись, секрет или тело отклоняются', () => {
            expect(pUtils.verifyHmacSha256(secret, body, sign(Buffer.from('другое тело')))).toBe(
                false,
            );
            expect(pUtils.verifyHmacSha256('другой секрет', body, sign(body))).toBe(false);
            expect(pUtils.verifyHmacSha256(secret, Buffer.from('x'), sign(body))).toBe(false);
        });

        it('отсутствующая или нестроковая подпись отклоняется без исключения', () => {
            expect(pUtils.verifyHmacSha256(secret, body, undefined)).toBe(false);
            expect(pUtils.verifyHmacSha256(secret, body, null)).toBe(false);
            expect(pUtils.verifyHmacSha256(secret, body, 42)).toBe(false);
            expect(pUtils.verifyHmacSha256(secret, body, '')).toBe(false);
        });

        it('префикс не совпал — подпись отклонена (без исключения)', () => {
            expect(pUtils.verifyHmacSha256(secret, body, sign(body), { prefix: 'v0=' })).toBe(
                false,
            );
        });
    });

    describe('verifyPlainSecret', () => {
        it('совпадающие секреты сверяются, различающиеся — нет', () => {
            expect(pUtils.verifyPlainSecret('webhook-secret', 'webhook-secret')).toBe(true);
            expect(pUtils.verifyPlainSecret('webhook-secret', 'other-secret')).toBe(false);
        });

        it('разная длина секрета отклоняется (timingSafeEqual требует равные длины)', () => {
            expect(pUtils.verifyPlainSecret('short', 'a-much-longer-secret')).toBe(false);
        });

        it('нестроковое значение отклоняется без исключения', () => {
            expect(pUtils.verifyPlainSecret('secret', undefined)).toBe(false);
            expect(pUtils.verifyPlainSecret('secret', null)).toBe(false);
            expect(pUtils.verifyPlainSecret('secret', 123)).toBe(false);
        });
    });

    describe('parseFormBody', () => {
        it('разбирает пары ключ=значение, включая отсутствие значения', () => {
            expect(pUtils.parseFormBody('a=1&b=2&flag&empty=')).toEqual({
                a: '1',
                b: '2',
                flag: '',
                empty: '',
            });
        });

        it('раскодирует percent-кодирование и плюс как пробел', () => {
            expect(pUtils.parseFormBody('text=%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82&x=a+b')).toEqual(
                {
                    text: 'привет',
                    x: 'a b',
                },
            );
        });

        it('вложенный JSON payload остаётся строкой — раскодирует адаптер через JSON.parse', () => {
            const payload = JSON.stringify({ type: 'block_actions', actions: [] });
            const form = pUtils.parseFormBody(`payload=${encodeURIComponent(payload)}`);
            expect(JSON.parse(form.payload!)).toEqual({ type: 'block_actions', actions: [] });
        });

        it('прототипно-опасные ключи пропускаются — подмена прототипа исключена', () => {
            const form = pUtils.parseFormBody(
                '__proto__=evil&constructor=evil&prototype=evil&safe=1',
            );
            expect(Object.keys(form)).toEqual(['safe']);
            // Собственного ключа __proto__ нет, глобальный прототип не тронут.
            expect(Object.prototype.hasOwnProperty.call(form, '__proto__')).toBe(false);
            expect(({} as { evil?: string }).evil).toBeUndefined();
        });

        it('некорректная percent-последовательность не роняет разбор: ключ с битым значением остаётся сырым', () => {
            const form = pUtils.parseFormBody('bad=%zz&good=1');
            expect(form).toEqual({ bad: '%zz', good: '1' });
        });

        it('битая percent-последовательность в ключе: пара пропускается целиком', () => {
            // Ключ с невалидным %-кодированием не может стать свойством объекта
            const form = pUtils.parseFormBody('%zz=1&good=2');
            expect(form).toEqual({ good: '2' });
            expect(Object.keys(form)).toEqual(['good']);
        });

        it('пустое тело даёт пустой объект', () => {
            expect(pUtils.parseFormBody('')).toEqual({});
        });
    });
});

describe('pUtils: сегмент URL-пути', () => {
    it('кодирует строковый и числовой идентификатор', () => {
        expect(pUtils.encodePathSegment('42')).toBe('42');
        expect(pUtils.encodePathSegment(42)).toBe('42');
        expect(pUtils.encodePathSegment('ann_100')).toBe('ann_100');
        expect(pUtils.encodePathSegment('a b')).toBe('a%20b');
    });

    it.each([
        ['пустая строка', ''],
        ['null', null],
        ['undefined', undefined],
        ['точка', '.'],
        ['две точки', '..'],
        ['слеш', 'a/b'],
        ['обратный слеш', 'a\\b'],
        ['query', 'a?b'],
        ['fragment', 'a#b'],
        ['управляющий символ', 'a\nb'],
        ['объект', {}],
        ['объект без toString', { toString: null }],
        ['boolean', true],
    ])('отклоняет %s', (_label, value) => {
        expect(() => pUtils.encodePathSegment(value)).toThrow('Недопустимый идентификатор');
    });
});
