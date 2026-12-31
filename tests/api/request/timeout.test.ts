/**
 * Тесты для механизма таймаута в базовом `Request` (`src/api/request/Request.ts`).
 *
 * Критический инвариант (AGENTS.md §4): HTTP-вызовы во фреймворке **обязаны** иметь
 * ограниченный таймаут. Зависший upstream (Telegram API/VK API/...) не должен вешать
 * обработку webhook'а пользователя на неопределённое время.
 *
 * Реализация: `Request.#run` использует `AbortSignal.timeout(this.maxTimeQuery)`.
 * Здесь проверяем, что по истечении срока `send()` действительно завершается
 * отказом (а не зависает), сигнал имеет причину `TimeoutError`, срок можно
 * переопределить, а при `maxTimeQuery = null` сигнал не создаётся.
 */
import { AppContext, Request } from '../../../src';

/** Создаёт AppContext-заглушку (всё, что нужно Request'у — это httpClient и logError). */
function makeContext(httpClient: jest.Mock): AppContext {
    const ctx = new AppContext();
    ctx.setLogger({ error: jest.fn(), warn: jest.fn() });
    (ctx as unknown as { httpClient: typeof httpClient }).httpClient = httpClient;
    return ctx;
}

/** HTTP-клиент, ведущий себя как fetch: отклоняет запрос, когда его сигнал абортится. */
function makeAbortableClient(
    onSignal: (signal: AbortSignal) => void,
): jest.Mock<Promise<Response>, [string, RequestInit]> {
    return jest.fn((_url: string, options: RequestInit) => {
        const signal = options.signal as AbortSignal;
        onSignal(signal);
        return new Promise<Response>((_resolve, reject) => {
            if (signal?.aborted) {
                reject(signal.reason);
                return;
            }
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
    });
}

describe('Request: AbortSignal-таймаут', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('по умолчанию задан конечный maxTimeQuery = 2000 мс', () => {
        const ctx = makeContext(jest.fn());
        const req = new Request(ctx);
        expect(req.maxTimeQuery).toBe(2000);
    });

    it('передаёт AbortSignal в httpClient при отправке запроса', async () => {
        const httpClient = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ result: 'ok' }),
        });
        const ctx = makeContext(httpClient);
        const req = new Request(ctx);
        req.url = 'https://example.com/api';

        await req.send();

        expect(httpClient).toHaveBeenCalledTimes(1);
        const [, options] = httpClient.mock.calls[0] as [string, RequestInit];
        expect(options).toBeDefined();
        expect(options.signal).toBeInstanceOf(AbortSignal);
    });

    it('по истечении maxTimeQuery send завершается отказом с TimeoutError, а не зависает', async () => {
        let capturedSignal: AbortSignal | undefined;
        const httpClient = makeAbortableClient((signal) => {
            capturedSignal = signal;
        });
        const ctx = makeContext(httpClient);
        const req = new Request(ctx);
        req.maxTimeQuery = 50; // 50 мс — тест не должен ждать 2 секунды
        req.url = 'https://example.com/slow';

        const result = await req.send<unknown>();

        expect(capturedSignal).toBeDefined();
        expect(capturedSignal!.aborted).toBe(true);
        expect(capturedSignal!.reason).toBeInstanceOf(DOMException);
        expect((capturedSignal!.reason as DOMException).name).toBe('TimeoutError');
        expect(result.status).toBe(false);
        expect(result.data).toBeNull();
        const errText =
            typeof result.err === 'string'
                ? result.err
                : `${result.err?.name ?? ''}: ${result.err?.message ?? ''}`;
        expect(errText).toContain('TimeoutError');
    });

    it('при maxTimeQuery = null сигнал НЕ устанавливается (opt-out, код это поддерживает)', async () => {
        const httpClient = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ ok: 1 }),
        });
        const ctx = makeContext(httpClient);
        const req = new Request(ctx);
        req.url = 'https://example.com/api';
        req.maxTimeQuery = null;

        await req.send();

        const [, options] = httpClient.mock.calls[0] as [string, RequestInit];
        expect(options.signal).toBeUndefined();
    });

    it('Infinity отключает тайм-аут так же, как null', async () => {
        const httpClient = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ ok: 1 }),
        });
        const req = new Request(makeContext(httpClient));
        req.url = 'https://example.com/api';
        req.maxTimeQuery = Number.POSITIVE_INFINITY;

        await req.send();

        const [, options] = httpClient.mock.calls[0] as [string, RequestInit];
        expect(options.signal).toBeUndefined();
    });

    it('дробный и NaN/отрицательный maxTimeQuery не роняют запрос', async () => {
        const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
        const httpClient = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ ok: 1 }),
        });
        try {
            const fractional = new Request(makeContext(httpClient));
            fractional.url = 'https://example.com/api';
            fractional.maxTimeQuery = 1500.5;
            expect((await fractional.send()).status).toBe(true);
            expect(timeoutSpy).toHaveBeenLastCalledWith(1500);

            const invalid = new Request(makeContext(httpClient));
            invalid.url = 'https://example.com/api';
            invalid.maxTimeQuery = Number.NaN;
            expect((await invalid.send()).status).toBe(true);
            expect(timeoutSpy).toHaveBeenLastCalledWith(2000);

            const negative = new Request(makeContext(httpClient));
            negative.url = 'https://example.com/api';
            negative.maxTimeQuery = -5;
            expect((await negative.send()).status).toBe(true);
            expect(timeoutSpy).toHaveBeenLastCalledWith(2000);
        } finally {
            timeoutSpy.mockRestore();
        }
    });

    it('maxTimeQuery больше предела таймера Node не обрывает запрос через 1 мс', async () => {
        let aborted = false;
        const httpClient = jest.fn((_url: string, options: RequestInit) => {
            options.signal?.addEventListener('abort', () => {
                aborted = true;
            });
            return new Promise<Response>((resolve) => {
                setTimeout(() => resolve(new Response('{"ok":1}', { status: 200 })), 25);
            });
        });
        const req = new Request(makeContext(httpClient as unknown as jest.Mock));
        req.url = 'https://example.com/api';
        req.maxTimeQuery = 3_000_000_000;

        const result = await req.send();

        expect(result.status).toBe(true);
        expect(aborted).toBe(false);
    });

    it('maxTimeQuery задаёт собственный срок: 30 мс вместо дефолтных 2000', async () => {
        let capturedSignal: AbortSignal | undefined;
        const httpClient = makeAbortableClient((signal) => {
            capturedSignal = signal;
        });
        const ctx = makeContext(httpClient);
        const req = new Request(ctx);
        req.url = 'https://example.com/api';
        req.maxTimeQuery = 30;

        const started = Date.now();
        const result = await req.send<unknown>();
        const elapsed = Date.now() - started;

        expect(capturedSignal?.aborted).toBe(true);
        expect((capturedSignal?.reason as DOMException).name).toBe('TimeoutError');
        expect(result.status).toBe(false);
        // При дефолтных 2000 мс запрос не завершился бы за полсекунды.
        expect(elapsed).toBeLessThan(500);
    });

    it('send возвращает status:false если httpClient бросил AbortError', async () => {
        const abortErr = new DOMException('The operation was aborted', 'AbortError');
        const httpClient = jest.fn().mockRejectedValue(abortErr);
        const ctx = makeContext(httpClient);
        const req = new Request(ctx);
        req.url = 'https://example.com/api';

        const result = await req.send<unknown>();

        expect(result.status).toBe(false);
        expect(String(result.err)).toContain('AbortError');
        expect(result.data).toBeNull();
    });
});
