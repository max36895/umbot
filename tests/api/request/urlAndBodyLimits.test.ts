/**
 * Request: сборка URL с готовой query и байтовый предел тела ответа.
 * Оба инварианта публичные: запрос с capability-URL и ответ чужого endpoint.
 */
import { AppContext, Request } from '../../../src';

function makeContext(httpClient: jest.Mock): AppContext {
    const ctx = new AppContext();
    ctx.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
    (ctx as unknown as { httpClient: typeof httpClient }).httpClient = httpClient;
    return ctx;
}

function jsonClient(): jest.Mock {
    return jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
}

describe('Request: URL с параметрами', () => {
    it.each([
        ['https://example.com/api', { y: '2' }, 'https://example.com/api?y=2'],
        ['https://example.com/path?x=1', { y: '2' }, 'https://example.com/path?x=1&y=2'],
        ['https://example.com/path?x=1#frag', { y: '2' }, 'https://example.com/path?x=1&y=2#frag'],
        ['https://example.com/path?', { y: '2' }, 'https://example.com/path?y=2'],
    ])('%s + %j → %s', async (url, get, expected) => {
        const httpClient = jsonClient();
        const req = new Request(makeContext(httpClient));
        req.url = url;
        req.get = get;

        await req.send();

        expect(httpClient.mock.calls[0]?.[0]).toBe(expected);
    });
});

describe('Request: предел тела ответа', () => {
    const encoder = new TextEncoder();

    function responseWithText(
        text: string,
        ok = true,
    ): {
        ok: boolean;
        status: number;
        body: ReadableStream<Uint8Array>;
        json: () => Promise<unknown>;
        text: () => Promise<string>;
    } {
        return {
            ok,
            status: ok ? 200 : 500,
            body: new ReadableStream({
                start(controller): void {
                    controller.enqueue(encoder.encode(text));
                    controller.close();
                },
            }),
            json: async (): Promise<unknown> => JSON.parse(text),
            text: async (): Promise<string> => text,
        };
    }

    it('JSON-ответ в пределах лимита читается из потока', async () => {
        const httpClient = jest.fn().mockResolvedValue(responseWithText('{"result":"ok"}'));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/api';

        await expect(req.send()).resolves.toEqual({ status: true, data: { result: 'ok' } });
    });

    it('раздутый ответ не читается целиком и даёт ошибку запроса', async () => {
        const huge = 'x'.repeat(6 * 1024 * 1024);
        const httpClient = jest.fn().mockResolvedValue(responseWithText(huge));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/api';

        const result = await req.send();
        expect(result.status).toBe(false);
        expect(String(result.err)).toContain('превышает предел');
    });

    it('тело ошибки читается только началом', async () => {
        const huge = 'e'.repeat(64 * 1024);
        const httpClient = jest.fn().mockResolvedValue(responseWithText(huge, false));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/api';

        const result = await req.send();
        expect(result.status).toBe(false);
        expect(String(result.err)).toContain('eeee');
        expect(String(result.err)).not.toContain('e'.repeat(3000));
    });
});
