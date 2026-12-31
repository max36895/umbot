import { inspect } from 'node:util';
import { Bot, BotController, UsersData } from '../../src';
import {
    T_ALISA,
    TelegramAdapter,
    AlisaAdapter,
    FileAdapter,
    type IAlisaWebhookResponse,
} from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

/**
 * хуки вокруг turn. Проверяем порядок стадий, исходы skipped/error,
 * изоляцию ошибок хуков и отписку. Настоящий сетевой ввод не используется:
 * AlisaAdapter разбирает локальный JSON, isLocalStorage не требует БД.
 */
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

/** Контроллер, падающий до обработки: проверяет error-ветку стадий turn. */
class ThrowingController extends BotController {
    public run(): void {
        throw new Error('handler boom');
    }

    public action(): void {
        // Логика не выполняется: run() бросает исключение раньше.
    }
}

/** Адаптер с синхронным throw из getContent: контракт допускает и такой отказ. */
class FailingContentAdapter extends AlisaAdapter {
    public getContent(): Promise<IAlisaWebhookResponse> {
        throw new Error('content boom');
    }
}

describe('хуки вокруг turn', () => {
    let bot: Bot;
    let tempDir: string;

    beforeEach(() => {
        tempDir = createTestDir('turnHooks');
        bot = new Bot();
        bot.setAppConfig({ isLocalStorage: true, json: tempDir });
        bot.setLogger({ error: jest.fn(), warn: jest.fn(), log: jest.fn() });
        bot.use(new AlisaAdapter());
    });

    afterEach(async () => {
        await bot.close();
        await removeTestDir(tempDir);
    });

    it.each(['broken_PRIVATE_DATA', 'null', '[]'])(
        'не затирает повреждённые userData (%s)',
        async (data) => {
            const db = new FileAdapter();
            const error = jest.fn();
            bot.setLogger({ error, warn: jest.fn(), log: jest.fn() });
            bot.setAppConfig({ json: tempDir, isLocalStorage: false });
            bot.use(db);
            await bot.connect();
            jest.spyOn(db, 'select').mockResolvedValue({
                status: true,
                data: { data, meta: '{PRIVATE_META' },
            });
            const update = jest.spyOn(db, 'update').mockResolvedValue(true);
            const insert = jest.spyOn(db, 'insert').mockResolvedValue(true);
            bot.addCommand('hello', ['привет'], (_, ctx) => {
                ctx.text = 'Ответ';
            });
            await bot.run(T_ALISA, getContent('привет'));
            expect(update).not.toHaveBeenCalled();
            expect(insert).not.toHaveBeenCalled();
            expect(inspect(error.mock.calls, { depth: 8 })).not.toContain('PRIVATE');
        },
    );

    it.each(['throw', 'false', 'insert'])(
        'сбой записи %s после отправки не повторяет вебхук',
        async (failure) => {
            const db = new FileAdapter();
            bot.setAppConfig({ json: tempDir, isLocalStorage: false });
            bot.use(new TelegramAdapter('1:x')).use(db);
            await bot.connect();
            if (failure === 'insert') {
                jest.spyOn(db, 'insert').mockResolvedValue(false);
            } else {
                jest.spyOn(db, 'select').mockResolvedValue({
                    status: true,
                    data: { userId: '42', platform: 'telegram', data: '{}' },
                });
                const update = jest.spyOn(db, 'update');
                if (failure === 'throw') {
                    update.mockRejectedValue(new Error('db-failed'));
                } else {
                    update.mockResolvedValue(false);
                }
            }
            const send = jest.fn(
                async () => new Response(JSON.stringify({ ok: true, result: { message_id: 12 } })),
            );
            bot.getAppContext().httpClient = send;
            const outcomes: string[] = [];
            bot.onTurn({
                afterSave: (ctx) => {
                    outcomes.push(ctx.outcome);
                },
            });
            bot.addCommand('hello', ['hello'], (_, ctx) => {
                ctx.text = 'ok';
            });
            const body = JSON.stringify({
                update_id: 4,
                message: {
                    message_id: 4,
                    chat: { id: 42, type: 'private' },
                    from: { id: 42, first_name: 'Test' },
                    text: 'hello',
                },
            });
            for (let i = 0; i < 2; i++) {
                expect((await bot.webhookEvent(body, {})).statusCode).toBe(200);
            }
            expect(send).toHaveBeenCalledTimes(1);
            expect(outcomes).toEqual(['error']);
        },
    );

    it('вызывает стадии в порядке beforeTurn → afterHandler → afterResponse → afterSave', async () => {
        const events: string[] = [];
        const contexts: Record<string, unknown>[] = [];

        bot.onTurn({
            beforeTurn: (ctx) => {
                events.push('beforeTurn');
                contexts.push({
                    stage: ctx.stage,
                    platform: ctx.platform,
                    key: ctx.conversationKey,
                });
            },
            afterHandler: (ctx) => {
                events.push(`afterHandler:${ctx.outcome}`);
            },
            afterResponse: (ctx) => {
                events.push(
                    `afterResponse:${ctx.outcome}:${ctx.content === null ? 'null' : 'content'}`,
                );
            },
            afterSave: (ctx) => {
                events.push(`afterSave:${ctx.outcome}`);
            },
        });
        bot.use(async (_, next) => {
            events.push('middleware:before');
            await next();
            events.push('middleware:after');
        });
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            events.push('handler');
            ctx.text = 'Ответ';
        });

        const result = await bot.run(T_ALISA, getContent('привет'));

        expect(events).toEqual([
            'beforeTurn',
            'middleware:before',
            'middleware:after',
            'handler',
            'afterHandler:ok',
            'afterResponse:ok:content',
            'afterSave:ok',
        ]);
        expect(contexts[0]).toEqual({
            stage: 'beforeTurn',
            platform: 'alisa',
            key: 'test',
        });
        expect(result).toMatchObject({ response: { text: 'Ответ' } });
    });

    it('передаёт контроллер и durationMs в контекст', async () => {
        const seen: { controller: BotController; durationMs: number }[] = [];
        bot.onTurn({
            afterHandler: (ctx) => {
                seen.push({ controller: ctx.controller, durationMs: ctx.durationMs });
            },
        });
        bot.addCommand('hello', ['привет'], async (_, ctx) => {
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(seen).toHaveLength(1);
        expect(seen[0]?.controller.text).toBe('Ответ');
        expect(seen[0]?.durationMs).toBeGreaterThan(0);
    });

    it('после middleware без next() ставит outcome=skipped и всё равно формирует ответ', async () => {
        const outcomes: string[] = [];
        bot.onTurn({
            afterHandler: (ctx) => {
                outcomes.push(`handler:${ctx.outcome}`);
            },
            afterResponse: (ctx) => {
                outcomes.push(`response:${ctx.outcome}`);
            },
            afterSave: (ctx) => {
                outcomes.push(`save:${ctx.outcome}`);
            },
        });
        bot.use((ctx) => {
            ctx.text = 'Ответ middleware';
            ctx.isEnd = true;
        });
        const handler = jest.fn();
        bot.addCommand('hello', ['привет'], handler);

        await bot.run(T_ALISA, getContent('привет'));

        expect(handler).not.toHaveBeenCalled();
        expect(outcomes).toEqual(['handler:skipped', 'response:ok', 'save:skipped']);
    });

    it('при исключении handler вызывает afterHandler/afterSave с outcome=error', async () => {
        const outcomes: string[] = [];
        bot.onTurn({
            afterHandler: (ctx) => {
                outcomes.push(`handler:${ctx.outcome}`);
                expect(ctx.error).toBeInstanceOf(Error);
            },
            afterResponse: () => {
                outcomes.push('response');
            },
            afterSave: (ctx) => {
                outcomes.push(`save:${ctx.outcome}`);
                expect(ctx.error).toBeInstanceOf(Error);
            },
        });
        bot.initBotController(ThrowingController);

        await expect(bot.run(T_ALISA, getContent('привет'))).rejects.toThrow('handler boom');
        expect(outcomes).toEqual(['handler:error', 'save:error']);
    });

    it.each(['throw', 'reject'])(
        'передаёт перехваченную ошибку команды (%s) хукам и формирует ответ',
        async (failure) => {
            const error = new Error(failure === 'throw' ? 'command boom' : 'command reject');
            const afterHandler = jest.fn();
            const afterResponse = jest.fn();
            const afterSave = jest.fn();
            bot.onTurn({ afterHandler, afterResponse, afterSave });
            bot.addCommand('hello', ['привет'], () => {
                if (failure === 'throw') {
                    throw error;
                }
                return Promise.reject(error);
            });

            await expect(bot.run(T_ALISA, getContent('привет'))).resolves.toMatchObject({
                response: { text: 'Не удалось выполнить команду. Попробуйте ещё раз.' },
            });
            expect(afterHandler.mock.calls[0]?.[0].outcome).toBe('error');
            expect(afterHandler.mock.calls[0]?.[0].error).toBe(error);
            expect(afterHandler.mock.calls[0]?.[0].error).toBeInstanceOf(Error);
            expect((afterHandler.mock.calls[0]?.[0].error as Error).message).toBe(error.message);
            expect(afterResponse).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'ok' }));
            expect(afterSave.mock.calls[0]?.[0].outcome).toBe('error');
            expect(afterSave.mock.calls[0]?.[0].error).toBe(error);
        },
    );

    it('при исключении getContent вызывает afterResponse с outcome=error', async () => {
        const outcomes: string[] = [];
        bot.use(new FailingContentAdapter());
        bot.onTurn({
            afterHandler: (ctx) => {
                outcomes.push(`handler:${ctx.outcome}`);
            },
            afterResponse: (ctx) => {
                outcomes.push(`response:${ctx.outcome}:${ctx.content}`);
                expect(ctx.error).toBeInstanceOf(Error);
            },
            afterSave: (ctx) => {
                outcomes.push(`save:${ctx.outcome}`);
            },
        });
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });

        await expect(bot.run(T_ALISA, getContent('привет'))).rejects.toThrow('content boom');
        expect(outcomes).toEqual(['handler:ok', 'response:error:null', 'save:error']);
    });

    it.each([false, true])(
        'пробрасывает отклонение getContent без причины (хуки: %s)',
        async (withHooks) => {
            const adapter = new AlisaAdapter();
            bot.use(adapter);
            jest.spyOn(adapter, 'getContent').mockRejectedValue(undefined);
            const outcomes: string[] = [];
            if (withHooks) {
                bot.onTurn({
                    afterResponse: (ctx) => {
                        outcomes.push(`response:${ctx.outcome}`);
                    },
                    afterSave: (ctx) => {
                        outcomes.push(`save:${ctx.outcome}`);
                    },
                });
            }
            await expect(bot.run(T_ALISA, getContent('привет'))).rejects.toBeUndefined();
            expect(outcomes).toEqual(withHooks ? ['response:error', 'save:error'] : []);
        },
    );

    it.each(['insert', 'update', 'повторная регистрация', 'сериализация'])(
        'не записывает состояние запроса через новую регистрацию БД (%s)',
        async (stage) => {
            bot.setAppConfig({ isLocalStorage: false });
            const first = new FileAdapter();
            const next = stage === 'повторная регистрация' ? first : new FileAdapter();
            bot.use(first);
            await bot.connect();
            jest.spyOn(first, 'select').mockResolvedValue(
                stage === 'insert'
                    ? { status: false }
                    : { status: true, data: { data: '{"source":"first"}' } },
            );
            const save = jest.spyOn(next, 'save');
            const update = jest.spyOn(next, 'update');
            const afterSave = jest.fn();
            bot.onTurn({ afterSave });
            const replace = (): void => {
                if (first === next) {
                    bot.clearUse();
                }
                bot.use(next);
            };
            bot.addCommand('hello', ['привет'], (_, ctx) => {
                ctx.text = 'Ответ';
                if (stage === 'сериализация') {
                    ctx.userData.field = { toJSON: replace };
                } else {
                    replace();
                }
            });
            await bot.run(T_ALISA, getContent('привет'));
            expect(save).not.toHaveBeenCalled();
            expect(update).not.toHaveBeenCalled();
            expect(afterSave).toHaveBeenCalledWith(
                expect.objectContaining({ outcome: 'error', error: expect.any(Error) }),
            );
        },
    );

    it('не передаёт запоздавший результат чтения новому адаптеру', async () => {
        bot.setAppConfig({ isLocalStorage: false });
        const first = new FileAdapter();
        const next = new FileAdapter();
        bot.use(first);
        await bot.connect();
        jest.spyOn(first, 'select').mockImplementation(async () => {
            bot.use(next);
            return { status: true, data: { data: '{"source":"first"}' } };
        });
        const decode = jest.spyOn(next, 'getValue');
        const update = jest.spyOn(next, 'update');
        const seen = jest.fn();
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            seen(ctx.userData.source);
            ctx.text = 'Ответ';
        });
        await bot.run(T_ALISA, getContent('привет'));
        expect(decode).not.toHaveBeenCalled();
        expect(seen).toHaveBeenCalledWith(undefined);
        expect(update).not.toHaveBeenCalled();
    });

    it('ошибка сохранения вызывает afterSave с outcome=error', async () => {
        // Сохранение идёт в БД: FileAdapter, isLocalStorage выключен.
        bot.setAppConfig({ json: tempDir, isLocalStorage: false });
        bot.use(new FileAdapter());
        await bot.connect();
        const outcomes: string[] = [];
        const errors: string[] = [];
        bot.onTurn({
            afterSave: (ctx) => {
                outcomes.push(`save:${ctx.outcome}`);
                errors.push(ctx.error instanceof Error ? ctx.error.message : String(ctx.error));
            },
        });
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });
        // Sync-исключение из save() доходит до #persistTurn: .catch() внутри
        // #storeUserData ловит только rejected-промисы.
        const saveSpy = jest.spyOn(UsersData.prototype, 'save').mockImplementation(() => {
            throw new Error('save boom');
        });
        try {
            await expect(bot.run(T_ALISA, getContent('привет'))).rejects.toThrow('save boom');
        } finally {
            saveSpy.mockRestore();
        }
        expect(outcomes).toEqual(['save:error']);
        expect(errors).toEqual(['save boom']);
    });

    it('ошибка сохранения перекрывает ошибку handler (прежний порядок finally)', async () => {
        bot.setAppConfig({ json: tempDir, isLocalStorage: false });
        bot.use(new FileAdapter());
        await bot.connect();
        const stageErrors: Record<string, string> = {};
        bot.onTurn({
            afterHandler: (ctx) => {
                stageErrors.handler =
                    ctx.error instanceof Error ? ctx.error.message : String(ctx.error);
            },
            afterSave: (ctx) => {
                stageErrors.save =
                    ctx.error instanceof Error ? ctx.error.message : String(ctx.error);
            },
        });
        bot.initBotController(ThrowingController);
        const saveSpy = jest.spyOn(UsersData.prototype, 'save').mockImplementation(() => {
            throw new Error('save boom');
        });
        try {
            await expect(bot.run(T_ALISA, getContent('привет'))).rejects.toThrow('save boom');
        } finally {
            saveSpy.mockRestore();
        }
        expect(stageErrors.handler).toBe('handler boom');
        expect(stageErrors.save).toBe('save boom');
    });

    it('ошибка хука логируется и не влияет на ответ', async () => {
        const logError = jest.fn();
        bot.setLogger({ error: logError, warn: () => {}, log: () => {} });
        bot.onTurn({
            beforeTurn: () => {
                throw new Error('sync hook');
            },
            afterHandler: async () => {
                throw new Error('async hook');
            },
        });
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });

        const result = await bot.run(T_ALISA, getContent('привет'));

        expect(result).toMatchObject({ response: { text: 'Ответ' } });
        expect(logError).toHaveBeenCalledTimes(2);
    });

    it('дожидается асинхронного хука до следующей стадии', async () => {
        const events: string[] = [];
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });

        bot.onTurn({
            afterHandler: async () => {
                events.push('hook:start');
                await gate;
                events.push('hook:end');
            },
        });
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            events.push('handler');
            ctx.text = 'Ответ';
        });

        const running = bot.run(T_ALISA, getContent('привет'));
        await Promise.resolve();
        expect(events).toEqual(['handler', 'hook:start']);

        release();
        await running;
        expect(events).toEqual(['handler', 'hook:start', 'hook:end']);
    });

    it('подписка во время turn действует со следующего запроса', async () => {
        const events: string[] = [];
        bot.onTurn({
            beforeTurn: () => {
                events.push('first:before');
            },
            afterSave: () => {
                events.push('first:save');
            },
        });
        let subscribed = false;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            events.push('handler');
            if (!subscribed) {
                subscribed = true;
                bot.onTurn({
                    beforeTurn: () => {
                        events.push('late:before');
                    },
                    afterSave: () => {
                        events.push('late:save');
                    },
                });
            }
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));
        expect(events).toEqual(['first:before', 'handler', 'first:save']);

        events.length = 0;
        await bot.run(T_ALISA, getContent('привет'));
        expect(events).toEqual([
            'first:before',
            'late:before',
            'handler',
            'first:save',
            'late:save',
        ]);
    });

    it('отписка во время turn не обрывает текущий turn', async () => {
        const events: string[] = [];
        const off = bot.onTurn({
            beforeTurn: () => {
                events.push('before');
            },
            afterSave: () => {
                events.push('save');
            },
        });
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            events.push('handler');
            off();
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));
        expect(events).toEqual(['before', 'handler', 'save']);

        events.length = 0;
        await bot.run(T_ALISA, getContent('привет'));
        expect(events).toEqual(['handler']);
    });

    it('отписка прекращает вызовы, повторная отписка безопасна', async () => {
        const hook = jest.fn();
        const off = bot.onTurn({ beforeTurn: hook });
        off();
        off();
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(hook).not.toHaveBeenCalled();
    });

    it('clearUse убирает хуки и платформы', async () => {
        const hook = jest.fn();
        bot.onTurn({ beforeTurn: hook });
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });
        await bot.run(T_ALISA, getContent('привет'));
        expect(hook).toHaveBeenCalledTimes(1);

        bot.clearUse();
        bot.use(new AlisaAdapter());
        await bot.run(T_ALISA, getContent('привет'));

        expect(hook).toHaveBeenCalledTimes(1);
    });
});
