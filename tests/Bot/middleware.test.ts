import { Bot } from '../../src';
import { BotController } from '../../src/controller';
import { T_ALISA, AlisaAdapter, FileAdapter } from '../../src/plugins';
import { IAlisaWebhookResponse } from '../../src/plugins/platforms/Alisa/interfaces/IAlisaPlatform';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

function getContent(query: string, count = 0): string {
    return JSON.stringify({
        meta: {
            locale: 'ru-Ru',
            timezone: 'UTC',
            client_id: 'yandex.searchplugin_local',
            interfaces: {
                payments: null,
                account_linking: null,
                screen: true,
            },
        },
        session: {
            message_id: count,
            session_id: 'local',
            skill_id: 'local_test',
            user_id: 'test',
            new: count === 0,
        },
        request: {
            command: query.toLowerCase(),
            original_utterance: query,
            nlu: {},
            type: 'SimpleUtterance',
        },
        state: {
            session: {},
        },
        version: '1.0',
    });
}

describe('Middleware', () => {
    let bot: Bot;

    beforeAll(() => {
        bot = new Bot();
        // Дефолтные пути записи (json/, logs/) указывают в cwd — в корень
        // репозитория. Перенаправляем в тестовую папку (tests/.tmp) —
        // артефакты в репо не попадают, а путь при отладке известен.
        bot.setAppConfig({
            json: createTestDir('middleware'),
        });
        bot.setLogger({
            error: () => {},
            warn: () => {},
        });
        bot.use(new AlisaAdapter());
        bot.use(new FileAdapter());
    });
    beforeEach(() => {
        bot.use(new AlisaAdapter());
    });
    afterEach(() => {
        bot.clearSteps();
        bot.clearCommands();
        bot.clearUse();
    });
    afterAll(async () => {
        // close() флашит таблицы FileAdapter в json/: без await removeTestDir
        // удалит папку раньше, чем асинхронная запись пересоздаст её с файлами.
        await bot.close();
        await removeTestDir(bot.getAppContext().appConfig.json);
    });

    it('should call global middleware', async () => {
        const spy = jest.fn();
        bot.use(async (_, next) => {
            spy();
            await next();
        });

        bot.setContent(getContent('test'));
        await bot.run();

        expect(spy).toHaveBeenCalled();
    });

    it('should call platform-specific middleware', async () => {
        const spy = jest.fn();
        bot.use(T_ALISA, async (_, next) => {
            spy();
            await next();
        });

        bot.setContent(getContent('test'));
        await bot.run();

        expect(spy).toHaveBeenCalled();
    });

    it('should not call middleware for other platforms', async () => {
        const spy = jest.fn();
        bot.use('telegram', spy);

        bot.setContent(getContent('test'));
        await bot.run();

        expect(spy).not.toHaveBeenCalled();
    });

    it('should skip BotController.action() if next() is not called', async () => {
        const actionSpy = jest.fn();
        bot.initBotController(
            class extends BotController {
                action(): void {
                    actionSpy();
                }
            },
        );
        bot.use((ctx, _) => {
            ctx.text = 'Прервано middleware';
            ctx.isEnd = true;
            // next() не вызывается
        });

        bot.setContent(getContent('test'));
        const result = (await bot.run()) as IAlisaWebhookResponse;

        // action() не выполняется — middleware прервал цепочку
        expect(actionSpy).not.toHaveBeenCalled();
        // Текст, выставленный middleware, доставляется пользователю через адаптер платформы
        expect(result.response?.text).toBe('Прервано middleware');
    });

    it('should execute middlewares in order', async () => {
        const order: number[] = [];
        bot.use(async (_, next) => {
            order.push(1);
            await next();
            order.push(4);
        });
        bot.use(T_ALISA, async (_, next) => {
            order.push(2);
            await next();
            order.push(3);
        });

        bot.setContent(getContent('test'));
        await bot.run();
        expect(order).toEqual([1, 4, 2, 3]);
    });

    it('should await a sync middleware that returns next() together with the whole chain', async () => {
        const order: string[] = [];
        bot.use((_, next) => {
            order.push('sync global');
            return next();
        });
        bot.use(async (_, next) => {
            order.push('async global');
            await next();
            order.push('async global done');
        });
        bot.use(T_ALISA, (_, next) => {
            order.push('sync platform');
            // Конец цепочки тоже отдаёт промис: контракт MiddlewareNext всегда промис.
            const end = next();
            expect(end).toBeInstanceOf(Promise);
            return end;
        });
        bot.initBotController(
            class extends BotController {
                action(): void {
                    order.push('action');
                }
            },
        );

        bot.setContent(getContent('test'));
        await bot.run();

        expect(order).toEqual([
            'sync global',
            'async global',
            'async global done',
            'sync platform',
            'action',
        ]);
    });

    it('should log a sync throw of a middleware and still build the response', async () => {
        const errorSpy = jest.fn();
        bot.setLogger({ error: errorSpy, warn: () => {} });
        const actionSpy = jest.fn();
        bot.initBotController(
            class extends BotController {
                action(): void {
                    actionSpy();
                }
            },
        );
        bot.use(() => {
            throw new Error('sync boom');
        });

        bot.setContent(getContent('test'));
        const result = (await bot.run()) as IAlisaWebhookResponse;

        expect(actionSpy).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('Произошла ошибка при обработке middleware'),
            expect.anything(),
        );
        expect(result).toHaveProperty('response');
    });

    it('should return a promise from next() at the end of the chain and reject on a sync throw', async () => {
        const errorSpy = jest.fn();
        bot.setLogger({ error: errorSpy, warn: () => {} });
        const actionSpy = jest.fn();
        bot.initBotController(
            class extends BotController {
                action(): void {
                    actionSpy();
                }
            },
        );
        const order: string[] = [];
        const caught: unknown[] = [];
        bot.use(async (_, next) => {
            await next().then(() => order.push('chain end'));
        });
        // Ошибка следующего middleware обрабатывается здесь, а не ядром.
        bot.use((_, next) =>
            next().catch((error: unknown) => {
                caught.push(error);
            }),
        );
        bot.use(() => {
            throw new Error('downstream boom');
        });

        bot.setContent(getContent('test'));
        await bot.run();

        expect(caught).toEqual([expect.objectContaining({ message: 'downstream boom' })]);
        expect(order).toEqual(['chain end']);
        expect(actionSpy).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
    });
});
