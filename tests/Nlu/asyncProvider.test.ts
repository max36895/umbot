import { Bot, IBaseEntities, INlu } from '../../src';
import { T_ALISA, AlisaAdapter } from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

/**
 * `plugins.nlu` может вернуть Promise. Проверяем, что синхронный путь не
 * меняется, асинхронный ожидается до middleware/команд, а таймаут, abort и
 * ошибка оставляют платформенный NLU и не прерывают запрос.
 */
function getContent(
    query: string,
    nlu: Record<string, unknown> = { intents: { platform_intent: {} } },
): string {
    return JSON.stringify({
        meta: {
            locale: 'ru-Ru',
            timezone: 'UTC',
            client_id: 'yandex.searchplugin_local',
            interfaces: { payments: null, account_linking: null, screen: true },
        },
        session: {
            message_id: 1,
            session_id: 'local',
            skill_id: 'local_test',
            user_id: 'test',
            new: true,
        },
        request: {
            command: query.toLowerCase(),
            original_utterance: query,
            nlu,
            type: 'SimpleUtterance',
        },
        state: { session: {} },
        version: '1.0',
    });
}

describe('асинхронный NLU-провайдер', () => {
    let bot: Bot;
    let tempDir: string;
    let logError: jest.Mock;

    beforeEach(() => {
        tempDir = createTestDir('nluAsync');
        logError = jest.fn();
        bot = new Bot();
        bot.setAppConfig({ isLocalStorage: true, json: tempDir });
        bot.setLogger({ error: logError, warn: () => {}, log: () => {} });
        bot.use(new AlisaAdapter());
    });

    afterEach(async () => {
        await bot.close();
        await removeTestDir(tempDir);
    });

    it('синхронный провайдер работает как раньше и получает контекст сигнала', async () => {
        const calls: unknown[][] = [];
        bot.getAppContext().plugins.nlu = (...args): INlu | Promise<INlu> => {
            calls.push(args);
            return { ...(args[1] as INlu), entities: [{ type: 'provider', value: 'ok' }] };
        };
        let seen: INlu | undefined;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            seen = ctx.nlu.getNluValue();
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(calls).toHaveLength(1);
        expect(calls[0]).toHaveLength(5);
        expect(calls[0]?.[0]).toBe('привет');
        expect(calls[0]?.[2]).toBe('alisa');
        expect(calls[0]?.[4]).toEqual({ signal: expect.any(AbortSignal) });
        expect(seen?.intents).toEqual({ platform_intent: {} });
        expect(seen?.entities).toEqual([{ type: 'provider', value: 'ok' }]);
    });

    it('объектная форма getData тоже получает контекст', async () => {
        const getData = jest.fn((...args: unknown[]) => ({
            ...(args[1] as INlu),
            entities: [{ type: 'object', value: 'ok' }],
        }));
        bot.getAppContext().plugins.nlu = { getData };
        let seen: INlu | undefined;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            seen = ctx.nlu.getNluValue();
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(getData).toHaveBeenCalledTimes(1);
        expect(getData.mock.calls[0]).toHaveLength(5);
        expect(seen?.entities).toEqual([{ type: 'object', value: 'ok' }]);
    });

    it('асинхронный провайдер завершается до middleware и команды', async () => {
        const events: string[] = [];
        bot.getAppContext().plugins.nlu = async (...args): Promise<INlu> => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            events.push('nlu');
            return { ...(args[1] as INlu), entities: [{ type: 'async', value: 'ok' }] };
        };
        bot.use(async (ctx, next) => {
            const entities = ctx.nlu.getNluValue().entities as IBaseEntities[] | undefined;
            events.push(`middleware:${entities?.[0]?.type ?? 'none'}`);
            await next();
        });
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            const entities = ctx.nlu.getNluValue().entities as IBaseEntities[] | undefined;
            events.push(`command:${entities?.[0]?.type ?? 'none'}`);
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(events).toEqual(['nlu', 'middleware:async', 'command:async']);
    });

    it('по таймауту отменяет signal и сохраняет платформенный NLU', async () => {
        let signal: AbortSignal | undefined;
        bot.setAppConfig({ nluTimeoutMs: 20 });
        bot.getAppContext().plugins.nlu = (
            _text,
            _platformNlu,
            _platform,
            _request,
            context,
        ): INlu | Promise<INlu> => {
            signal = context.signal;
            return new Promise<INlu>((): void => {
                // Провайдер никогда не ответит: turn должен завершиться по таймауту.
            });
        };
        let seen: INlu | undefined;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            seen = ctx.nlu.getNluValue();
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(signal?.aborted).toBe(true);
        expect(seen?.intents).toEqual({ platform_intent: {} });
        expect(seen?.entities).toBeUndefined();
        expect(logError).toHaveBeenCalledTimes(1);
        expect(String(logError.mock.calls[0]?.[0])).toContain('не ответил за 20 мс');
    });

    it('возвращает отменённый signal, если провайдер запросил его после таймаута', async () => {
        bot.setAppConfig({ nluTimeoutMs: 20 });
        let release!: () => void;
        const preparation = new Promise<void>((resolve) => {
            release = resolve;
        });
        let aborted: boolean | undefined;
        let pending: Promise<INlu> | undefined;
        bot.getAppContext().plugins.nlu = (
            _text,
            _nlu,
            _platform,
            _request,
            context,
        ): Promise<INlu> => {
            pending = preparation.then(() => {
                aborted = context.signal.aborted;
                return {};
            });
            return pending;
        };

        await bot.run(T_ALISA, getContent('привет'));
        release();
        await pending;
        expect(aborted).toBe(true);
    });

    it('сбой логгера при таймауте не роняет процесс и не подвешивает turn', async () => {
        bot.setAppConfig({ nluTimeoutMs: 20 });
        bot.setLogger({
            error: () => {
                throw new Error('logger down');
            },
            warn: () => {},
            log: () => {},
        });
        bot.getAppContext().plugins.nlu = (): INlu | Promise<INlu> =>
            new Promise<INlu>((): void => {
                // Провайдер никогда не ответит: ошибка логгера не должна
                // оставить turn в ожидании NLU.
            });
        const command = jest.fn();
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            command();
            ctx.text = 'Ответ';
        });

        const response = (await bot.run(T_ALISA, getContent('привет'))) as {
            response?: { text?: string };
        };
        expect(response.response?.text).toBe('Ответ');

        expect(command).toHaveBeenCalledTimes(1);
    });

    it('сбой логгера при ошибке провайдера не прерывает turn', async () => {
        bot.setLogger({
            error: () => {
                throw new Error('logger down');
            },
            warn: () => {},
            log: () => {},
        });
        bot.getAppContext().plugins.nlu = async (): Promise<INlu> => {
            throw new Error('nlu down');
        };
        const command = jest.fn();
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            command();
            ctx.text = 'Ответ';
        });

        const response = (await bot.run(T_ALISA, getContent('привет'))) as {
            response?: { text?: string };
        };
        expect(response.response?.text).toBe('Ответ');

        expect(command).toHaveBeenCalledTimes(1);
    });

    it('ошибка провайдера не прерывает запрос и сохраняет платформенный NLU', async () => {
        bot.getAppContext().plugins.nlu = async (): Promise<INlu> => {
            throw new Error('nlu down');
        };
        let seen: INlu | undefined;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            seen = ctx.nlu.getNluValue();
            ctx.text = 'Ответ';
        });

        const response = (await bot.run(T_ALISA, getContent('привет'))) as {
            response?: { text?: string };
        };
        expect(response.response?.text).toBe('Ответ');

        expect(seen?.intents).toEqual({ platform_intent: {} });
        expect(logError).toHaveBeenCalledTimes(1);
        expect(String(logError.mock.calls[0]?.[0])).toContain('nlu down');
    });

    it('не применяет async-результат не-INlu', async () => {
        bot.getAppContext().plugins.nlu = async (): Promise<INlu> => null as unknown as INlu;
        let seen: INlu | undefined;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            seen = ctx.nlu.getNluValue();
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(seen?.intents).toEqual({ platform_intent: {} });
        expect(logError).toHaveBeenCalledTimes(1);
    });

    it('не применяет sync-результат не-INlu', async () => {
        // Синхронная ветка валидируется так же, как асинхронная: мусор вместо
        // INlu не должен попадать в контроллер и ломать поиск команд.
        bot.getAppContext().plugins.nlu = (): INlu => 'мусор' as unknown as INlu;
        let seen: INlu | undefined;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            seen = ctx.nlu.getNluValue();
            ctx.text = 'Ответ';
        });

        const response = (await bot.run(T_ALISA, getContent('привет'))) as {
            response?: { text?: string };
        };
        expect(response.response?.text).toBe('Ответ');

        expect(seen?.intents).toEqual({ platform_intent: {} });
        expect(logError).toHaveBeenCalledTimes(1);
    });

    it('синхронный бросок провайдера тоже не прерывает запрос', async () => {
        bot.getAppContext().plugins.nlu = (): INlu => {
            throw new Error('sync nlu');
        };
        let seen: INlu | undefined;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            seen = ctx.nlu.getNluValue();
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(seen?.intents).toEqual({ platform_intent: {} });
        expect(logError).toHaveBeenCalledTimes(1);
    });

    it('nluTimeoutMs: 0 отключает таймаут', async () => {
        bot.setAppConfig({ nluTimeoutMs: 0 });
        bot.getAppContext().plugins.nlu = async (...args): Promise<INlu> => {
            await new Promise((resolve) => setTimeout(resolve, 30));
            return { ...(args[1] as INlu), entities: [{ type: 'late', value: 'ok' }] };
        };
        let seen: INlu | undefined;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            seen = ctx.nlu.getNluValue();
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(seen?.entities).toEqual([{ type: 'late', value: 'ok' }]);
    });

    it('nluTimeoutMs больше предела таймера Node не обрывает NLU через 1 мс', async () => {
        bot.setAppConfig({ nluTimeoutMs: 3_000_000_000 });
        bot.getAppContext().plugins.nlu = async (...args): Promise<INlu> => {
            await new Promise((resolve) => setTimeout(resolve, 30));
            return { ...(args[1] as INlu), entities: [{ type: 'late', value: 'ok' }] };
        };
        let seen: INlu | undefined;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            seen = ctx.nlu.getNluValue();
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(seen?.entities).toEqual([{ type: 'late', value: 'ok' }]);
        expect(logError).not.toHaveBeenCalled();
    });

    it('повторные ошибки NLU не заливают лог', async () => {
        bot.getAppContext().plugins.nlu = (): Promise<INlu> =>
            Promise.reject(new Error('nlu down'));
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });

        const now = jest.spyOn(Date, 'now');
        now.mockReturnValue(1_000);
        await bot.run(T_ALISA, getContent('привет'));
        now.mockReturnValue(2_000);
        await bot.run(T_ALISA, getContent('привет'));
        expect(logError).toHaveBeenCalledTimes(1);

        now.mockReturnValue(70_000);
        await bot.run(T_ALISA, getContent('привет'));
        expect(logError).toHaveBeenCalledTimes(2);
        expect(String(logError.mock.calls[1]?.[0])).toContain('подавлено аналогичных сообщений: 1');
        now.mockRestore();
    });

    it('без plugins.nlu запрос обрабатывается без NLU-провайдера', async () => {
        let seen: INlu | undefined;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            seen = ctx.nlu.getNluValue();
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(seen?.intents).toEqual({ platform_intent: {} });
        expect(logError).not.toHaveBeenCalled();
    });
});
