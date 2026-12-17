import { lookup } from 'node:dns';
import { ClientRequest, IncomingMessage, type IncomingHttpHeaders } from 'node:http';
import https, { type RequestOptions } from 'node:https';
import { Socket } from 'node:net';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { AppContext } from '../../src';
import { downloadAttachmentFile } from '../../src/plugins';

jest.mock('node:dns', () => ({ lookup: jest.fn() }));

function context(): AppContext {
    const app = new AppContext();
    app.setLogger({ warn: jest.fn(), error: jest.fn(), log: jest.fn() });
    return app;
}

describe('загрузка вложений: встроенный HTTP-транспорт', () => {
    afterEach(() => jest.restoreAllMocks());

    function mockResponse(
        status: number,
        headers: IncomingHttpHeaders,
        data?: Buffer,
    ): {
        get: jest.SpiedFunction<typeof https.get>;
        request: ClientRequest;
        response: IncomingMessage;
    } {
        const response = new IncomingMessage(new Socket());
        response.statusCode = status;
        response.headers = headers;
        if (data) {
            response.push(data);
        }
        response.complete = true;
        response.push(null);
        const request = Object.create(ClientRequest.prototype) as ClientRequest;
        const get = jest.spyOn(https, 'get').mockImplementation((...args: unknown[]) => {
            const callback = args[2] as (message: IncomingMessage) => void;
            queueMicrotask(() => callback(response));
            return request;
        });
        return { get, request, response };
    }

    it('сохраняет имя TLS и выполняет запрос с отдельным соединением и тайм-аутом', async () => {
        const { get } = mockResponse(200, {}, Buffer.from('file'));

        await expect(
            downloadAttachmentFile(context(), 'https://cdn.example/file?sig=example', undefined, {
                headers: { Range: 'bytes=0-3' },
            }),
        ).resolves.toEqual(Buffer.from('file'));

        expect(get).toHaveBeenCalledWith(
            new URL('https://cdn.example/file?sig=example'),
            expect.objectContaining({
                agent: expect.any(https.Agent),
                lookup: expect.any(Function),
                rejectUnauthorized: true,
                signal: expect.any(AbortSignal),
                servername: 'cdn.example',
                headers: { range: 'bytes=0-3', 'accept-encoding': 'identity' },
            }),
            expect.any(Function),
        );
        expect(get.mock.calls[0]?.[1]?.agent).not.toBe(https.globalAgent);
    });

    it.each([
        ['gzip', gzipSync],
        ['deflate', deflateSync],
        ['br', brotliCompressSync],
        ['gzip, br', (data: Buffer): Buffer => brotliCompressSync(gzipSync(data))],
    ])('декодирует Content-Encoding %s', async (encoding, compress) => {
        const data = Buffer.from('file contents');
        mockResponse(200, { 'content-encoding': encoding }, compress(data));

        await expect(
            downloadAttachmentFile(context(), 'https://cdn.example/file'),
        ).resolves.toEqual(data);
    });

    it('отклоняет ответ, превышающий лимит после распаковки', async () => {
        const data = gzipSync(Buffer.alloc(1024, 97));
        mockResponse(200, { 'content-encoding': 'gzip' }, data);

        await expect(
            downloadAttachmentFile(context(), 'https://cdn.example/file', { maxBytes: 40 }),
        ).resolves.toBeNull();
    });

    it('возвращает null при повреждённом сжатом теле', async () => {
        mockResponse(200, { 'content-encoding': 'gzip' }, Buffer.from('invalid'));

        await expect(
            downloadAttachmentFile(context(), 'https://cdn.example/file'),
        ).resolves.toBeNull();
    });

    it('отклоняет ответ со слишком длинной цепочкой распаковки', async () => {
        const { response } = mockResponse(
            200,
            { 'content-encoding': 'gzip, gzip, gzip, gzip, gzip, gzip' },
            Buffer.from('file'),
        );

        await expect(
            downloadAttachmentFile(context(), 'https://cdn.example/file'),
        ).resolves.toBeNull();
        expect(response.destroyed).toBe(true);
    });

    it('закрывает сокет при попытке сменить протокол', async () => {
        const { get, request, response } = mockResponse(101, { upgrade: 'websocket' });
        const socket = new Socket();
        get.mockImplementationOnce(() => {
            queueMicrotask(() => request.emit('upgrade', response, socket, Buffer.alloc(0)));
            return request;
        });

        await expect(
            downloadAttachmentFile(context(), 'https://cdn.example/file'),
        ).resolves.toBeNull();
        expect(socket.destroyed).toBe(true);
    });

    it('не читает тело редиректа в режиме error', async () => {
        const { get, response } = mockResponse(302, { location: '/next' }, Buffer.from('redirect'));

        await expect(
            downloadAttachmentFile(context(), 'https://cdn.example/file', undefined, {
                redirect: 'error',
            }),
        ).resolves.toBeNull();
        expect(get).toHaveBeenCalledTimes(1);
        expect(response.destroyed).toBe(true);
    });

    it('закрывает ответ без содержимого', async () => {
        const { response } = mockResponse(204, {});

        await expect(
            downloadAttachmentFile(context(), 'https://cdn.example/file'),
        ).resolves.toBeNull();
        expect(response.destroyed).toBe(true);
    });

    it('Content-Encoding identity не требует декодера', async () => {
        mockResponse(200, { 'content-encoding': 'identity' }, Buffer.from('plain'));
        await expect(
            downloadAttachmentFile(context(), 'https://cdn.example/file'),
        ).resolves.toEqual(Buffer.from('plain'));
    });

    it('неподдерживаемая Content-Encoding безопасно отклоняется и не попадает в лог сырой', async () => {
        const app = context();
        const warnLog = jest.fn();
        app.setLogger({ warn: warnLog, error: jest.fn(), log: jest.fn() });
        const { response } = mockResponse(
            200,
            { 'content-encoding': 'x-bad/../\u0000encoding' },
            Buffer.from('file'),
        );
        await expect(downloadAttachmentFile(app, 'https://cdn.example/file')).resolves.toBeNull();
        expect(response.destroyed).toBe(true);
        const logged = JSON.stringify(warnLog.mock.calls);
        expect(logged).toContain('неподдерживаемая кодировка');
        expect(logged).not.toContain('\u0000');
    });
});

describe('загрузка вложений: границы редиректов', () => {
    it('общий тайм-аут прерывает загрузку, пока DNS ещё не ответил', async () => {
        const resolver = jest.mocked(lookup).mockImplementation(() => undefined);
        try {
            await expect(
                downloadAttachmentFile(context(), 'http://cdn.example/file', { timeoutMs: 20 }),
            ).resolves.toBeNull();
            expect(resolver).toHaveBeenCalledTimes(1);
        } finally {
            resolver.mockReset();
        }
    });

    it.each([
        ['::1', true],
        ['2606:4700:4700::1111', false],
    ])('проверяет DNS-ответ с IPv6-адресом %s до передачи сокету', async (address, blocked) => {
        const app = context();
        const client = jest.fn().mockResolvedValue(new Response('file'));
        app.httpClient = client;
        const addresses = [
            { address: '8.8.8.8', family: 4 },
            { address, family: 6 },
        ];
        const resolver = jest.mocked(lookup).mockImplementation((...args: unknown[]) => {
            const callback = args[2] as (error: null, addresses: object[]) => void;
            callback(null, addresses);
        });

        const dnsDecision = jest.fn();
        const request = Object.create(ClientRequest.prototype) as ClientRequest;
        const get = jest.spyOn(https, 'get').mockImplementation((...args: unknown[]) => {
            const options = args[1] as RequestOptions;
            options.lookup?.('cdn.example', { all: true }, (error, address) => {
                dnsDecision(error, address);
                queueMicrotask(() => request.emit('error', error ?? new Error('Сокет замокан.')));
            });
            return request;
        });
        const globalFetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('file'));
        try {
            await expect(
                downloadAttachmentFile(app, 'https://cdn.example/file'),
            ).resolves.toBeNull();
            expect(resolver).toHaveBeenCalledTimes(1);
            expect(resolver).toHaveBeenCalledWith(
                'cdn.example',
                { all: true },
                expect.any(Function),
            );
            expect(dnsDecision).toHaveBeenCalledWith(
                blocked ? expect.any(Error) : null,
                blocked ? '' : addresses,
            );
            expect(client).not.toHaveBeenCalled();
            expect(globalFetch).not.toHaveBeenCalled();
        } finally {
            get.mockRestore();
            globalFetch.mockRestore();
            resolver.mockReset();
        }
    });

    it('не разрешает приватный адрес через список целей редиректа', async () => {
        const app = context();
        const client = jest.fn().mockResolvedValue(
            new Response(null, {
                status: 302,
                headers: { location: 'https://127.0.0.1/file' },
            }),
        );
        app.attachmentHttpClient = client;

        await expect(
            downloadAttachmentFile(app, 'https://cdn.example/file', {
                allowRedirectHosts: ['127.0.0.1'],
            }),
        ).resolves.toBeNull();
        expect(client).toHaveBeenCalledTimes(1);
    });

    it('не отдаёт fetch управление переходом на посторонний хост', async () => {
        const app = context();
        let foreignRequested = false;
        app.attachmentHttpClient = jest.fn(async (_url, init): Promise<Response> => {
            if (init?.redirect === undefined || init.redirect === 'follow') {
                foreignRequested = true;
                return new Response('foreign file');
            }
            return new Response(null, {
                status: 302,
                headers: { location: 'https://foreign.example/file' },
            });
        });
        await expect(downloadAttachmentFile(app, 'https://cdn.example/file')).resolves.toBeNull();
        expect(foreignRequested).toBe(false);
    });

    it('сохраняет легитимный относительный редирект исходного CDN', async () => {
        const app = context();
        const client = jest
            .fn()
            .mockResolvedValueOnce(
                new Response(null, { status: 302, headers: { location: '/image' } }),
            )
            .mockResolvedValueOnce(new Response('file'));
        app.attachmentHttpClient = client;
        await expect(downloadAttachmentFile(app, 'https://cdn.example/start')).resolves.toEqual(
            Buffer.from('file'),
        );
        expect(client.mock.calls[1]?.[0]).toBe('https://cdn.example/image');
        expect(client.mock.calls[0]?.[1].signal).toBe(client.mock.calls[1]?.[1].signal);
    });
    it.each([
        'https://cdn.example:8443/file',
        'http://cdn.example/file',
        'https://user:pass@cdn.example/file',
        'https://cdn.example.evil/file',
        'file:///tmp/file',
    ])('отклоняет небезопасный Location %s до второго запроса', async (location) => {
        const app = context();
        const client = jest
            .fn()
            .mockResolvedValue(new Response(null, { status: 302, headers: { location } }));
        app.attachmentHttpClient = client;
        await expect(downloadAttachmentFile(app, 'https://cdn.example/start')).resolves.toBeNull();
        expect(client).toHaveBeenCalledTimes(1);
    });

    it('allowlist разрешает точный хост и порт, снимая секретные заголовки', async () => {
        const app = context();
        const first = new Response('redirect', {
            status: 302,
            headers: { location: 'https://files.example:8443/file' },
        });
        const cancel = jest.spyOn(first.body!, 'cancel');
        const client = jest
            .fn()
            .mockResolvedValueOnce(first)
            .mockResolvedValueOnce(new Response('file'));
        app.attachmentHttpClient = client;
        await expect(
            downloadAttachmentFile(
                app,
                'https://cdn.example/start',
                { allowRedirectHosts: ['files.example:8443'] },
                {
                    headers: {
                        Authorization: 'Bearer canary',
                        Cookie: 'sid=canary',
                        'Proxy-Authorization': 'canary',
                        Referer: 'https://cdn.example/secret',
                        'X-Request-Id': 'public',
                    },
                },
            ),
        ).resolves.toEqual(Buffer.from('file'));
        const headers = new Headers(client.mock.calls[1]?.[1].headers);
        for (const name of ['authorization', 'cookie', 'proxy-authorization', 'referer']) {
            expect(headers.has(name)).toBe(false);
        }
        expect(headers.get('x-request-id')).toBe('public');
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    it('проверяет каждый переход, а не только первый', async () => {
        const app = context();
        const client = jest
            .fn()
            .mockResolvedValueOnce(
                new Response(null, { status: 302, headers: { location: '/next' } }),
            )
            .mockResolvedValueOnce(
                new Response(null, {
                    status: 307,
                    headers: { location: 'https://foreign.example/file' },
                }),
            );
        app.attachmentHttpClient = client;
        await expect(downloadAttachmentFile(app, 'https://cdn.example/start')).resolves.toBeNull();
        expect(client).toHaveBeenCalledTimes(2);
    });

    it('ограничивает цикл тремя переходами', async () => {
        const app = context();
        const client = jest
            .fn()
            .mockImplementation(
                async (): Promise<Response> =>
                    new Response(null, { status: 302, headers: { location: '/loop' } }),
            );
        app.attachmentHttpClient = client;
        await expect(downloadAttachmentFile(app, 'https://cdn.example/start')).resolves.toBeNull();
        expect(client).toHaveBeenCalledTimes(4);
    });

    it('manual запрещает переход даже при явном allowlist', async () => {
        const app = context();
        const client = jest
            .fn()
            .mockResolvedValue(new Response(null, { status: 302, headers: { location: '/file' } }));
        app.attachmentHttpClient = client;
        await expect(
            downloadAttachmentFile(
                app,
                'https://cdn.example/start',
                { allowRedirectHosts: ['cdn.example'] },
                { redirect: 'manual' },
            ),
        ).resolves.toBeNull();
        expect(client).toHaveBeenCalledTimes(1);
    });
    it.each([
        ['https://cdn.example/start', 'cdn.example:443'],
        ['http://cdn.example/start', 'cdn.example:80'],
    ])('учитывает нормализацию стандартного порта %s', async (url, host) => {
        const app = context();
        const client = jest
            .fn()
            .mockResolvedValueOnce(
                new Response(null, { status: 302, headers: { location: '/file' } }),
            )
            .mockResolvedValueOnce(new Response('file'));
        app.attachmentHttpClient = client;
        await expect(
            downloadAttachmentFile(app, url, { allowRedirectHosts: [host] }),
        ).resolves.toEqual(Buffer.from('file'));
        expect(client).toHaveBeenCalledTimes(2);
    });
});
