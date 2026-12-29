/**
 * Политики конкурентности turn'ов: что происходит, когда предыдущий запрос
 * того же разговора ещё выполняется. Режимы: wait (совместимый дефолт), serial,
 * drop, latest. Голосовые платформы с ограниченным сроком ответа ждут не дольше
 * половины оставшегося времени в любом режиме.
 */
global.fetch = jest.fn();

import { BaseBotController, Bot } from '../../src';
import type { ITurnConcurrency, ITurnQueueContext } from '../../src';
import { TelegramAdapter } from '../../src/plugins';
import { UserQueues } from '../../src/core/utils/UserQueues';

const noopLogger = {
    log: (): void => {},
    error: (): void => {},
    warn: (): void => {},
};

interface IMakeBotResult {
    bot: Bot;
    /** Сколько раз обработчик реально выполнялся */
    executions: number[];
    /** Выполненные ответы в порядке выполнения */
    answers: string[];
    /** Задвижка: первый выполненный обработчик ждёт release() теста */
    release: () => void;
    /** Предупреждения логгера: проверка диагностики конфигурации */
    warnings: string[];
}

function makeBot(
    mode: NonNullable<ITurnConcurrency['mode']>,
    extra: Pick<ITurnConcurrency, 'maxWait' | 'maxQueue'> = {},
): IMakeBotResult {
    return makeBotWithConfig({ mode, ...extra });
}

/** Бот с произвольным, в том числе неверным, значением `turnConcurrency`. */
function makeBotWithConfig(turnConcurrency: ITurnConcurrency): IMakeBotResult {
    const bot = new Bot();
    const warnings: string[] = [];
    bot.setLogger({
        ...noopLogger,
        warn: (message: string): void => {
            warnings.push(String(message));
        },
    });
    bot.setAppConfig({
        isLocalStorage: true,
        memorySession: { maxSize: 1000, ttl: 0 },
        turnConcurrency,
        tokens: { telegram: { token: '1:x' } },
    });
    bot.use(new TelegramAdapter());
    const executions: number[] = [];
    const answers: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    bot.addCommand('работай', ['работай'], async (_text, ctx) => {
        executions.push(executions.length + 1);
        // Только первый выполненный обработчик ждёт задвижку — последующие
        // (освобождённые очередью) завершаются сразу.
        if (executions.length === 1) {
            await gate;
        }
        const answer = `готов ${String(ctx.messageId)}`;
        answers.push(answer);
        ctx.text = answer;
    });
    bot.initBotController(BaseBotController);
    bot.getAppContext().httpClient = (async () =>
        new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })) as typeof fetch;
    return { bot, executions, answers, release, warnings };
}

function groupUpdate(chatId: number, userId: number, updateId: number): object {
    return {
        update_id: updateId,
        message: {
            message_id: updateId,
            from: { id: userId, is_bot: false, first_name: 'U' },
            chat: { id: chatId, type: 'supergroup' },
            text: 'работай',
        },
    };
}

function failUpdate(): object {
    return {
        update_id: 9,
        message: {
            message_id: 9,
            from: { id: 42, is_bot: false, first_name: 'U' },
            chat: { id: -1001, type: 'supergroup' },
            text: 'падай',
        },
    };
}

/** Даёт конвейеру дойти до ожидающей задвижки handler'а без реального времени. */
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('turnConcurrency: режимы очереди разговоров', () => {
    it('latest освобождает отменённые запросы до завершения занятого handler и дренирует последний', async () => {
        const { bot, executions, release } = makeBot('latest');
        const first = bot.run(null, groupUpdate(-1001, 42, 1));
        const pending: Promise<unknown>[] = [];
        const settled: number[] = [];
        try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            for (let id = 2; id <= 101; id++) {
                pending.push(
                    bot.run(null, groupUpdate(-1001, 42, id)).then((result) => {
                        settled.push(id);
                        return result;
                    }),
                );
            }
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(executions).toHaveLength(1);
            expect(settled).toHaveLength(99);
            expect(settled).not.toContain(101);
            const closing = bot.close();
            release();
            await closing;
            expect(executions).toHaveLength(2);
            expect(settled).toContain(101);
        } finally {
            release();
            await Promise.allSettled([first, ...pending]);
            await bot.close();
        }
    });
    it('wait (default): после истечения maxWait запрос выполняется параллельно', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
            const { bot, executions, release } = makeBot('wait', { maxWait: 40 });
            const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
            // Обработчик первого запроса уже ждёт задвижку.
            await jest.advanceTimersByTimeAsync(0);
            expect(executions.length).toBe(1);
            const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
            // maxWait=40: до истечения второй ждёт, после — выполняется параллельно.
            await jest.advanceTimersByTimeAsync(39);
            expect(executions.length).toBe(1);
            await jest.advanceTimersByTimeAsync(1);
            expect(executions.length).toBe(2);
            release();
            await Promise.all([run1, run2]);
            await bot.close();
        } finally {
            jest.useRealTimers();
        }
    });

    it('время синхронного разбора вычитается из срока ответа до ожидания очереди', async () => {
        jest.useFakeTimers();
        const { bot, executions, release } = makeBot('wait', { maxWait: 1000 });
        const adapter = bot.getAppContext().platforms.telegram as TelegramAdapter;
        const parse = adapter.setQueryData.bind(adapter);
        const duration = jest.spyOn(adapter, 'getResponseTimeout').mockReturnValue(200);
        const parseSpy = jest
            .spyOn(adapter, 'setQueryData')
            .mockImplementation((query, controller) => {
                const result = parse(query, controller);
                if (query.update_id === 2) {
                    // Сдвигаем время внутри синхронного разбора, не запуская таймеры.
                    jest.setSystemTime(Date.now() + 200);
                }
                return result;
            });
        const pending = [bot.run('telegram', groupUpdate(-1001, 42, 1))];
        try {
            await jest.advanceTimersByTimeAsync(0);
            expect(executions).toHaveLength(1);
            pending.push(bot.run('telegram', groupUpdate(-1001, 42, 2)));
            await jest.advanceTimersByTimeAsync(1);
            expect(executions).toHaveLength(2);
        } finally {
            release();
            await Promise.allSettled(pending);
            await bot.close();
            parseSpy.mockRestore();
            duration.mockRestore();
            jest.useRealTimers();
        }
    });

    it('serial: строгая очередь — второй запрос выполняется после первого', async () => {
        const { bot, executions, release } = makeBot('serial');
        const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
        await tick();
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
        await tick();
        // Второй запрос ждёт, а не выполняется параллельно.
        expect(executions.length).toBe(1);
        release();
        await run1;
        await run2;
        expect(executions.length).toBe(2);
        await bot.close();
    });

    it('опечатка в mode: предупреждение и режим wait, а не молчаливая подмена', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
            const { bot, executions, release, warnings } = makeBot('serail' as never, {
                maxWait: 40,
            });
            const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
            await jest.advanceTimersByTimeAsync(0);
            const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
            // Неизвестный режим заменён стандартным wait: после maxWait параллельно.
            await jest.advanceTimersByTimeAsync(40);
            expect(executions.length).toBe(2);
            expect(warnings.filter((text) => text.includes('turnConcurrency'))).toHaveLength(1);
            expect(warnings.some((text) => text.includes('"serail"'))).toBe(true);
            release();
            await Promise.all([run1, run2]);
            await bot.close();
        } finally {
            jest.useRealTimers();
        }
    });

    it('неверные maxWait и maxQueue: предупреждение и стандартные пределы', async () => {
        const { bot, executions, release, warnings } = makeBot('serial', {
            maxWait: Number.NaN,
            maxQueue: 1.9,
        });
        const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
        await tick();
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
        await tick();
        // Пределы заменены стандартными: serial ждёт, а не бросает запрос.
        expect(executions.length).toBe(1);
        expect(warnings.some((text) => text.includes('maxWait'))).toBe(true);
        expect(warnings.some((text) => text.includes('maxQueue'))).toBe(true);
        release();
        await Promise.all([run1, run2]);
        await bot.close();
    });

    it('конфигурация не объект: предупреждение и стандартные значения', async () => {
        const { bot, executions, release, warnings } = makeBotWithConfig('serial' as never);
        const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
        await tick();
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
        await tick();
        // Строку из JS/JSON-конфига прочитать нельзя: действует стандартный wait (10 с).
        expect(executions.length).toBe(1);
        expect(warnings.filter((text) => text.includes('turnConcurrency'))).toHaveLength(1);
        expect(warnings.some((text) => text.includes('"serial"'))).toBe(true);
        release();
        await Promise.all([run1, run2]);
        await bot.close();
    });

    it('serial: FIFO — порядок выполнения совпадает с порядком прихода', async () => {
        const { bot, answers, release } = makeBot('serial');
        const runs = [
            bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1))),
            bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 3))),
            bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 5))),
        ];
        await tick();
        release();
        await Promise.all(runs);
        expect(answers).toEqual(['готов 1', 'готов 3', 'готов 5']);
        await bot.close();
    });

    it('serial: ошибка первого запроса не блокирует следующие', async () => {
        const { bot } = makeBot('serial');
        const attempts: number[] = [];
        let releaseFailure!: () => void;
        const failureGate = new Promise<void>((resolve) => {
            releaseFailure = resolve;
        });
        let markStarted!: () => void;
        const firstStarted = new Promise<void>((resolve) => {
            markStarted = resolve;
        });
        bot.addCommand('падай', ['падай'], async (_text, ctx) => {
            const attempt = attempts.length + 1;
            attempts.push(attempt);
            if (attempt === 1) {
                markStarted();
                await failureGate;
                throw new Error('сбой handler');
            }
            ctx.text = 'после ошибки';
        });
        const sent: string[] = [];
        bot.getAppContext().httpClient = (async (_url, options) => {
            sent.push(String(options?.body ?? ''));
            return Response.json({ ok: true, result: { message_id: sent.length } });
        }) as typeof fetch;

        const run1 = bot.run(null, JSON.stringify(failUpdate()));
        await firstStarted;
        const run2 = bot.run(null, JSON.stringify(failUpdate()));
        await new Promise<void>((resolve) => setImmediate(resolve));
        releaseFailure();
        await Promise.all([run1, run2]);

        expect(attempts).toEqual([1, 2]);
        expect(sent).toHaveLength(2);
        expect(sent[0]).toContain('Не удалось выполнить команду');
        expect(sent[1]).toContain('после ошибки');
        await bot.close();
    });

    it('serial: переполнение maxQueue возвращает пустое подтверждение', async () => {
        const { bot, executions, release } = makeBot('serial', { maxQueue: 1 });
        const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
        await tick();
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
        await tick();
        // Третий запрос: очередь занята первым ожидающим — drop с телом 'ok'.
        const run3 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 3)));
        await expect(run3).resolves.toBe('ok');
        expect(executions.length).toBe(1);
        release();
        await run1;
        await run2;
        await bot.close();
    });

    it.each([false, true])(
        'serial: освободившееся место доступно новому запросу, отказ handler=%s',
        async (failFirst) => {
            const appContext = new Bot().getAppContext();
            appContext.setLogger(noopLogger);
            const queues = new UserQueues();
            const context: ITurnQueueContext = {
                platform: 'stub',
                sessionKey: 'conversation',
                mode: 'serial',
                maxWait: 10_000,
                maxQueue: 2,
                busyResponse: 'ok',
                appContext,
            };
            const starts: number[] = [];
            const releases = new Map<number, () => void>();
            const run = (id: number): Promise<unknown> =>
                queues.run(context, async (release) => {
                    starts.push(id);
                    try {
                        await new Promise<void>((resolve) => releases.set(id, resolve));
                        if (id === 1 && failFirst) {
                            throw new Error('отказ первого handler');
                        }
                        return 'ok';
                    } finally {
                        release();
                    }
                });
            const first = run(1).catch(() => 'failed');
            const second = run(2);
            const third = run(3);
            try {
                releases.get(1)!();
                await first;
                await new Promise<void>((resolve) => setImmediate(resolve));
                expect(starts).toEqual([1, 2]);
                const fourth = run(4);
                await expect(run(5)).resolves.toBe('ok');
                releases.get(2)!();
                await second;
                await new Promise<void>((resolve) => setImmediate(resolve));
                releases.get(3)!();
                await third;
                await new Promise<void>((resolve) => setImmediate(resolve));
                expect(starts).toEqual([1, 2, 3, 4]);
                releases.get(4)?.();
                await fourth;
            } finally {
                for (const release of releases.values()) {
                    release();
                }
            }
        },
    );

    it('drop: запрос не обрабатывается, пока разговор занят', async () => {
        const { bot, executions, release } = makeBot('drop');
        const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
        await tick();
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
        await expect(run2).resolves.toBe('ok');
        expect(executions.length).toBe(1);
        release();
        await run1;
        await bot.close();
    });

    it('latest: ожидающие запросы отменяются, выполняется самый свежий', async () => {
        const { bot, executions, release } = makeBot('latest');
        const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
        await tick();
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
        await tick();
        const run3 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 3)));
        await tick();
        expect(executions.length).toBe(1);
        release();
        // Отменённый запрос возвращает пустое подтверждение, когда доходит его очередь.
        await expect(run2).resolves.toBe('ok');
        await run1;
        await run3;
        // Выполнились первый и третий.
        expect(executions.length).toBe(2);
        await bot.close();
    });

    it('разные чаты одного пользователя выполняются параллельно', async () => {
        const { bot, executions, release } = makeBot('serial');
        const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
        await tick();
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1002, 42, 2)));
        await tick();
        // Другой разговор не ждёт занятый — ключ очереди раздельный.
        expect(executions.length).toBe(2);
        release();
        await Promise.all([run1, run2]);
        await bot.close();
    });
});

describe('UserQueues: latest и busy-ответ', () => {
    it('ошибка handler не блокирует последний turn, отменённый получает busy', async () => {
        const appContext = new Bot().getAppContext();
        appContext.setLogger(noopLogger);
        const queues = new UserQueues();
        const context: ITurnQueueContext = {
            platform: 'telegram',
            sessionKey: 'conversation',
            mode: 'latest',
            maxWait: 10_000,
            maxQueue: 32,
            busyResponse: 'busy',
            appContext,
        };
        let releaseFirst!: () => void;
        const gate = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        const executed: number[] = [];
        const first = queues
            .run(context, async (release) => {
                executed.push(1);
                try {
                    await gate;
                    throw new Error('отказ handler');
                } finally {
                    release();
                }
            })
            .catch((cause: unknown) => cause);
        let cancelledSettled = false;
        const cancelled = queues
            .run(context, async (release) => {
                executed.push(2);
                release();
                return 'ok';
            })
            .then((result) => {
                cancelledSettled = true;
                return result;
            });
        const last = queues.run(context, async (release) => {
            executed.push(3);
            release();
            return 'ok';
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(cancelledSettled).toBe(true);
        expect(executed).toEqual([1]);
        expect(await cancelled).toBe('busy');
        releaseFirst();
        expect(await first).toBeInstanceOf(Error);
        expect(await last).toBe('ok');
        expect(executed).toEqual([1, 3]);
        await queues.drain();
    });

    it('свободная запись переиспользуется без ожидания', async () => {
        let runs = 0;
        const appContext = new Bot().getAppContext();
        appContext.setLogger(noopLogger);
        const queues = new UserQueues();
        const context: ITurnQueueContext = {
            platform: 'stub',
            sessionKey: '7',
            mode: 'wait',
            maxWait: 10_000,
            maxQueue: 32,
            busyResponse: 'ok',
            appContext,
        };
        const task = async (release: () => void): Promise<'ok'> => {
            runs++;
            release();
            return 'ok';
        };
        const first = queues.run(context, task);
        // Быстрый путь: задача стартует синхронно, без постановки в очередь.
        expect(runs).toBe(1);
        await first;
        // Освобождённая запись обязана снова идти быстрым путём, а не через
        // wait/serial/latest: иначе задача стартовала бы только в микрозадаче.
        const second = queues.run(context, task);
        expect(runs).toBe(2);
        await second;
    });
});
