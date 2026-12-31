/**
 * Тесты сброса состояния Request.send() при переиспользовании инстанса.
 *
 * Контракт «инстанс переиспользуется» (комментарий в send) ранее был выполнен
 * частично: header, isConvertJson, isBinaryResponse оставались от прошлого
 * вызова. Заголовок одного API (например, Authorization MAX) мог уйти в запрос
 * другого, а бинарный режим SpeechKit — в JSON-запрос (фикс 3.1.0).
 */
global.fetch = jest.fn();

import { AppContext, Request } from '../../src';

const appContext = new AppContext();
appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });

function mockOkJson(data: unknown): void {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => data,
    });
}

describe('Request.send(): сброс per-call состояния', () => {
    beforeEach(() => {
        (global.fetch as jest.Mock).mockClear();
    });

    it('сбрасывает header после вызова — секрет не течёт в следующий запрос', async () => {
        const request = new Request(appContext);

        request.header = { Authorization: 'Bearer secret-token' };
        request.post = { a: 1 };
        mockOkJson({ ok: true });
        await request.send('https://api.example.com/first');

        // Второй запрос без явного header: если бы Authorization «залип»,
        // он ушёл бы в чужой API.
        request.post = { b: 2 };
        mockOkJson({ ok: true });
        await request.send('https://api.example.com/second');

        const secondOptions = (global.fetch as jest.Mock).mock.calls[1][1];
        expect(secondOptions.headers).not.toHaveProperty('Authorization');
        // Content-Type подставляется автоматически для JSON-тела
        expect(secondOptions.headers).toEqual({ 'Content-Type': 'application/json' });
    });

    it('сбрасывает isBinaryResponse/isConvertJson после вызова', async () => {
        const request = new Request(appContext);

        request.isConvertJson = false;
        request.isBinaryResponse = true;
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            arrayBuffer: async () => new ArrayBuffer(8),
        });
        await request.send('https://api.example.com/audio');

        // Второй запрос должен получить JSON, а не arrayBuffer
        mockOkJson({ data: 'json' });
        const result = await request.send<{ data: string }>('https://api.example.com/json');
        expect(result.status).toBe(true);
        expect(result.data).toEqual({ data: 'json' });
    });

    it('сбрасывает attach/attachName/isAttachContent — вложение не утекает в следующий запрос', async () => {
        const request = new Request(appContext);

        request.attachName = 'photo';
        request.isAttachContent = true;
        request.attach = 'binary-content';
        mockOkJson({ ok: true });
        await request.send('https://api.example.com/upload');

        const uploadOptions = (global.fetch as jest.Mock).mock.calls[0][1] as RequestInit;
        const formData = uploadOptions.body as FormData;
        const uploaded = formData.get('photo');
        expect(uploaded).toBeInstanceOf(Blob);
        expect(await (uploaded as Blob).text()).toBe('binary-content');

        // Следующий запрос не должен залипнуть с чужим вложением.
        request.post = { b: 2 };
        mockOkJson({ ok: true });
        await request.send('https://api.example.com/next');
        const nextOptions = (global.fetch as jest.Mock).mock.calls[1][1] as RequestInit;
        expect(nextOptions.body).toBe(JSON.stringify({ b: 2 }));

        expect(request.attach).toBeNull();
        expect(request.attachName).toBe('file');
        expect(request.isAttachContent).toBe(false);
    });

    it('НЕ сбрасывает maxTimeQuery — это настройка клиента, а не вызова', async () => {
        const request = new Request(appContext);
        request.maxTimeQuery = 5500;

        mockOkJson({ ok: true });
        await request.send('https://api.example.com/first');

        expect(request.maxTimeQuery).toBe(5500);
    });

    it('не-Error отказ клиента возвращается строкой без потери текста', async () => {
        const request = new Request(appContext);
        (global.fetch as jest.Mock).mockRejectedValueOnce('raw string rejection');

        const result = await request.send<object>('https://api.example.com/fail');

        expect(result.status).toBe(false);
        expect(result.err).toBe('raw string rejection');
        expect(result.data).toBeNull();
    });

    it('Error клиента с токеном в сообщении возвращается Error с замаскированным секретом', async () => {
        const request = new Request(appContext);
        const token = '123456:ABC';
        const url = `https://api.telegram.org/bot${token}/sendMessage`;
        (global.fetch as jest.Mock).mockRejectedValueOnce(new Error(`boom ${url}`));

        const result = await request.send<object>(url);

        expect(result.status).toBe(false);
        expect(result.err).toBeInstanceOf(Error);
        const message = (result.err as Error).message;
        expect(message).toContain('boom');
        expect(message).not.toContain(token);
        expect(message).toContain('***');
    });
});
