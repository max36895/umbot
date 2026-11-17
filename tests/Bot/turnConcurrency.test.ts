/**
 * Политики конкурентности turn'ов (A5): что происходит, когда предыдущий запрос
 * того же разговора ещё выполняется. Режимы: wait (совместимый дефолт), serial,
 * drop, latest. Голосовые платформы с ограниченным сроком ответа ждут не дольше
 * половины оставшегося времени в любом режиме.
 */
global.fetch = jest.fn();

import { BaseBotController, Bot, BotController } from '../../src';
import type { ITurnConcurrency } from '../../src';
import { TelegramAdapter } from '../../src/plugins';
import { UserQueues, TQueueRunner, IUserQueueEntry } from '../../src/core/utils/UserQueues';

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
}

function makeBot(
    mode: NonNullable<ITurnConcurrency['mode']>,
    extra: Pick<ITurnConcurrency, 'maxWait' | 'maxQueue'> = {},
): IMakeBotResult {
    const bot = new Bot();
    bot.setLogger(noopLogger);
    bot.setAppConfig({
        isLocalStorage: true,
        memorySession: { maxSize: 1000, ttl: 0 },
        turnConcurrency: { mode, ...extra },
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
    return { bot, executions, answers, release };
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
        const { bot, executions, release } = makeBot('wait', { maxWait: 40 });
        const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
        // Обработчик первого запроса уже ждёт задвижку.
        await new Promise((r) => setTimeout(r, 10));
        expect(executions.length).toBe(1);
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
        // maxWait=40: второй запрос не дожидается первого и выполняется параллельно.
        await new Promise((r) => setTimeout(r, 120));
        expect(executions.length).toBe(2);
        release();
        await Promise.all([run1, run2]);
        await bot.close();
    });

    it('serial: строгая очередь — второй запрос выполняется после первого', async () => {
        const { bot, executions, release } = makeBot('serial');
        const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
        await new Promise((r) => setTimeout(r, 10));
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
        await new Promise((r) => setTimeout(r, 40));
        // Второй запрос ждёт, а не выполняется параллельно.
        expect(executions.length).toBe(1);
        release();
        await run1;
        await run2;
        expect(executions.length).toBe(2);
        await bot.close();
    });

    it('serial: FIFO — порядок выполнения совпадает с порядком прихода', async () => {
        const { bot, answers, release } = makeBot('serial');
        const runs = [
            bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1))),
            bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 3))),
            bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 5))),
        ];
        await new Promise((r) => setTimeout(r, 30));
        release();
        await Promise.all(runs);
        expect(answers).toEqual(['готов 1', 'готов 3', 'готов 5']);
        await bot.close();
    });

    it('serial: ошибка первого запроса не блокирует следующие', async () => {
        const { bot } = makeBot('serial');
        bot.addCommand('падай', ['падай'], async () => {
            throw new Error('сбой handler');
        });
        const run1 = bot.run(null, JSON.stringify(failUpdate()));
        await new Promise((r) => setTimeout(r, 10));
        const run2 = bot.run(null, JSON.stringify(failUpdate()));
        await run2;
        await run1;
        await bot.close();
    });

    it('serial: переполнение maxQueue возвращает пустое подтверждение', async () => {
        const { bot, executions, release } = makeBot('serial', { maxQueue: 1 });
        const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
        await new Promise((r) => setTimeout(r, 10));
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
        await new Promise((r) => setTimeout(r, 10));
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
            const bot = new Bot();
            bot.setLogger(noopLogger);
            bot.setAppConfig({ turnConcurrency: { mode: 'serial', maxQueue: 2 } });
            const starts: number[] = [];
            const releases = new Map<number, () => void>();
            const runner: TQueueRunner = async (controller, _platform, _type, entry) => {
                const id = Number(controller.userId);
                starts.push(id);
                try {
                    await new Promise<void>((resolve) => releases.set(id, resolve));
                    if (id === 1 && failFirst) {
                        throw new Error('отказ первого handler');
                    }
                    return 'ok';
                } finally {
                    if (entry) {
                        entry.owner = null;
                    }
                }
            };
            const queues = new UserQueues(runner, bot.getAppContext());
            const platform = { platformName: 'stub' } as unknown as Parameters<TQueueRunner>[1];
            const run = (id: number): Promise<unknown> =>
                queues.run({ userId: id } as BotController, platform, 'stub', 'conversation');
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
                await bot.close();
            }
        },
    );

    it('drop: запрос не обрабатывается, пока разговор занят', async () => {
        const { bot, executions, release } = makeBot('drop');
        const run1 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 1)));
        await new Promise((r) => setTimeout(r, 10));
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
        await new Promise((r) => setTimeout(r, 10));
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 2)));
        await new Promise((r) => setTimeout(r, 10));
        const run3 = bot.run(null, JSON.stringify(groupUpdate(-1001, 42, 3)));
        await new Promise((r) => setTimeout(r, 10));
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
        await new Promise((r) => setTimeout(r, 10));
        const run2 = bot.run(null, JSON.stringify(groupUpdate(-1002, 42, 2)));
        await new Promise((r) => setTimeout(r, 20));
        // Другой разговор не ждёт занятый — ключ очереди раздельный.
        expect(executions.length).toBe(2);
        release();
        await Promise.all([run1, run2]);
        await bot.close();
    });
});

describe('UserQueues: отказы в latest-очереди', () => {
    it.each(['handler', 'busy-response'] as const)(
        'ошибка %s не блокирует последний turn',
        async (failure) => {
            const appContext = new Bot().getAppContext();
            appContext.setLogger(noopLogger);
            appContext.appConfig.turnConcurrency = { mode: 'latest' };
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            const executed: number[] = [];
            const error = new Error(failure);
            const runner: TQueueRunner = async (controller, _adapter, _type, entry) => {
                executed.push(Number(controller.userId));
                try {
                    if (controller.userId === 1) {
                        await gate;
                        if (failure === 'handler') {
                            throw error;
                        }
                    }
                    return 'ok';
                } finally {
                    if (entry) {
                        entry.owner = null;
                    }
                }
            };
            const adapter = {
                platformName: 'stub',
                getBusyResponse: (): string => {
                    if (failure === 'busy-response') {
                        throw error;
                    }
                    return 'ok';
                },
            } as unknown as Parameters<TQueueRunner>[1];
            const queues = new UserQueues(runner, appContext);
            const controller = (id: number): BotController => {
                const value = new BaseBotController(appContext);
                value.userId = id;
                return value;
            };
            const first = queues
                .run(controller(1), adapter, 'telegram', 'conversation')
                .catch((cause: unknown) => cause);
            let cancelledSettled = false;
            const cancelled = queues
                .run(controller(2), adapter, 'telegram', 'conversation')
                .catch((cause: unknown) => cause)
                .then((result) => {
                    cancelledSettled = true;
                    return result;
                });
            const last = queues.run(controller(3), adapter, 'telegram', 'conversation');
            try {
                await new Promise<void>((resolve) => setImmediate(resolve));
                expect(cancelledSettled).toBe(true);
                expect(executed).toEqual([1]);
            } finally {
                release();
                await queues.drain();
            }
            expect(await cancelled).toBe(failure === 'busy-response' ? error : 'ok');
            expect(await first).toBe(failure === 'handler' ? error : 'ok');
            expect(await last).toBe('ok');
            expect(executed).toEqual([1, 3]);
        },
    );
});

describe('UserQueues: голосовая платформа с ограниченным сроком ответа', () => {
    it('строгие режимы не применяются: запрос ждёт половину оставшегося времени', async () => {
        const executed: number[] = [];
        const runner: TQueueRunner = async (controller) => {
            executed.push(controller.userId as number);
            return 'ok';
        };
        const appContext = new Bot().getAppContext();
        appContext.setLogger(noopLogger);
        appContext.appConfig.turnConcurrency = { mode: 'drop' };
        const queues = new UserQueues(runner, appContext);
        const stubPlatform = {
            getResponseTimeout: (): number | null => 3000,
            getProcessingTime: (): number => 0,
            platformName: 'stub',
        } as unknown as Parameters<TQueueRunner>[1];
        const controller = { userId: 42 } as unknown as BotController;
        const first = queues.run(controller, stubPlatform, 'stub', '42');
        const second = queues.run(controller, stubPlatform, 'stub', '42');
        // drop не сработал: голосовая платформа — запрос встал в очередь 'wait'.
        expect(executed.length).toBe(1);
        await first;
        await second;
        expect(executed.length).toBe(2);
    });

    it('свободная запись переиспользуется без ожидания', async () => {
        let runs = 0;
        const runner: TQueueRunner = async (
            _controller: BotController,
            _platform: Parameters<TQueueRunner>[1],
            _appType: string,
            entry: IUserQueueEntry | null,
        ) => {
            runs++;
            if (entry) {
                entry.owner = null;
            }
            return 'ok';
        };
        const appContext = new Bot().getAppContext();
        appContext.setLogger(noopLogger);
        const queues = new UserQueues(runner, appContext);
        const stubPlatform = { platformName: 'stub' } as unknown as Parameters<TQueueRunner>[1];
        const controller = { userId: 7 } as unknown as BotController;
        await queues.run(controller, stubPlatform, 'stub', '7');
        await queues.run(controller, stubPlatform, 'stub', '7');
        expect(runs).toBe(2);
    });
});
