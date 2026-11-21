import { createHmac } from 'node:crypto';
import { AppContext } from '../../../src';
import { T_MARUSIA, MarusiaAdapter } from '../../../src/plugins';

/**
 * Тесты проверки подлинности вебхука Маруси.
 *
 * Проверка opt-in: опция `marusia_verify_signature` включает сверку заголовка
 * `x-marusia-signature` (HMAC-SHA256 от сырого тела, ключ — tokens.marusia.webhookSecret).
 * Без опции запросы принимаются без проверки — задокументированное legacy-поведение
 * (см. webhookSignature.test.ts). Медиа-токен `tokens.marusia.token` секретом вебхука
 * не заменяет.
 */
function makeAdapterContext(tokens?: { token?: string; webhookSecret?: string }): AppContext {
    const appContext = new AppContext();
    appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    if (tokens) {
        appContext.appConfig.tokens[T_MARUSIA] = { ...tokens };
    }
    return appContext;
}

describe('MarusiaAdapter: проверка подписи вебхука', () => {
    it('isSignatureSupported всегда true: у протокола Маруси механизм подписи есть', () => {
        const adapter = new MarusiaAdapter();
        adapter.init(makeAdapterContext({ webhookSecret: 'skill-secret' }));
        expect(adapter.isSignatureSupported()).toBe(true);
    });

    it('без опции signatureName не задан и isCorrectQuery пропускает любой запрос', () => {
        const adapter = new MarusiaAdapter();
        adapter.init(makeAdapterContext({ webhookSecret: 'skill-secret' }));
        expect(adapter.signatureName).toBeUndefined();
        expect(adapter.isCorrectQuery('{"any":"body"}', {})).toBe(true);
    });

    it('опция включена: signatureName задан, валидная HMAC-подпись проходит', () => {
        const adapter = new MarusiaAdapter(undefined, { marusia_verify_signature: true });
        adapter.init(makeAdapterContext({ webhookSecret: 'skill-secret' }));

        expect(adapter.signatureName).toBe('x-marusia-signature');
        // Сырое тело строкой — ядро передаёт в isCorrectQuery именно его
        const rawBody = '{"version":"1.0","request":{"command":"привет"}}';
        const signature = createHmac('sha256', 'skill-secret').update(rawBody).digest('hex');
        expect(adapter.isCorrectQuery(rawBody, { 'x-marusia-signature': signature })).toBe(true);
        expect(adapter.isSignatureCheckEnabled()).toBe(true);
    });

    it('опция включена: отсутствующий или неверный заголовок отклоняется', () => {
        const adapter = new MarusiaAdapter(undefined, { marusia_verify_signature: true });
        adapter.init(makeAdapterContext({ webhookSecret: 'skill-secret' }));

        const rawBody = '{"version":"1.0"}';
        expect(adapter.isCorrectQuery(rawBody, {})).toBe(false);
        expect(adapter.isCorrectQuery(rawBody, { 'x-marusia-signature': 'deadbeef' })).toBe(false);
    });

    it('медиа-токен не заменяет секрет вебхука при обязательной проверке', () => {
        const adapter = new MarusiaAdapter(undefined, { marusia_verify_signature: true });
        adapter.init(makeAdapterContext({ token: 'media-upload-token' }));

        expect(adapter.isSignatureCheckEnabled()).toBe(true);
        expect(adapter.isCorrectQuery('{"version":"1.0"}', {})).toBe(false);
    });

    it('опция включена без webhookSecret: предупреждает и отклоняет запрос до настройки ключа', () => {
        const warnings: string[] = [];
        const appContext = makeAdapterContext(undefined);
        appContext.setLogger({ log: () => {}, error: () => {}, warn: (m) => warnings.push(m) });

        const adapter = new MarusiaAdapter(undefined, { marusia_verify_signature: true });
        adapter.init(appContext);

        expect(adapter.signatureName).toBe('x-marusia-signature');
        expect(warnings.some((w) => w.includes('marusia_verify_signature'))).toBe(true);
        const body = '{"version":"1.0"}';
        const signature = createHmac('sha256', 'skill-secret').update(body).digest('hex');
        const headers = { 'x-marusia-signature': signature };
        expect(adapter.isCorrectQuery(body, headers)).toBe(false);
        appContext.setAppConfig({ tokens: { marusia: { webhookSecret: 'skill-secret' } } });
        expect(adapter.isCorrectQuery(body, headers)).toBe(true);
    });

    it('неизвестная опция по-прежнему даёт предупреждение BasePlatform', () => {
        const warnings: string[] = [];
        const appContext = makeAdapterContext({ webhookSecret: 'skill-secret' });
        appContext.setLogger({ log: () => {}, error: () => {}, warn: (m) => warnings.push(m) });

        const adapter = new MarusiaAdapter(undefined, { marusia_verify_signaturee: true });
        adapter.init(appContext);

        expect(
            warnings.some(
                (w) => w.includes('marusia_verify_signaturee') && w.includes('неизвестная'),
            ),
        ).toBe(true);
    });
});
