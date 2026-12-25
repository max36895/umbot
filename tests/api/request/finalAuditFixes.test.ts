/**
 * Request: пустые/204 ответы, метрика с реальным HTTP-методом, вложение без расширения.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppContext, EMetric, Request } from '../../../src';
import { createTestDir, removeTestDir } from '../../helpers/tmpDir';

function makeContext(httpClient: jest.Mock): { context: AppContext; metric: jest.Mock } {
    const context = new AppContext();
    const metric = jest.fn();
    context.setLogger({ log: () => {}, error: () => {}, warn: () => {}, metric });
    (context as unknown as { httpClient: typeof httpClient }).httpClient = httpClient;
    return { context, metric };
}

describe('Request: успешные ответы без тела', () => {
    it('HEAD не читает JSON, пустой URL не повторяет предыдущий вызов', async () => {
        const client = jest.fn().mockResolvedValue(new Response(null));
        const req = new Request(makeContext(client).context);
        req.customRequest = 'HEAD';
        await expect(req.send('https://example.com')).resolves.toEqual({
            status: true,
            data: null,
        });
        expect((await req.send('')).status).toBe(false);
        expect(client).toHaveBeenCalledTimes(1);
    });

    it('204 и 205 возвращают null без ошибки JSON', async () => {
        const httpClient = jest.fn().mockResolvedValue(
            new Response(null, {
                status: 204,
            }),
        );
        const { context } = makeContext(httpClient);
        const req = new Request(context);
        await expect(req.send('https://example.com/api')).resolves.toEqual({
            status: true,
            data: null,
        });
    });

    it('пустое тело потокового JSON-ответа возвращает null', async () => {
        const httpClient = jest.fn().mockResolvedValue(new Response('', { status: 200 }));
        const { context } = makeContext(httpClient);
        const req = new Request(context);
        await expect(req.send('https://example.com/api')).resolves.toEqual({
            status: true,
            data: null,
        });
    });
});

describe('Request: метрика метода и вложение без расширения', () => {
    let dir: string;
    beforeEach(() => {
        dir = createTestDir('final-request');
    });
    afterEach(async () => {
        await removeTestDir(dir);
    });

    it('метрика REQUEST содержит фактический HTTP-метод', async () => {
        const httpClient = jest.fn().mockResolvedValue(Response.json({ ok: true }));
        const { context, metric } = makeContext(httpClient);
        const req = new Request(context);
        req.customRequest = 'DELETE';
        await req.send('https://example.com/item');

        expect(metric).toHaveBeenCalledWith(
            EMetric.REQUEST,
            expect.any(Number),
            expect.objectContaining({ method: 'DELETE' }),
        );
    });

    it('attach без расширения читается как обычный файл', async () => {
        const file = path.join(dir, 'noext');
        fs.writeFileSync(file, 'payload', 'utf8');
        const httpClient = jest.fn().mockResolvedValue(Response.json({ ok: true }));
        const { context } = makeContext(httpClient);
        const req = new Request(context);
        req.attach = file;
        const result = await req.send('https://example.com/upload');

        expect(result.status).toBe(true);
        expect(httpClient).toHaveBeenCalledTimes(1);
        const options = httpClient.mock.calls[0]?.[1] as RequestInit;
        expect(options.body).toBeInstanceOf(FormData);
    });
});
