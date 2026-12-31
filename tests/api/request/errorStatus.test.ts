/**
 * Request.send() при ответе не 2xx отдаёт HTTP-статус и тело ошибки: по ним
 * API-клиенты отличают 429 (повторить позже) от 400 (запрос неверен).
 */
import { AppContext, Request } from '../../../src';
import { TelegramRequest } from '../../../src/plugins';
import { getApiErrorLogMeta, getErrorMsg } from '../../../src/plugins/platforms/API/constants';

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

    it('скрывает userinfo, секретный путь и query из текста ошибки', async () => {
        const url = 'https://user:SUPERSECRET@api.example.com/v1/KEY123/run?token=QUERYSECRET';
        const httpClient = jest.fn().mockResolvedValue(new Response('{}', { status: 500 }));
        const request = new Request(makeContext(httpClient));

        const res = await request.send(url);

        expect(String(res.err)).toContain('https://***:***@api.example.com/v1/***/run?token=***');
        expect(String(res.err)).not.toContain('SUPERSECRET');
        expect(String(res.err)).not.toContain('KEY123');
        expect(String(res.err)).not.toContain('QUERYSECRET');
    });

    it('не отдаёт set-cookie и прочие чувствительные заголовки ответа', async () => {
        const httpClient = jest.fn().mockResolvedValue(
            new Response('fail', {
                status: 500,
                headers: {
                    'content-type': 'application/json',
                    'retry-after': '3',
                    'set-cookie': 'session=SECRETSID',
                },
            }),
        );
        const request = new Request(makeContext(httpClient));

        const res = await request.send('https://example.com/api');

        expect(res.headers).toEqual({
            'content-type': 'application/json',
            'retry-after': '3',
        });
        expect(res.headers).not.toHaveProperty('set-cookie');
    });

    it('метрика запроса не содержит учётных данных URL', async () => {
        const metric = jest.fn();
        const ctx = new AppContext();
        ctx.setLogger({ error: jest.fn(), warn: jest.fn(), metric });
        const httpClient = jest.fn().mockResolvedValue(new Response('fail', { status: 500 }));
        (ctx as unknown as { httpClient: typeof httpClient }).httpClient = httpClient;
        const request = new Request(ctx);

        await request.send('https://user:SUPERSECRET@api.example.com/v1/KEY123/run?token=Q');

        const labels = metric.mock.calls[0]?.[2] as { url?: string } | undefined;
        expect(labels?.url).toBe('https://***:***@api.example.com/v1/***/run?token=***');
    });

    it.each(['bot', 'file/bot'])('маскирует короткий Telegram-токен в пути %s', (prefix) => {
        const token = '111111:OFFLINE_FIXTURE';
        const url = `https://api.telegram.org/${prefix}${token}/method`;
        const message = getErrorMsg('mock failure', 'TelegramRequest', url);
        expect(message).toContain(`https://api.telegram.org/${prefix}***/method`);
        expect(message).not.toContain(token);
        // Обычный хост не должен терять ресурс с именем bot.
        expect(
            getErrorMsg('mock failure', 'OtherRequest', 'https://example.com/bot-demo/status'),
        ).toContain('https://example.com/bot-demo/status');
    });

    it('не передаёт нестандартный токен TelegramRequest в пользовательский логгер', async () => {
        const configToken = '111111:OFFLINE_FIXTURE';
        const overrideToken = '222222:OVERRIDE_FIXTURE';
        const log = jest.fn();
        const http = jest.fn(
            async (_url: URL | RequestInfo) => new Response('mock failure', { status: 401 }),
        );
        const ctx = makeContext(http);
        ctx.setLogger({ error: log, warn: log, log, maskSecrets: false });
        ctx.appConfig.tokens.telegram = { token: configToken };
        const telegram = new TelegramRequest(ctx);
        telegram.initToken(overrideToken);
        await expect(telegram.call('sendMessage', 42, { text: 'тест' })).resolves.toBeNull();
        expect(String(http.mock.calls[0]?.[0])).toContain(overrideToken);
        const logged = JSON.stringify(log.mock.calls);
        expect(logged).toContain('bot***');
        expect(logged).not.toContain(configToken);
        expect(logged).not.toContain(overrideToken);
    });

    it('getErrorMsg и getApiErrorLogMeta не раскрывают URL и целый объект ответа', () => {
        const message = getErrorMsg(
            'fail',
            'VkRequest',
            'https://user:secret@example.com/v1/KEY123?token=abc',
        );
        expect(message).toContain('https://***:***@example.com/v1/***?token=***');
        expect(message).not.toContain('secret');
        expect(message).not.toContain('KEY123');

        expect(getApiErrorLogMeta({ httpStatus: 500, errorBody: '{"ok":false}' })).toEqual({
            httpStatus: 500,
            errorBody: '{"ok":false}',
        });
        expect(getApiErrorLogMeta(new Error('network'))).toEqual({});

        const longBody = getApiErrorLogMeta({ errorBody: 'x'.repeat(1200) }).errorBody;
        expect(typeof longBody).toBe('string');
        expect((longBody as string).length).toBe(1001);
        expect((longBody as string).endsWith('…')).toBe(true);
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
