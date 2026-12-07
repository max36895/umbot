/**
 * webhookEvent: ingress для serverless-событий — form-urlencoded, GET-challenge,
 * подпись по исходным байтам. Без options работает прежний JSON-путь.
 */
import { Bot, type IIngressRequest, type IIngressResult } from '../../src';
import {
    createTransportBot,
    IngressTestAdapter,
    resetTrace,
    trace,
    TraceController,
} from '../helpers/transportAdapters';

describe('webhookEvent: ingress', () => {
    it('использует ingress-адаптер, добавленный после обычного JSON POST', async () => {
        const bot = new Bot().setLogger({ error: jest.fn(), log: jest.fn(), warn: jest.fn() });
        const options = { method: 'POST', url: '/webhook' };
        const adapter = new IngressTestAdapter();
        try {
            await bot.webhookEvent('{}', {}, undefined, options);
            bot.use(adapter);

            const body = Buffer.from('{"legacy":true,"message":{"text":"байты","chat":{"id":42}}}');
            const result = await bot.webhookEvent(
                body,
                { 'x-test-ingress': '1' },
                undefined,
                options,
            );

            expect(result.statusCode).toBe(200);
            expect(adapter.ingressCalls).toHaveLength(1);
            expect(adapter.ingressCalls[0]?.rawBodyBuffer).toBe(body);
        } finally {
            await bot.close();
        }
    });

    it('GET-challenge без тела проходит ingress, пустой JSON POST отклоняется', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createTransportBot(adapter, TraceController);
        try {
            expect(
                await bot.webhookEvent(null, { 'x-test-ingress': '1' }, undefined, {
                    method: 'GET',
                    url: '/webhook?hub.challenge=empty-body',
                }),
            ).toEqual({ statusCode: 200, body: 'empty-body' });
            expect(adapter.ingressCalls[0]?.rawBodyBuffer).toEqual(Buffer.alloc(0));
            expect(await bot.webhookEvent(null)).toEqual({
                statusCode: 400,
                body: 'Empty request',
            });
        } finally {
            await bot.close();
        }
    });

    beforeEach(() => {
        resetTrace();
    });

    it('form-urlencoded с вложенным payload проходит pipeline адаптера', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createTransportBot(adapter, TraceController);
        const body =
            'payload=' +
            encodeURIComponent(
                JSON.stringify({
                    message: { text: 'привет из формы', chat: { id: 42 } },
                }),
            );

        const result = await bot.webhookEvent(
            body,
            {
                'x-test-ingress': '1',
                'content-type': 'application/x-www-form-urlencoded',
            },
            undefined,
            { method: 'POST', url: '/webhook' },
        );

        expect(trace).toEqual(['start:привет из формы', 'end:привет из формы']);
        expect(result.statusCode).toBe(200);
    });

    it('GET-challenge отвечается эхом без запуска логики', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createTransportBot(adapter, TraceController);

        const result = await bot.webhookEvent('', { 'x-test-ingress': '1' }, undefined, {
            method: 'GET',
            url: '/webhook?hub.mode=subscribe&hub.challenge=CH_1',
        });

        expect(result.statusCode).toBe(200);
        expect(result.body).toBe('CH_1');
        expect(trace).toEqual([]);
    });

    it('неверная подпись ingress → 401 без запуска логики', async () => {
        const adapter = new IngressTestAdapter();
        adapter.badSignature = true;
        const bot = createTransportBot(adapter, TraceController);

        const result = await bot.webhookEvent(
            JSON.stringify({ legacy: true, message: { text: 'не должен', chat: { id: 1 } } }),
            { 'x-test-ingress': '1' },
            undefined,
            { method: 'POST', url: '/webhook' },
        );

        expect(result.statusCode).toBe(401);
        expect(result.body).toBe('bad signature');
        expect(trace).toEqual([]);
    });

    it('подпись считается от исходных байтов Buffer', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createTransportBot(adapter, TraceController);
        const body = Buffer.from(
            JSON.stringify({ legacy: true, message: { text: 'байты', chat: { id: 1 } } }),
            'utf8',
        );

        await bot.webhookEvent(body, { 'x-test-ingress': '1' }, undefined, {
            method: 'POST',
            url: '/webhook',
        });

        expect(adapter.ingressCalls).toHaveLength(1);
        const request = adapter.ingressCalls[0] as IIngressRequest;
        expect(request.rawBodyBuffer).toEqual(body);
        expect(request.rawBody).toBe(body.toString('utf8'));
    });

    it('без options ingress не вызывается — прежний JSON-путь', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createTransportBot(adapter, TraceController);
        const body = JSON.stringify({
            legacy: true,
            message: { text: 'legacy-путь', chat: { id: 7 } },
        });

        const result = await bot.webhookEvent(body, { 'x-test-ingress': '1' });

        expect(adapter.ingressCalls).toHaveLength(0);
        expect(trace).toEqual(['start:legacy-путь', 'end:legacy-путь']);
        expect(result.statusCode).toBe(200);
    });

    it('ingress вернул null → JSON-путь продолжает работу', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createTransportBot(adapter, TraceController);
        const body = JSON.stringify({
            legacy: true,
            message: { text: 'fallback', chat: { id: 7 } },
        });

        const result = await bot.webhookEvent(body, {}, undefined, {
            method: 'POST',
            url: '/other',
        });

        expect(adapter.ingressCalls).toHaveLength(1);
        expect(trace).toEqual(['start:fallback', 'end:fallback']);
        expect(result.statusCode).toBe(200);
    });

    it('не-POST без ingress — 404', async () => {
        const adapter = new IngressTestAdapter();
        const bot = createTransportBot(adapter, TraceController);

        const result = await bot.webhookEvent('', {}, undefined, {
            method: 'GET',
            url: '/unknown',
        });

        expect(result.statusCode).toBe(404);
    });

    it('заголовки ingress-ack возвращаются в результате', async () => {
        class HeaderAckAdapter extends IngressTestAdapter {
            public override handleIngress(request: IIngressRequest): IIngressResult | null {
                if (request.method === 'GET') {
                    return {
                        ack: {
                            statusCode: 200,
                            body: 'ok',
                            headers: { 'content-type': 'text/plain' },
                        },
                    };
                }
                return null;
            }
        }

        const bot = createTransportBot(new HeaderAckAdapter(), TraceController);
        const result = await bot.webhookEvent('', {}, undefined, {
            method: 'GET',
            url: '/challenge',
        });

        expect(result.headers).toEqual({ 'content-type': 'text/plain' });
    });

    it('исключение handleIngress → 500, а не отклонённый промис', async () => {
        class ThrowingIngressAdapter extends IngressTestAdapter {
            public override handleIngress(): IIngressResult | null {
                throw new Error('ingress boom');
            }
        }

        const bot = createTransportBot(new ThrowingIngressAdapter(), TraceController);
        const result = await bot.webhookEvent('', {}, undefined, {
            method: 'POST',
            url: '/webhook',
        });

        expect(result).toEqual({ statusCode: 500, body: 'Internal Server Error' });
    });

    it('несериализуемое тело не роняет webhookEvent', async () => {
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        const bot = createTransportBot(new IngressTestAdapter(), TraceController);

        const result = await bot.webhookEvent(circular, {});

        expect(result).toEqual({ statusCode: 500, body: 'Internal Server Error' });
    });
});
