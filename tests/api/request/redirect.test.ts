/**
 * Opt-in редиректы `Request`: по умолчанию поведение прежнее (`redirect: 'manual'`),
 * переход выполняется только на хост из явного allowlist и без понижения протокола.
 */
import { AppContext, Request } from '../../../src';

function makeContext(httpClient: jest.Mock): AppContext {
    const ctx = new AppContext();
    ctx.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
    (ctx as unknown as { httpClient: typeof httpClient }).httpClient = httpClient;
    return ctx;
}

function redirect(location: string, status = 302): Response {
    return new Response(null, { status, headers: { location } });
}

function success(): Response {
    return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });
}

function headerValue(options: RequestInit, name: string): string | null {
    return new Headers(options.headers).get(name);
}

describe('Request: редиректы', () => {
    it('по умолчанию не следует редиректу и сохраняет статус/заголовки ответа', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValue(redirect('https://files.example.com/file', 302));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';

        const result = await req.send();

        expect(httpClient).toHaveBeenCalledTimes(1);
        expect(result.status).toBe(false);
        expect(result.httpStatus).toBe(302);
        expect(result.headers?.['location']).toBe('https://files.example.com/file');
        expect(req.redirect).toBe('manual');
        expect(req.allowRedirectHosts).toBeNull();
    });

    it('follow переходит на разрешённый хост', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('https://files.example.com/file'))
            .mockResolvedValueOnce(success());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.redirect = 'follow';
        // Пробелы вокруг hostname не мешают: запись нормализуется.
        req.allowRedirectHosts = ['  files.example.com  '];

        const result = await req.send();

        expect(result.status).toBe(true);
        expect(httpClient).toHaveBeenCalledTimes(2);
        expect(httpClient.mock.calls[0][0]).toBe('https://api.example.com/start');
        expect(httpClient.mock.calls[1][0]).toBe('https://files.example.com/file');
        // Настройки одного вызова не протекают в следующий.
        expect(req.redirect).toBe('manual');
        expect(req.allowRedirectHosts).toBeNull();
    });

    it('при смене origin снимает Authorization, Cookie и Proxy-Authorization', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('https://files.example.com/file'))
            .mockResolvedValueOnce(success());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.header = {
            Authorization: 'Bearer SECRET',
            Cookie: 'sid=1',
            'Proxy-Authorization': 'Basic c2VjcmV0',
            'X-Request-Id': 'keep-me',
        };
        req.redirect = 'follow';
        req.allowRedirectHosts = ['files.example.com'];

        await req.send();

        const [, secondOptions] = httpClient.mock.calls[1] as [string, RequestInit];
        expect(headerValue(secondOptions, 'authorization')).toBeNull();
        expect(headerValue(secondOptions, 'cookie')).toBeNull();
        expect(headerValue(secondOptions, 'proxy-authorization')).toBeNull();
        // Остальные заголовки не теряются: они не привязаны к origin.
        expect(headerValue(secondOptions, 'x-request-id')).toBe('keep-me');
    });

    it('на том же origin сохраняет Authorization', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('/next'))
            .mockResolvedValueOnce(success());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.header = { Authorization: 'Bearer SECRET' };
        req.redirect = 'follow';
        req.allowRedirectHosts = ['api.example.com'];

        await req.send();

        const [, secondOptions] = httpClient.mock.calls[1] as [string, RequestInit];
        expect(headerValue(secondOptions, 'authorization')).toBe('Bearer SECRET');
    });

    it('относительный Location резолвится от текущего URL', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('/next?x=1'))
            .mockResolvedValueOnce(success());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.redirect = 'follow';
        req.allowRedirectHosts = ['api.example.com'];

        const result = await req.send();

        expect(result.status).toBe(true);
        expect(httpClient.mock.calls[1][0]).toBe('https://api.example.com/next?x=1');
    });

    it('запрещает хост не из allowlist и не делает второй запрос', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('https://evil.example.com/file'));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.redirect = 'follow';
        req.allowRedirectHosts = ['files.example.com'];

        const result = await req.send();

        expect(httpClient).toHaveBeenCalledTimes(1);
        expect(result.status).toBe(false);
        expect(String(result.err)).toContain('не разрешён');
        expect(result.httpStatus).toBe(302);
    });

    it('allowlist с портом разрешает ровно этот порт', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('https://files.example.com:8443/file'))
            .mockResolvedValueOnce(success());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.redirect = 'follow';
        req.allowRedirectHosts = ['files.example.com:8443'];

        const result = await req.send();

        expect(result.status).toBe(true);
        expect(httpClient).toHaveBeenCalledTimes(2);
        expect(httpClient.mock.calls[1][0]).toBe('https://files.example.com:8443/file');
    });

    it('allowlist с портом запрещает другой порт того же хоста', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('https://files.example.com:9443/file'));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.redirect = 'follow';
        req.allowRedirectHosts = ['files.example.com:8443'];

        const result = await req.send();

        expect(httpClient).toHaveBeenCalledTimes(1);
        expect(result.status).toBe(false);
        expect(String(result.err)).toContain('files.example.com:9443');
    });

    it('запись без порта не разрешает смену порта', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('https://files.example.com:8443/file'));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.redirect = 'follow';
        // Без порта запись описывает порт протокола по умолчанию (443).
        req.allowRedirectHosts = ['files.example.com'];

        const result = await req.send();

        expect(httpClient).toHaveBeenCalledTimes(1);
        expect(result.status).toBe(false);
        expect(String(result.err)).toContain('не разрешён');
    });

    it('follow без allowlist отклоняется до запроса', async () => {
        const httpClient = jest.fn();
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.redirect = 'follow';

        const result = await req.send();

        expect(httpClient).not.toHaveBeenCalled();
        expect(result.status).toBe(false);
        expect(String(result.err)).toContain('allowRedirectHosts');
    });

    it('307 сохраняет метод и тело', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('https://api.example.com/upload', 307))
            .mockResolvedValueOnce(success());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.post = { a: 1 };
        req.redirect = 'follow';
        req.allowRedirectHosts = ['api.example.com'];

        const result = await req.send();

        expect(result.status).toBe(true);
        const [, secondOptions] = httpClient.mock.calls[1] as [string, RequestInit];
        expect(secondOptions.method).toBe('POST');
        expect(secondOptions.body).toBe('{"a":1}');
    });

    it('303 переключает на GET и убирает тело и заголовки тела', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('https://api.example.com/result', 303))
            .mockResolvedValueOnce(success());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.post = { a: 1 };
        req.header = { 'Content-Length': '7' };
        req.redirect = 'follow';
        req.allowRedirectHosts = ['api.example.com'];

        const result = await req.send();

        expect(result.status).toBe(true);
        const [, secondOptions] = httpClient.mock.calls[1] as [string, RequestInit];
        expect(secondOptions.method).toBe('GET');
        expect(secondOptions.body).toBeUndefined();
        expect(headerValue(secondOptions, 'content-type')).toBeNull();
        expect(headerValue(secondOptions, 'content-length')).toBeNull();
    });

    it.each([301, 302])('%i с POST переключает на GET без тела', async (status) => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('https://api.example.com/result', status))
            .mockResolvedValueOnce(success());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.post = { a: 1 };
        req.redirect = 'follow';
        req.allowRedirectHosts = ['api.example.com'];

        const result = await req.send();

        expect(result.status).toBe(true);
        const [, secondOptions] = httpClient.mock.calls[1] as [string, RequestInit];
        expect(secondOptions.method).toBe('GET');
        expect(secondOptions.body).toBeUndefined();
    });

    it('307 повторяет FormData без потери тела', async () => {
        const form = new FormData();
        form.append('text', 'привет');
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('https://api.example.com/upload', 307))
            .mockResolvedValueOnce(success());
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.post = form;
        req.redirect = 'follow';
        req.allowRedirectHosts = ['api.example.com'];

        await req.send();

        const [, secondOptions] = httpClient.mock.calls[1] as [string, RequestInit];
        expect(secondOptions.body).toBe(form);
    });

    it('ограничивает цепочку редиректов', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValue(redirect('https://api.example.com/again', 307));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.redirect = 'follow';
        req.allowRedirectHosts = ['api.example.com'];

        const result = await req.send();

        expect(httpClient).toHaveBeenCalledTimes(4);
        expect(result.status).toBe(false);
        expect(String(result.err)).toContain('предел');
    });

    it('запрещает понижение https → http', async () => {
        const httpClient = jest.fn().mockResolvedValueOnce(redirect('http://api.example.com/file'));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.redirect = 'follow';
        req.allowRedirectHosts = ['api.example.com'];

        const result = await req.send();

        expect(httpClient).toHaveBeenCalledTimes(1);
        expect(result.status).toBe(false);
        expect(String(result.err)).toContain('понижением');
    });

    it('запрещает логин и пароль в Location', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(redirect('https://user:pass@api.example.com/file'));
        const req = new Request(makeContext(httpClient));
        req.url = 'https://api.example.com/start';
        req.redirect = 'follow';
        req.allowRedirectHosts = ['api.example.com'];

        const result = await req.send();

        expect(httpClient).toHaveBeenCalledTimes(1);
        expect(result.status).toBe(false);
        expect(String(result.err)).toContain('логином');
    });
});
