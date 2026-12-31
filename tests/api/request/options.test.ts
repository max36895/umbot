/**
 * Тесты формирования параметров запроса в базовом `Request` (`src/api/request/Request.ts`).
 *
 * Проверяем инварианты, которые раньше нарушались и ломали работу с платформами:
 *  - кастомный заголовок (Authorization у MAX, X-Viber-Auth-Token у Viber) не должен
 *    затирать `Content-Type: application/json` у JSON-тела;
 *  - для FormData Content-Type должен выставлять сам fetch (нужен boundary);
 *  - `get` и `customRequest` не должны «залипать» между вызовами переиспользуемого
 *    инстанса Request;
 *  - текст ошибочного ответа должен попадать в err, иначе по логам нельзя понять
 *    причину отказа платформы.
 */
import { AppContext, Request } from '../../../src';

function makeContext(httpClient: jest.Mock): AppContext {
    const ctx = new AppContext();
    ctx.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
    (ctx as unknown as { httpClient: typeof httpClient }).httpClient = httpClient;
    return ctx;
}

function okClient(): jest.Mock {
    return jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ result: 'ok' }),
    });
}

describe('Request: формирование параметров', () => {
    it('подставляет Content-Type к JSON-телу рядом с кастомным заголовком', async () => {
        const httpClient = okClient();
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/api';
        req.header = { Authorization: 'token' };
        req.post = { text: 'привет' };

        await req.send();

        const [, options] = httpClient.mock.calls[0] as [string, RequestInit];
        expect(options.headers).toEqual({
            Authorization: 'token',
            'Content-Type': 'application/json',
        });
    });

    it('не переопределяет Content-Type, заданный вызывающим кодом', async () => {
        const httpClient = okClient();
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/api';
        req.header = { 'Content-Type': 'application/x-www-form-urlencoded' };
        req.postInString = 'a=1';

        await req.send();

        const [, options] = httpClient.mock.calls[0] as [string, RequestInit];
        expect(options.headers).toEqual({
            'Content-Type': 'application/x-www-form-urlencoded',
        });
    });

    it('убирает Content-Type для FormData, чтобы fetch добавил boundary', async () => {
        const httpClient = okClient();
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/upload';
        req.header = { 'Content-Type': 'multipart/form-data', Authorization: 'token' };
        req.post = new FormData();

        await req.send();

        const [, options] = httpClient.mock.calls[0] as [string, RequestInit];
        expect(options.headers).toEqual({ Authorization: 'token' });
    });

    it('не тянет get и customRequest в следующий запрос', async () => {
        const httpClient = okClient();
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/api';
        req.get = { type: 'image' };
        req.customRequest = 'DELETE';

        await req.send();
        expect(req.get).toBeNull();
        expect(req.customRequest).toBeNull();

        req.post = { a: 1 };
        await req.send('https://example.com/other');

        const [url, options] = httpClient.mock.calls[1] as [string, RequestInit];
        expect(url).toBe('https://example.com/other');
        expect(options.method).toBe('POST');
    });

    it('читает Headers-совместимый объект через forEach, а не как запись', async () => {
        const httpClient = okClient();
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/api';
        // Своя реализация Headers (polyfill, другой realm): конструктор Headers
        // не распознаёт её и прочитал бы метод forEach как одноимённый заголовок.
        req.header = {
            forEach(callback: (value: string, key: string) => void): void {
                callback('token', 'Authorization');
            },
        };

        await req.send();

        const [, options] = httpClient.mock.calls[0] as [string, RequestInit];
        expect(options.headers).toEqual({ Authorization: 'token' });
    });

    it('принимает список пар string[][] и запись с массивом значений заголовка', async () => {
        const httpClient = okClient();
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/api';
        const pairs: string[][] = [
            ['X-Pair', 'one'],
            ['X-Pair', 'two'],
        ];
        req.header = pairs;

        await req.send();

        const [, options] = httpClient.mock.calls[0] as [string, RequestInit];
        expect(options.headers).toEqual({ 'x-pair': 'one, two' });

        req.header = { 'X-Multi': ['a', 'b'] };
        await req.send();

        const [, secondOptions] = httpClient.mock.calls[1] as [string, RequestInit];
        expect(secondOptions.headers).toEqual({ 'X-Multi': 'a,b' });
    });

    it('кладёт тело ошибочного ответа в err', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValue(
                new Response('{"ok":false,"description":"chat not found"}', { status: 400 }),
            );
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/api';
        req.post = { a: 1 };

        const result = await req.send();

        expect(result.status).toBe(false);
        expect(String(result.err)).toContain('chat not found');
    });

    it('сохраняет заголовки не-2xx ответа и сбрасывает их между вызовами', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce({
                ok: false,
                status: 429,
                headers: new Headers({ 'Retry-After': '7' }),
                text: async () => '{"ok":false}',
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ result: 'ok' }),
            });
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/api';

        const failed = await req.send();
        expect(failed.status).toBe(false);
        expect(failed.headers).toEqual({ 'retry-after': '7' });
        expect(failed.httpStatus).toBe(429);

        const success = await req.send('https://example.com/other');
        expect(success.status).toBe(true);
        expect(success.headers).toBeUndefined();
    });

    it('отправляет attach как содержимое, когда isAttachContent=true', async () => {
        const httpClient = okClient();
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/upload';
        req.attach = 'raw file content';
        req.attachName = 'file';
        req.isAttachContent = true;

        await req.send();

        const [, options] = httpClient.mock.calls[0] as [string, RequestInit];
        expect(options.body).toBeInstanceOf(FormData);
        const form = options.body as FormData;
        await expect((form.get('file') as Blob).text()).resolves.toBe('raw file content');
    });
});
