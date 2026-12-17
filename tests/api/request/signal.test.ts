/**
 * Внешний сигнал отмены Request.signal: действует вместе с таймаутом и
 * сбрасывается после send(), как остальные настройки одного вызова.
 */
import { getEventListeners } from 'node:events';
import { AppContext, Request } from '../../../src';

function makeContext(httpClient: jest.Mock): AppContext {
    const ctx = new AppContext();
    ctx.setLogger({ error: jest.fn(), warn: jest.fn() });
    ctx.httpClient = httpClient;
    return ctx;
}

/** HTTP-клиент, отклоняющий запрос по сигналу (как настоящий fetch). */
function abortableClient(onSignal: (signal: AbortSignal) => void): jest.Mock {
    return jest.fn((_url: string, options: RequestInit) => {
        const signal = options.signal as AbortSignal;
        onSignal(signal);
        return new Promise((_resolve, reject) => {
            if (signal?.aborted) {
                reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
                return;
            }
            signal?.addEventListener(
                'abort',
                () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')),
                { once: true },
            );
        });
    });
}

describe('Request.signal', () => {
    it('отмена по внешнему сигналу обрывает запрос', async () => {
        let captured: AbortSignal | undefined;
        const httpClient = abortableClient((signal) => {
            captured = signal;
        });
        const req = new Request(makeContext(httpClient));
        req.maxTimeQuery = 60_000;
        const controller = new AbortController();
        req.signal = controller.signal;

        const pending = req.send('https://example.com/updates');
        while (!captured) {
            await new Promise((resolve) => setImmediate(resolve));
        }
        controller.abort(new DOMException('cancelled', 'AbortError'));
        const res = await pending;

        expect(res.status).toBe(false);
        expect(captured?.aborted).toBe(true);
        expect(req.signal).toBeNull();
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    it('таймаут продолжает действовать вместе с внешним сигналом', async () => {
        let captured: AbortSignal | undefined;
        const httpClient = abortableClient((signal) => {
            captured = signal;
        });
        const req = new Request(makeContext(httpClient));
        req.maxTimeQuery = 30;
        const controller = new AbortController();
        req.signal = controller.signal;

        const started = Date.now();
        const res = await req.send('https://example.com/slow');

        expect(res.status).toBe(false);
        expect(captured?.aborted).toBe(true);
        expect((captured?.reason as DOMException).name).toBe('TimeoutError');
        expect(Date.now() - started).toBeLessThan(500);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    it('после запроса снимает подписку с внешнего сигнала', async () => {
        // Сигнал long polling живёт весь сеанс: подписки запросов не должны на нём копиться.
        const httpClient = jest.fn(async () => new Response('{}'));
        const req = new Request(makeContext(httpClient));
        const controller = new AbortController();

        for (let i = 0; i < 20; i++) {
            req.signal = controller.signal;
            await req.send('https://example.com');
        }

        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    it('уже отменённый сигнал обрывает запрос сразу отказом send()', async () => {
        let captured: AbortSignal | undefined;
        const httpClient = abortableClient((signal) => {
            captured = signal;
        });
        const req = new Request(makeContext(httpClient));
        const controller = new AbortController();
        controller.abort(new DOMException('cancelled', 'AbortError'));
        req.signal = controller.signal;

        const res = await req.send('https://example.com');

        expect(captured?.aborted).toBe(true);
        expect(res.status).toBe(false);
        expect(res.data).toBeNull();
    });
});
