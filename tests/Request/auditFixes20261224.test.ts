/**
 * Регрессии аудита 24.12.2026: Request (multipart, UTF-8, redirects),
 * http-хелперы и уведомления очереди без идентификаторов в логах.
 */
import { AppContext, Request } from '../../src';
import { getBearerToken, normalizeWebhookHeaders } from '../../src/core/utils/http';
import { TurnQueueContext } from '../../src/core/utils/TurnQueueContext';
import { UserQueues } from '../../src/core/utils/UserQueues';
import { AlisaAdapter } from '../../src/plugins';

function makeContext(httpClient: jest.Mock): AppContext {
    const ctx = new AppContext();
    ctx.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    (ctx as unknown as { httpClient: typeof httpClient }).httpClient = httpClient;
    return ctx;
}

function okJson(): Response {
    return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });
}

describe('Request: redirects с X-Viber-Auth-Token', () => {
    it('снимает x-viber-auth-token при смене origin', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(
                new Response(null, {
                    status: 302,
                    headers: { location: 'https://files.example.com/file' },
                }),
            )
            .mockResolvedValueOnce(okJson());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.header = { 'X-Viber-Auth-Token': 'secret' };
        req.redirect = 'follow';
        req.allowRedirectHosts = ['files.example.com'];

        await req.send();

        const [, options] = httpClient.mock.calls[1] as [string, RequestInit];
        expect(new Headers(options.headers).get('x-viber-auth-token')).toBeNull();
    });
});

describe('Request: multipart и UTF-8', () => {
    it('переносит поля FormData и пропускает null/undefined в attach-теле', async () => {
        const httpClient = jest.fn().mockResolvedValue(okJson());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/upload';
        req.attachName = 'file';
        req.isAttachContent = true;
        req.attach = 'content';
        req.post = { a: null, b: undefined, c: 1, nested: { x: 2 } };

        await req.send();

        const body = (httpClient.mock.calls[0] as [string, RequestInit])[1].body as FormData;
        expect(body.has('file')).toBe(true);
        expect(body.has('a')).toBe(false);
        expect(body.has('b')).toBe(false);
        expect(body.get('c')).toBe('1');
        expect(body.get('nested')).toBe('{"x":2}');
    });

    it('при post: FormData сохраняет его поля вместе с вложением', async () => {
        const httpClient = jest.fn().mockResolvedValue(okJson());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/upload';
        req.attachName = 'file';
        req.isAttachContent = true;
        req.attach = 'content';
        const fields = new FormData();
        fields.append('field', 'value');
        req.post = fields;

        await req.send();

        const body = (httpClient.mock.calls[0] as [string, RequestInit])[1].body as FormData;
        expect(body.get('field')).toBe('value');
    });

    it('обрезка тела ошибки не разрезает UTF-8-символ', async () => {
        const bytes = new Uint8Array(4095 + 2 + 10).fill(0x61);
        bytes[4095] = 0xc3;
        bytes[4096] = 0xa9;
        const httpClient = jest.fn().mockResolvedValue(new Response(bytes, { status: 500 }));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/fail';

        const result = await req.send();

        expect(result.status).toBe(false);
        expect(result.err).not.toContain('\uFFFD');
    });

    it('обрезка до 1000 символов не разрывает эмодзи', async () => {
        const text = `${'a'.repeat(999)}😀tail`;
        const httpClient = jest.fn().mockResolvedValue(new Response(text, { status: 500 }));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/fail';

        const result = await req.send();

        expect(result.err).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
        expect(result.err).toContain('😀');
    });
});

describe('http: getBearerToken и normalizeWebhookHeaders', () => {
    it.each([
        ['Bearer abc', 'abc'],
        ['bearer abc', 'abc'],
        ['  Bearer   abc  ', 'abc'],
        [['Bearer abc'], 'abc'],
        [['a', 'b'], null],
        [null, null],
        ['', null],
        ['NotBearer x', 'NotBearer x'],
    ])('%p → %p', (header, expected) => {
        expect(getBearerToken(header)).toBe(expected);
    });

    it('не копирует унаследованные заголовки', () => {
        const proto = { inherited: 'leak' };
        const headers = Object.create(proto) as Record<string, unknown>;
        headers['X-Test'] = 'ok';
        const normalized = normalizeWebhookHeaders(headers);
        expect(normalized).toEqual({ 'x-test': 'ok' });
        expect(normalized).not.toHaveProperty('inherited');
    });
});

describe('UserQueues: отказ не пишет sessionKey в лог', () => {
    it('warn содержит платформу и причину, но не идентификатор разговора', async () => {
        const warn = jest.fn();
        const ctx = new AppContext();
        ctx.setLogger({ log: () => {}, error: () => {}, warn });
        const adapter = new AlisaAdapter();
        adapter.init(ctx);
        const queues = new UserQueues();
        const context = new TurnQueueContext(
            'alisa',
            'user-secret-id',
            'drop',
            1000,
            10,
            ctx,
            adapter as never,
        );
        const task = async (): Promise<string> => 'ok';
        let release!: () => void;
        const gate = new Promise<unknown>((resolve): void => {
            release = (): void => resolve('first');
        });
        const first = queues.run(context, () => gate as Promise<never>);
        await queues.run(context, task);
        release();
        await first;

        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).not.toContain('user-secret-id');
        expect(logged).toContain('alisa');
    });
});
