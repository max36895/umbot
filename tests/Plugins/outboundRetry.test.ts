/**
 * Плагин outboundRetry — повтор исходящих запросов при 429 (flood control)
 * и сетевых сбоях. Проверяются: уважение Retry-After (заголовок и тело ответа),
 * экспоненциальный backoff с потолком, отказ от повтора при отмене запроса и
 * невалидируемых ошибках, исчерпание попыток, подключение поверх существующего
 * клиента и сквозная доставка broadcast через адаптер.
 */
import { AppContext, Bot, BotController, Request, THttpClient } from '../../src';
import { BasePlatformAdapter, TelegramRequest, outboundRetry } from '../../src/plugins';

/** Поднимает бота с плагином и мок-HTTP-клиентом; плагин оборачивает этот мок. */
function makeBot(
    underlying: jest.Mock,
    options?: Parameters<typeof outboundRetry>[0],
): { bot: Bot; ctx: AppContext; client: THttpClient; warn: jest.Mock } {
    const warn = jest.fn();
    const bot = new Bot();
    bot.setLogger({ error: jest.fn(), warn });
    const ctx = bot.getAppContext();
    ctx.httpClient = underlying as unknown as THttpClient;
    bot.use(outboundRetry(options));
    return { bot, ctx, client: ctx.httpClient, warn };
}

/** Тексты предупреждений логгера на момент проверки. */
function warnTexts(warn: jest.Mock): string[] {
    return warn.mock.calls.map((call) => String(call[0]));
}

const okResponse = (): Response => new Response('{"ok":true}', { status: 200 });

/** TypeError как у undici: причина — объект с кодом сетевой ошибки. */
const networkTypeError = (code: string): TypeError =>
    new TypeError('fetch failed', { cause: { code } });

/** Ответ 429: заголовок Retry-After и/или тело с retry_after (формат Telegram). */
function rate429Response(init?: { retryAfterHeader?: string; body?: string }): Response {
    const headers: Record<string, string> = {};
    if (init?.retryAfterHeader !== undefined) {
        headers['Retry-After'] = init.retryAfterHeader;
    }
    return new Response(init?.body ?? '{"ok":false}', {
        status: 429,
        headers,
    });
}

describe('outboundRetry: повтор 429', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it.each([
        [2, 5, '0', 2],
        [1, 5, '1', 1],
        [2, 5, '1', 1],
    ])(
        'TelegramRequest соблюдает maxAttempts=%i и maxDelayMs=%i при Retry-After=%s',
        async (maxAttempts, maxDelayMs, retryAfterHeader, expectedCalls) => {
            jest.useFakeTimers({ doNotFake: ['nextTick'] });
            const underlying = jest.fn(async () => rate429Response({ retryAfterHeader }));
            const { ctx } = makeBot(underlying, { maxAttempts, maxDelayMs });
            ctx.appConfig.tokens.telegram = { token: 'test-token' };
            const telegram = new TelegramRequest(ctx);

            const pending = telegram.call('sendMessage', 42, { text: 'тест' });
            await jest.advanceTimersByTimeAsync(0);
            if (retryAfterHeader === '1') {
                expect(jest.getTimerCount()).toBe(0);
            }
            await jest.advanceTimersByTimeAsync(1000);
            await expect(pending).resolves.toBeNull();
            expect(underlying).toHaveBeenCalledTimes(expectedCalls);
            expect(telegram.getPlatformError()?.retryAfterMs).toBe(Number(retryAfterHeader) * 1000);
        },
    );

    it.each([false, true])(
        'TelegramRequest соблюдает предел попыток за обёрткой HTTP-логирования (clone=%s)',
        async (clone) => {
            const underlying = jest.fn(async () => rate429Response({ retryAfterHeader: '0' }));
            const { ctx, client } = makeBot(underlying, { maxAttempts: 2 });
            ctx.appConfig.tokens.telegram = { token: 'test-token' };
            const statuses: number[] = [];
            ctx.httpClient = async (input, init): Promise<Response> => {
                const response = await client(input, { ...init });
                statuses.push(response.status);
                return clone ? response.clone() : response;
            };
            const telegram = new TelegramRequest(ctx);

            await expect(telegram.call('sendMessage', 42, { text: 'тест' })).resolves.toBeNull();
            expect(underlying).toHaveBeenCalledTimes(2);
            expect(statuses).toEqual([429]);
        },
    );

    it('429 с Retry-After: 1 — второй вызов не раньше секунды и завершается успехом', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest
            .fn()
            .mockResolvedValueOnce(rate429Response({ retryAfterHeader: '1' }))
            .mockResolvedValueOnce(okResponse());
        const { client } = makeBot(underlying);

        const pending = client('https://api.example.com/send');
        await jest.advanceTimersByTimeAsync(999);
        expect(underlying).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(1);
        const response = await pending;
        expect(response.status).toBe(200);
        expect(underlying).toHaveBeenCalledTimes(2);
    });

    it('пауза берётся из заголовка Retry-After, а не из тела с большим retry_after', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest
            .fn()
            .mockResolvedValueOnce(
                rate429Response({
                    retryAfterHeader: '1',
                    body: '{"parameters":{"retry_after":9}}',
                }),
            )
            .mockResolvedValueOnce(okResponse());
        const { client } = makeBot(underlying);

        const pending = client('https://api.example.com/send');
        await jest.advanceTimersByTimeAsync(1000);
        expect(underlying).toHaveBeenCalledTimes(2);
        await pending;
    });

    it('429 без заголовка — пауза из parameters.retry_after тела (формат Telegram)', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest
            .fn()
            .mockResolvedValueOnce(
                rate429Response({ body: '{"ok":false,"parameters":{"retry_after":2}}' }),
            )
            .mockResolvedValueOnce(okResponse());
        const { client } = makeBot(underlying);

        const pending = client('https://api.example.com/send');
        await jest.advanceTimersByTimeAsync(1999);
        expect(underlying).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(1);
        const response = await pending;
        expect(response.status).toBe(200);
    });

    it('429 с большим телом без Retry-After: не читает весь поток и не повторяет', async () => {
        let chunks = 0;
        const chunk = new Uint8Array(1024);
        const cancel = jest.fn();
        const stream = new ReadableStream<Uint8Array>({
            pull(controller): void {
                if (chunks === 64) {
                    controller.close();
                } else {
                    chunks++;
                    controller.enqueue(chunk);
                }
            },
            cancel,
        });
        const underlying = jest
            .fn()
            .mockResolvedValueOnce(new Response(stream, { status: 429 }))
            .mockResolvedValueOnce(okResponse());
        const { ctx } = makeBot(underlying, {
            maxAttempts: 2,
            baseDelayMs: 0,
            maxDelayMs: 0,
        });
        ctx.appConfig.tokens.telegram = { token: 'test-token' };
        const telegram = new TelegramRequest(ctx);

        await expect(telegram.call('sendMessage', 42, { text: 'тест' })).resolves.toBeNull();
        expect(underlying).toHaveBeenCalledTimes(1);
        expect(chunks).toBeLessThan(64);
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    it('Retry-After в виде HTTP-даты — ждём до этой даты', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest
            .fn()
            .mockResolvedValueOnce(
                // toUTCString отсекает миллисекунды — берём запас в секунду.
                rate429Response({ retryAfterHeader: new Date(Date.now() + 2000).toUTCString() }),
            )
            .mockResolvedValueOnce(okResponse());
        const { client } = makeBot(underlying);

        const pending = client('https://api.example.com/send');
        // toUTCString отсекает миллисекунды: пауза в диапазоне (1000; 2000] мс.
        await jest.advanceTimersByTimeAsync(1000);
        expect(underlying).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(1000);
        await pending;
        expect(underlying).toHaveBeenCalledTimes(2);
    });

    it('Retry-After больше maxDelayMs — повтор не делается, отказ возвращается как есть', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest.fn().mockResolvedValue(rate429Response({ retryAfterHeader: '30' }));
        const { client } = makeBot(underlying, { maxAttempts: 3, maxDelayMs: 8000 });

        const response = await client('https://api.example.com/send');

        expect(response.status).toBe(429);
        expect(underlying).toHaveBeenCalledTimes(1);
    });

    it('429 без Retry-After — экспоненциальный backoff (100 → 200 мс)', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest.fn().mockResolvedValue(rate429Response({ body: '{"ok":false}' }));
        const { client } = makeBot(underlying, { maxAttempts: 3, baseDelayMs: 100 });

        const pending = client('https://api.example.com/send');
        await jest.advanceTimersByTimeAsync(99);
        expect(underlying).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        // Вторая попытка после первой паузы (100 мс).
        expect(underlying).toHaveBeenCalledTimes(2);

        await jest.advanceTimersByTimeAsync(199);
        // Третья попытка после второй паузы (200 мс) — часы на отметке 300.
        expect(underlying).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(1);
        const response = await pending;
        expect(response.status).toBe(429);
        expect(underlying).toHaveBeenCalledTimes(3);
    });

    it('экспоненциальный backoff не превышает maxDelayMs', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest.fn().mockResolvedValue(rate429Response({ body: '{"ok":false}' }));
        // Паузы: 200, 300 (потолок), 300 — суммарно 800 мс, а не 200+400+800.
        const { client } = makeBot(underlying, {
            maxAttempts: 4,
            baseDelayMs: 200,
            maxDelayMs: 300,
        });

        const pending = client('https://api.example.com/send');
        await jest.advanceTimersByTimeAsync(800);
        const response = await pending;

        expect(response.status).toBe(429);
        expect(underlying).toHaveBeenCalledTimes(4);
    });

    it('Retry-After: 0 — повтор немедленный', async () => {
        const underlying = jest
            .fn()
            .mockResolvedValueOnce(rate429Response({ retryAfterHeader: '0' }))
            .mockResolvedValueOnce(okResponse());
        const { client } = makeBot(underlying);

        const response = await client('https://api.example.com/send');

        expect(response.status).toBe(200);
        expect(underlying).toHaveBeenCalledTimes(2);
    });

    it('успешный ответ проходит без чтения тела и без повтора', async () => {
        const underlying = jest.fn().mockResolvedValue(okResponse());
        const { client } = makeBot(underlying);

        const response = await client('https://api.example.com/send');

        expect(underlying).toHaveBeenCalledTimes(1);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe('{"ok":true}');
    });

    it('статус 400 — запрос неверен, повтор не делается', async () => {
        const underlying = jest
            .fn()
            .mockResolvedValue(new Response('{"ok":false,"error_code":400}', { status: 400 }));
        const { client } = makeBot(underlying, { maxAttempts: 3 });

        const response = await client('https://api.example.com/send');

        expect(response.status).toBe(400);
        expect(underlying).toHaveBeenCalledTimes(1);
    });
});

describe('outboundRetry: сетевые сбои', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('TypeError до соединения (ECONNREFUSED) — повтор с паузой baseDelayMs и успехом', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest
            .fn()
            .mockRejectedValueOnce(networkTypeError('ECONNREFUSED'))
            .mockResolvedValueOnce(okResponse());
        const { client } = makeBot(underlying, { baseDelayMs: 100 });

        const pending = client('https://api.example.com/send');
        await jest.advanceTimersByTimeAsync(99);
        expect(underlying).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(1);
        const response = await pending;
        expect(response.status).toBe(200);
        expect(underlying).toHaveBeenCalledTimes(2);
    });

    it('TypeError после отправки (UND_ERR_SOCKET) — без повтора: возможен дубль', async () => {
        const underlying = jest.fn().mockRejectedValue(networkTypeError('UND_ERR_SOCKET'));
        const { client } = makeBot(underlying, { maxAttempts: 3 });

        await expect(client('https://api.example.com/send')).rejects.toThrow('fetch failed');
        expect(underlying).toHaveBeenCalledTimes(1);
    });

    it('TypeError без причины (сторонний fetch) — без повтора', async () => {
        const underlying = jest.fn().mockRejectedValue(new TypeError('Failed to fetch'));
        const { client } = makeBot(underlying, { maxAttempts: 3 });

        await expect(client('https://api.example.com/send')).rejects.toThrow('Failed to fetch');
        expect(underlying).toHaveBeenCalledTimes(1);
    });

    it('сетевая ошибка при отменённом signal — без повтора', async () => {
        const controller = new AbortController();
        const underlying = jest.fn().mockRejectedValue(networkTypeError('ECONNREFUSED'));
        const { client } = makeBot(underlying, { maxAttempts: 3 });
        controller.abort();

        await expect(
            client('https://api.example.com/send', { signal: controller.signal }),
        ).rejects.toThrow('fetch failed');
        expect(underlying).toHaveBeenCalledTimes(1);
    });

    it('ошибка не TypeError — повтором не лечится', async () => {
        const underlying = jest.fn().mockRejectedValue(new Error('ECONNRESET'));
        const { client } = makeBot(underlying, { maxAttempts: 3 });

        await expect(client('https://api.example.com/send')).rejects.toThrow('ECONNRESET');
        expect(underlying).toHaveBeenCalledTimes(1);
    });
});

describe('outboundRetry: подключение плагина', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('повторное подключение не наслаивает retry и предупреждает', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        try {
            const underlying = jest
                .fn()
                .mockResolvedValueOnce(rate429Response({ retryAfterHeader: '1' }))
                .mockResolvedValueOnce(okResponse());
            const { bot, client, warn } = makeBot(underlying);
            bot.use(outboundRetry());

            expect(warnTexts(warn).some((text) => text.includes('уже обёрнут auto-retry'))).toBe(
                true,
            );
            const pending = client('https://api.example.com/send');
            await jest.advanceTimersByTimeAsync(1000);
            const res = await pending;
            // Одна обёртка: ровно один повтор, а не каскад вложенных retry.
            expect(res.ok).toBe(true);
            expect(underlying).toHaveBeenCalledTimes(2);
        } finally {
            jest.useRealTimers();
        }
    });

    it('destroy восстанавливает клиент, который был до подключения', () => {
        const underlying = jest.fn();
        const { bot, ctx } = makeBot(underlying);
        bot.clearUse();
        expect(ctx.httpClient).toBe(underlying);
    });

    it('destroy не трогает клиента, заменённого после подключения', () => {
        const underlying = jest.fn();
        const { bot, ctx } = makeBot(underlying);
        const replaced = jest.fn();
        ctx.httpClient = replaced as unknown as THttpClient;
        bot.clearUse();
        expect(ctx.httpClient).toBe(replaced);
    });

    it('невалидные опции — предупреждение и значения по умолчанию', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        try {
            const underlying = jest.fn().mockResolvedValue(rate429Response({}));
            const { client, warn } = makeBot(underlying, {
                maxAttempts: Number.NaN,
                baseDelayMs: -5,
                maxDelayMs: Number.POSITIVE_INFINITY,
            });
            const texts = warnTexts(warn);
            expect(texts.some((text) => text.includes('"maxAttempts"'))).toBe(true);
            expect(texts.some((text) => text.includes('"baseDelayMs"'))).toBe(true);
            expect(texts.some((text) => text.includes('"maxDelayMs"'))).toBe(true);

            const pending = client('https://api.example.com/send');
            await jest.advanceTimersByTimeAsync(499);
            expect(underlying).toHaveBeenCalledTimes(1);
            // baseDelayMs по умолчанию — 500 мс.
            await jest.advanceTimersByTimeAsync(1);
            expect(underlying).toHaveBeenCalledTimes(2);
            // Вторая пауза — экспоненциально 1000 мс.
            await jest.advanceTimersByTimeAsync(999);
            expect(underlying).toHaveBeenCalledTimes(2);
            await jest.advanceTimersByTimeAsync(1);
            expect(underlying).toHaveBeenCalledTimes(3);
            // maxAttempts по умолчанию — 3: дальше повторов нет.
            await jest.advanceTimersByTimeAsync(5000);
            expect(underlying).toHaveBeenCalledTimes(3);
            expect((await pending).status).toBe(429);
        } finally {
            jest.useRealTimers();
        }
    });

    it('огромная пауза повтора ограничивается пределом таймера, а не срабатывает через 1 мс', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest.fn().mockRejectedValue(networkTypeError('ECONNREFUSED'));
        const { client } = makeBot(underlying, {
            maxAttempts: 2,
            baseDelayMs: 3_000_000_000,
            maxDelayMs: 3_000_000_000,
        });
        const controller = new AbortController();
        const pending = client('https://api.example.com/send', {
            signal: controller.signal,
        }).catch((error: unknown) => error);
        await jest.advanceTimersByTimeAsync(10);
        expect(underlying).toHaveBeenCalledTimes(1);
        controller.abort();
        expect(await pending).toBeInstanceOf(TypeError);
    });

    it.each([
        [2.9, 2],
        [0.5, 1],
    ])('дробный maxAttempts=%s округляется вниз до целого ≥ 1', async (attempts, expectedCalls) => {
        const underlying = jest.fn().mockRejectedValue(networkTypeError('ECONNREFUSED'));
        const { client } = makeBot(underlying, {
            maxAttempts: attempts,
            baseDelayMs: 0,
            maxDelayMs: 0,
        });
        const result = await client('https://api.example.com/send').catch(
            (error: unknown) => error,
        );
        expect(result).toBeInstanceOf(TypeError);
        expect(underlying).toHaveBeenCalledTimes(expectedCalls);
    });
});

describe('outboundRetry: бюджет вызова (AbortSignal)', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('сигнал срабатывает во время паузы — возвращается 429, повтора нет', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest.fn().mockResolvedValue(
            rate429Response({
                retryAfterHeader: '3',
                body: '{"ok":false,"parameters":{"retry_after":3}}',
            }),
        );
        const { client } = makeBot(underlying);
        const controller = new AbortController();

        const pending = client('https://api.example.com/send', { signal: controller.signal });
        await jest.advanceTimersByTimeAsync(1000);
        controller.abort();
        const response = await pending;

        expect(response.status).toBe(429);
        // Тело отказа не прочитано повтором — вызывающий код видит retry_after.
        expect(await response.text()).toContain('retry_after');
        expect(underlying).toHaveBeenCalledTimes(1);
    });

    it('уже отменённый сигнал — 429 возвращается сразу, паузы нет', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest.fn().mockResolvedValue(rate429Response({ retryAfterHeader: '3' }));
        const { client } = makeBot(underlying);
        const controller = new AbortController();
        controller.abort();

        const response = await client('https://api.example.com/send', {
            signal: controller.signal,
        });

        expect(response.status).toBe(429);
        expect(underlying).toHaveBeenCalledTimes(1);
    });

    it('сетевая ошибка и сигнал во время паузы — исходная ошибка, без повтора', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        // Повторяемый сбой до соединения: без сигнала клиент ушёл бы в паузу 1000 мс.
        const underlying = jest.fn().mockRejectedValue(networkTypeError('ECONNREFUSED'));
        const { client } = makeBot(underlying, { baseDelayMs: 1000 });
        const controller = new AbortController();
        let settled = false;

        const pending = client('https://api.example.com/send', { signal: controller.signal });
        pending.then(
            () => {
                settled = true;
            },
            () => {
                settled = true;
            },
        );
        const rejection = expect(pending).rejects.toThrow('fetch failed');
        await jest.advanceTimersByTimeAsync(100);
        // Идёт пауза перед повтором: запрос ещё не завершён и второй попытки нет.
        expect(settled).toBe(false);
        expect(underlying).toHaveBeenCalledTimes(1);

        controller.abort();
        await rejection;
        expect(settled).toBe(true);

        // Отменённая пауза не оставляет взведённый таймер на повтор.
        await jest.advanceTimersByTimeAsync(2_000);
        expect(underlying).toHaveBeenCalledTimes(1);
    });
});

describe('outboundRetry: интеграция с Request.send', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('429 с Retry-After — Request.send завершается успехом после повтора', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest
            .fn()
            .mockResolvedValueOnce(
                rate429Response({ body: '{"ok":false,"parameters":{"retry_after":1}}' }),
            )
            .mockResolvedValueOnce(okResponse());
        const { bot } = makeBot(underlying);

        const request = new Request(bot.getAppContext());
        const pending = request.send<{ ok: boolean }>('https://api.example.com/send');
        await jest.advanceTimersByTimeAsync(1000);
        const res = await pending;

        expect(res.status).toBe(true);
        expect(res.data).toEqual({ ok: true });
        expect(underlying).toHaveBeenCalledTimes(2);
    });

    it('исчерпание попыток — Request.send видит отказ 429 как раньше', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest
            .fn()
            .mockResolvedValue(
                rate429Response({ body: '{"ok":false,"parameters":{"retry_after":1}}' }),
            );
        const { bot } = makeBot(underlying, { maxAttempts: 3 });

        const request = new Request(bot.getAppContext());
        // Свой бюджет выше суммы пауз: иначе исчерпание попыток совпало бы
        // с тайм-аутом Request на границе 2000 мс.
        request.maxTimeQuery = 10_000;
        const pending = request.send('https://api.example.com/send');
        // Две паузы по секунде между тремя попытками.
        await jest.advanceTimersByTimeAsync(2000);
        const res = await pending;

        expect(res.status).toBe(false);
        expect(res.httpStatus).toBe(429);
        expect(underlying).toHaveBeenCalledTimes(3);
    });

    it('таймаут Request короче Retry-After — вызывающий получает 429, а не TimeoutError', async () => {
        const underlying = jest.fn().mockResolvedValue(
            rate429Response({
                retryAfterHeader: '1',
                body: '{"ok":false,"parameters":{"retry_after":1}}',
            }),
        );
        const { bot } = makeBot(underlying);

        const request = new Request(bot.getAppContext());
        // Бюджет вызова (50 мс) истекает раньше паузы Retry-After (1 с).
        request.maxTimeQuery = 50;
        const res = await request.send('https://api.example.com/send');

        expect(res.status).toBe(false);
        expect(res.httpStatus).toBe(429);
        expect(res.errorBody).toContain('retry_after');
        expect(underlying).toHaveBeenCalledTimes(1);
    });
});

describe('outboundRetry: сквозная доставка broadcast', () => {
    /**
     * Адаптер, чья отправка идёт через Request с обёрнутым плагином клиентом:
     * первый ответ 429 с паузой в теле, второй — успех. Сообщение должно
     * доставиться один раз и попасть в sent, а не в failed.
     */
    class RetryTestAdapter extends BasePlatformAdapter {
        platformName = 'retrytest';
        isVoice = false;

        constructor(private readonly apiUrl: string) {
            super();
        }

        isPlatformOnQuery(): boolean {
            return false;
        }

        setQueryData(_query: unknown, _controller: BotController): boolean {
            return false;
        }

        async getContent(controller: BotController): Promise<string> {
            const request = new Request(this.appContext as AppContext);
            const res = await request.send<{ ok: boolean }>(this.apiUrl);
            this.checkSendResult(controller, res.status ? res.data : null);
            return 'ok';
        }
    }

    afterEach(() => {
        jest.useRealTimers();
    });

    it('отказ 429 у адаптера — сообщение доставлено один раз и в sent', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const underlying = jest
            .fn()
            .mockResolvedValueOnce(
                rate429Response({ body: '{"ok":false,"parameters":{"retry_after":1}}' }),
            )
            .mockResolvedValueOnce(okResponse());
        const warn = jest.fn();
        const bot = new Bot();
        bot.setLogger({ error: jest.fn(), warn });
        const url = 'https://api.example.com/sendMessage';
        const ctx = bot.getAppContext();
        ctx.httpClient = underlying as unknown as THttpClient;
        bot.use(new RetryTestAdapter(url));
        bot.use(outboundRetry({ baseDelayMs: 100 }));

        const broadcast = bot.broadcast(['42'], 'Привет!', 'retrytest');
        await jest.advanceTimersByTimeAsync(1000);
        const result = await broadcast;

        expect(result.sent).toEqual(['42']);
        expect(result.failed).toEqual([]);
        expect(underlying).toHaveBeenCalledTimes(2);
        expect(warnTexts(warn)).toEqual([]);
    });
});
