/**
 * Request.send() при ответе не 2xx отдаёт HTTP-статус и тело ошибки: по ним
 * API-клиенты отличают 429 (повторить позже) от 400 (запрос неверен).
 */
import { AppContext, Request } from '../../../src';

function makeContext(httpClient: jest.Mock): AppContext {
    const ctx = new AppContext();
    ctx.setLogger({ error: jest.fn(), warn: jest.fn() });
    (ctx as unknown as { httpClient: typeof httpClient }).httpClient = httpClient;
    return ctx;
}

describe('Request: статус и тело ответа с ошибкой', () => {
    it('ответ не 2xx — httpStatus и errorBody заполнены', async () => {
        const body = '{"ok":false,"error_code":429,"parameters":{"retry_after":3}}';
        const httpClient = jest.fn().mockResolvedValue(new Response(body, { status: 429 }));
        const req = new Request(makeContext(httpClient));

        const res = await req.send('https://example.com/api');

        expect(res.status).toBe(false);
        expect(res.httpStatus).toBe(429);
        expect(res.errorBody).toBe(body);
    });

    it('неполный Response без headers не теряет статус и тело отказа', async () => {
        const body = '{"ok":false,"parameters":{"retry_after":3}}';
        // Такой объект возвращали кастомные клиенты и моки до перехода на Response.
        const httpClient = jest
            .fn()
            .mockResolvedValue({ ok: false, status: 429, text: async () => body });
        const req = new Request(makeContext(httpClient));

        const res = await req.send('https://example.com/api');

        expect(res.status).toBe(false);
        expect(res.httpStatus).toBe(429);
        expect(res.errorBody).toBe(body);
        expect(res.headers).toBeUndefined();
    });

    it('сетевая ошибка — httpStatus и errorBody отсутствуют', async () => {
        const httpClient = jest.fn().mockRejectedValue(new Error('ECONNRESET'));
        const req = new Request(makeContext(httpClient));

        const res = await req.send('https://example.com/api');

        expect(res.status).toBe(false);
        expect(res).not.toHaveProperty('httpStatus');
        expect(res).not.toHaveProperty('errorBody');
    });

    it('скрывает токен Telegram в тексте ошибки клиента и в теле ответа', async () => {
        const token = 'test-telegram-token';
        const url = `https://api.telegram.org/bot${token}/getMe`;
        const httpClient = jest
            .fn()
            .mockRejectedValueOnce(new Error(`Ошибка запроса ${url}`))
            .mockResolvedValueOnce(new Response(`Токен ${token} отклонён`, { status: 401 }));
        const request = new Request(makeContext(httpClient));

        const networkError = await request.send(url);
        expect(networkError.err).toBeInstanceOf(Error);
        expect(String(networkError.err)).toContain('/bot***/getMe');
        expect(String(networkError.err)).not.toContain(token);

        const httpError = await request.send(url);
        expect(httpError.errorBody).toBe('Токен *** отклонён');
        expect(String(httpError.err)).toContain('/bot***/getMe');
        expect(String(httpError.err)).not.toContain(token);
    });

    it('статус предыдущего вызова не протекает в следующий', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(new Response('fail', { status: 500 }))
            .mockRejectedValueOnce(new Error('timeout'));
        const req = new Request(makeContext(httpClient));

        await req.send('https://example.com/api');
        const second = await req.send('https://example.com/api');

        expect(second).not.toHaveProperty('httpStatus');
    });
});
