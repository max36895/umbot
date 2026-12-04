/**
 * Жизненный цикл плагинов: `close()` дожидается асинхронного `destroy()` —
 * transport должен успеть закрыть соединения и сохранить позицию до завершения
 * приложения. Ошибка `destroy()` логируется, но не отменяет очистку остальных
 * плагинов и закрытие БД.
 */
import { Bot, type AppContext } from '../../src';
import type { IPlugin, IPluginFn } from '../../src/core/interfaces/IBot';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Плагин с управляемым `destroy`: задержка, фиксация вызова, опциональный отказ. */
const makePlugin = (name: string, events: string[], delayMs = 0, fail = false): IPlugin => ({
    init: (): void => {},
    destroy: async (): Promise<void> => {
        if (delayMs > 0) {
            await wait(delayMs);
        }
        if (fail) {
            throw new Error(`${name} destroy failed`);
        }
        events.push(name);
    },
});

describe('Bot: await destroy плагинов в close()', () => {
    let bot: Bot;

    beforeEach(() => {
        bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    });

    afterEach(async () => {
        // close() идемпотентен: повторный вызов после теста ничего не разрушает повторно.
        await bot.close();
    });

    it('close дожидается асинхронного destroy объектного плагина', async () => {
        let destroyed = false;
        bot.use({
            init: () => {},
            destroy: async () => {
                await wait(50);
                destroyed = true;
            },
        });

        await bot.close();

        expect(destroyed).toBe(true);
    });

    it('close дожидается асинхронной очистки функционального плагина', async () => {
        let cleaned = false;
        const fnPlugin: IPluginFn = Object.assign(
            () => async () => {
                await wait(40);
                cleaned = true;
            },
            { isPlugin: true },
        );
        bot.use(fnPlugin);

        await bot.close();

        expect(cleaned).toBe(true);
    });

    it('отклонённый destroy логируется, close завершается, остальные плагины и БД закрываются', async () => {
        const errors: string[] = [];
        bot.setLogger({
            log: () => {},
            warn: () => {},
            error: (message: unknown) => {
                errors.push(String(message));
            },
        });
        const events: string[] = [];
        bot.use(makePlugin('bad', events, 0, true));
        bot.use(makePlugin('good', events));
        let dbClosed = false;
        bot.use({
            init: (appContext: AppContext) => {
                appContext.database.adapter = {
                    init: () => {},
                    destroy: async () => {
                        dbClosed = true;
                    },
                } as never;
                // Соединение установлено — только тогда AppContext.close() закрывает БД.
                appContext.database.isSendConnect = true;
            },
            destroy: (): void => {},
        });

        await expect(bot.close()).resolves.toBeUndefined();

        // Ошибка первого destroy не должна прервать очистку остальных и закрытие БД.
        expect(events).toEqual(['good']);
        expect(dbClosed).toBe(true);
        expect(errors.some((message) => message.includes('при уничтожении адаптера'))).toBe(true);
    });

    it('повторный close не вызывает destroy второй раз', async () => {
        let count = 0;
        bot.use({
            init: () => {},
            destroy: async () => {
                count++;
            },
        });

        await bot.close();
        await bot.close();

        expect(count).toBe(1);
    });

    it('destroy, запущенный явным clearUse, дожидается в последующем close', async () => {
        let destroyed = false;
        bot.use({
            init: () => {},
            destroy: async () => {
                await wait(40);
                destroyed = true;
            },
        });

        bot.clearUse();
        // Промис destroy ещё не завершён — очистка началась, но не закончилась.
        await bot.close();

        expect(destroyed).toBe(true);
    });

    it('destroy вызывается после того, как сервер перестал принимать соединения', async () => {
        const server = bot.start('localhost', 0);
        await new Promise<void>((resolve) => {
            server.on('listening', resolve);
            server.on('error', resolve);
        });
        let serverStopped = false;
        bot.use({
            init: () => {},
            destroy: async () => {
                serverStopped = !server.listening;
            },
        });

        await bot.close();

        expect(serverStopped).toBe(true);
    });

    it('синхронный destroy (void) не ломает close', async () => {
        const events: string[] = [];
        bot.use(makePlugin('sync', events));
        bot.use(makePlugin('async', events, 20));

        await bot.close();

        expect(events).toEqual(['sync', 'async']);
    });

    it.each([null, undefined, 'отказ очистки'])(
        'синхронный throw %p не прерывает очистку',
        async (reason) => {
            const errors: string[] = [];
            bot.setLogger({
                log: () => {},
                warn: () => {},
                error: (message) => errors.push(String(message)),
            });
            const events: string[] = [];
            bot.use({
                init: () => {},
                destroy: () => {
                    throw reason;
                },
            });
            bot.use(makePlugin('good', events));
            await expect(bot.close()).resolves.toBeUndefined();
            expect(events).toEqual(['good']);
            expect(errors).toHaveLength(1);
            expect(errors[0]).toContain(String(reason));
        },
    );

    it.each([null, undefined, 'отказ очистки'])(
        'reject %p не создаёт необработанное отклонение',
        async (reason) => {
            const errors: string[] = [];
            bot.setLogger({
                log: () => {},
                warn: () => {},
                error: (message) => errors.push(String(message)),
            });
            const events: string[] = [];
            bot.use({ init: () => {}, destroy: () => Promise.reject(reason) });
            bot.use(makePlugin('good', events));
            await expect(bot.close()).resolves.toBeUndefined();
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(events).toEqual(['good']);
            expect(errors).toHaveLength(1);
            expect(errors[0]).toContain(String(reason));
        },
    );

    it('синхронный бросок destroy логируется и не отменяет очистку остальных плагинов', async () => {
        const errors: string[] = [];
        bot.setLogger({
            log: () => {},
            warn: () => {},
            error: (message: unknown) => {
                errors.push(String(message));
            },
        });
        const events: string[] = [];
        bot.use({
            init: (): void => {},
            destroy: (): void => {
                throw new Error('sync throw');
            },
        });
        bot.use(makePlugin('good', events));

        await expect(bot.close()).resolves.toBeUndefined();

        expect(events).toEqual(['good']);
        expect(errors.some((message) => message.includes('при уничтожении адаптера'))).toBe(true);
    });
});
