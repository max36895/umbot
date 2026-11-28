import { AppContext } from '../../src';
import { downloadAttachmentFile } from '../../src/plugins';

function context(): AppContext {
    const app = new AppContext();
    app.setLogger({ warn: jest.fn(), error: jest.fn(), log: jest.fn() });
    return app;
}

describe('загрузка вложений: границы редиректов', () => {
    it('не отдаёт fetch управление переходом на посторонний хост', async () => {
        const app = context();
        let foreignRequested = false;
        app.httpClient = jest.fn(async (_url, init): Promise<Response> => {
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
        app.httpClient = client;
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
        app.httpClient = client;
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
        app.httpClient = client;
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
        app.httpClient = client;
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
        app.httpClient = client;
        await expect(downloadAttachmentFile(app, 'https://cdn.example/start')).resolves.toBeNull();
        expect(client).toHaveBeenCalledTimes(4);
    });

    it('manual запрещает переход даже при явном allowlist', async () => {
        const app = context();
        const client = jest
            .fn()
            .mockResolvedValue(new Response(null, { status: 302, headers: { location: '/file' } }));
        app.httpClient = client;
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
        app.httpClient = client;
        await expect(
            downloadAttachmentFile(app, url, { allowRedirectHosts: [host] }),
        ).resolves.toEqual(Buffer.from('file'));
        expect(client).toHaveBeenCalledTimes(2);
    });
});
