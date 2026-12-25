/**
 * ingress-хук адаптера — нестандартные форматы входа до разбора JSON:
 * GET-challenge, form-urlencoded, подпись по сырым байтам. Контракт `null`
 * (строго «другой протокол» → fallthrough), отказ по подписи без fallthrough,
 * 413/400-проверки ядра до передачи адаптеру, отказ внешних операций при close().
 */
import { Bot } from '../../src';
import type { IPlatformAdapter } from '../../src';
import {
    createMockReq,
    createMockRes,
    createTransportBot,
    IngressTestAdapter,
    TraceController,
    resetTrace,
    trace,
} from '../helpers/transportAdapters';

describe('ingress-хук адаптера', () => {
    beforeEach(() => {
        resetTrace();
    });

    afterEach(async () => {
        jest.restoreAllMocks();
    });

    function createBot(adapter: IngressTestAdapter, options?: Record<string, unknown>): Bot {
        return createTransportBot(adapter, TraceController, options);
    }

    it('GET-challenge отвечается эхом без запуска логики', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq('', {
                method: 'GET',
                url: '/webhook?hub.mode=subscribe&hub.challenge=CHALLENGE_123',
                headers: { 'x-test-ingress': '1' },
            }),
            res,
        );
        expect(res.statusCode).toBe(200);
        expect(res.ends).toEqual(['CHALLENGE_123']);
        expect(trace).toEqual([]);
    });

    it('form-urlencoded с вложенным payload проходит pipeline адаптера', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        const body =
            'payload=' +
            encodeURIComponent(
                JSON.stringify({
                    message: { text: 'привет из формы', chat: { id: 42 } },
                }),
            );
        await bot.webhookHandle(
            createMockReq(body, {
                headers: {
                    'x-test-ingress': '1',
                    'content-type': 'application/x-www-form-urlencoded',
                },
            }),
            res,
        );
        expect(trace).toEqual(['start:привет из формы', 'end:привет из формы']);
        expect(res.statusCode).toBe(200);
    });

    it('подпись по сырым байтам: rawBodyBuffer совпадает с телом запроса', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        const body = '{"legacy":true,"message":{"text":"байты","chat":{"id":1}}}';
        await bot.webhookHandle(createMockReq(body, { headers: { 'x-test-ingress': '1' } }), res);
        expect(adapter.ingressCalls).toHaveLength(1);
        const request = adapter.ingressCalls[0] as {
            rawBodyBuffer: Buffer;
            rawBody: string;
            method: string;
        };
        expect(request.rawBodyBuffer.toString('utf8')).toBe(body);
        expect(request.rawBody).toBe(body);
        expect(request.method).toBe('POST');
    });

    it('handleIngress вернул null → обычный JSON-путь работает без изменений', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq(
                JSON.stringify({ legacy: true, message: { text: 'legacy-путь', chat: { id: 7 } } }),
            ),
            res,
        );
        expect(adapter.ingressCalls).toHaveLength(1);
        expect(trace).toEqual(['start:legacy-путь', 'end:legacy-путь']);
        expect(res.statusCode).toBe(200);
    });

    it('распознанный запрос с неверной подписью → 401, без fallthrough к legacy-пути', async () => {
        const adapter = new IngressTestAdapter();
        adapter.badSignature = true;
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq(
                JSON.stringify({
                    legacy: true,
                    message: { text: 'не должен выполниться', chat: { id: 1 } },
                }),
                {
                    headers: { 'x-test-ingress': '1' },
                },
            ),
            res,
        );
        expect(res.statusCode).toBe(401);
        expect(res.ends).toEqual(['bad signature']);
        expect(trace).toEqual([]);
    });

    it('прочие HTTP-методы отклоняются 404 даже при наличии ingress-адаптера', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq('{}', { method: 'PUT', headers: { 'x-test-ingress': '1' } }),
            res,
        );
        // У не-POST запроса payload нет по определению: 404 вместо «плохого тела».
        expect(res.statusCode).toBe(404);
        expect(adapter.ingressCalls).toHaveLength(0);
    });

    it('GET при ingress-адаптере, вернувшем null: не-POST на JSON-пути даёт 404', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(createMockReq('', { method: 'GET' }), res);
        // null — строго «другой протокол», но GET не несёт payload: 404 до
        // JSON.parse, чтобы пробы мониторинга не получали ошибку разбора тела.
        expect(res.statusCode).toBe(404);
        expect(adapter.ingressCalls).toHaveLength(1);
        await bot.close();
    });

    it('без ingress-адаптеров GET отклоняется 404 (не-POST не несёт payload)', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createBot(adapter);
        // Убираем ingress-хук: остаётся legacy-адаптер без нестандартного входа.
        Object.defineProperty(adapter, 'handleIngress', { value: undefined });
        const res = createMockRes();
        await bot.webhookHandle(createMockReq('', { method: 'GET' }), res);
        expect(res.statusCode).toBe(404);
        expect(adapter.ingressCalls).toHaveLength(0);
    });

    it('async handleIngress вернул payload → pipeline без legacy-пути и без повторной верификации', async () => {
        const adapter = new IngressTestAdapter();
        /** Контракт с конкретным TQuery: хендлер ingress проверяется через интерфейс. */
        const contract = adapter as unknown as IPlatformAdapter;
        contract.handleIngress = jest.fn(async () => ({
            query: { message: { text: 'async-payload', chat: { id: 1 } } },
        }));
        const correct = jest.spyOn(adapter, 'isCorrectQuery');
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq(JSON.stringify({ ignored: true }), {
                headers: { 'x-test-ingress': '1' },
            }),
            res,
        );
        expect(contract.handleIngress).toHaveBeenCalledTimes(1);
        // Верификация выполнена ровно один раз — в handleIngress
        expect(correct).not.toHaveBeenCalled();
        expect(trace).toEqual(['start:async-payload', 'end:async-payload']);
        expect(res.statusCode).toBe(200);
        await bot.close();
    });

    it('асинхронный null передаёт запрос следующему ingress без повторной проверки подписи', async () => {
        const first = new IngressTestAdapter();
        first.platformName = 'first';
        const contract = first as unknown as IPlatformAdapter;
        contract.handleIngress = jest.fn(async () => null);
        const second = new IngressTestAdapter();
        const verification = jest.spyOn(second, 'isCorrectQuery');
        const bot = createBot(first);
        bot.use(second);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq(JSON.stringify({ message: { text: 'routed', chat: { id: 1 } } }), {
                headers: { 'x-test-ingress': '1' },
            }),
            res,
        );
        expect(contract.handleIngress).toHaveBeenCalledTimes(1);
        expect(second.ingressCalls).toHaveLength(1);
        expect(verification).not.toHaveBeenCalled();
        expect(trace).toEqual(['start:routed', 'end:routed']);
        expect(res.statusCode).toBe(200);
        await bot.close();
    });

    it('исключение в handleIngress → 500, ответ отправлен', async () => {
        const adapter = new IngressTestAdapter();
        // Контракт допускает async handleIngress, у заглушки метод синхронный.
        (adapter as unknown as IPlatformAdapter).handleIngress = jest.fn(async () => {
            throw new Error('ingress boom');
        });
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(createMockReq('{}', { headers: { 'x-test-ingress': '1' } }), res);
        expect(res.statusCode).toBe(500);
        expect(res.writableEnded).toBe(true);
    });

    it('лимит размера тела проверяется до передачи адаптеру (413)', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        const huge = 'x'.repeat(2 * 1024 * 1024 + 1);
        await bot.webhookHandle(
            createMockReq(huge, {
                headers: { 'x-test-ingress': '1', 'content-length': String(huge.length) },
            }),
            res,
        );
        expect(res.statusCode).toBe(413);
        expect(adapter.ingressCalls).toHaveLength(0);
    });

    it('chunked-тело сверх лимита (без content-length) отвечает 413', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        const huge = 'x'.repeat(2 * 1024 * 1024 + 1);
        await bot.webhookHandle(createMockReq(huge, { headers: { 'x-test-ingress': '1' } }), res);
        expect(res.statusCode).toBe(413);
        expect(adapter.ingressCalls).toHaveLength(0);
    });
});
