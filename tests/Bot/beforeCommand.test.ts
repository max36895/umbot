import { AppContext, BaseBotController, Bot, BotController, FALLBACK_COMMAND } from '../../src';
import type { TBeforeCommandCb } from '../../src';
import { AlisaAdapter, type IAlisaWebhookResponse } from '../../src/plugins';
import { commandPermissionGuard, permissionGuard, permissionMap } from '../../src/middleware';

/** Изолирует транспорт, сохраняя настоящий поиск и запуск команд. */
class EchoAdapter extends AlisaAdapter {
    isVoice = false;

    setQueryData(query: unknown, ctx: BotController): boolean {
        const input = query as { text: string; event?: string };
        ctx.userId = 'user';
        ctx.messageId = 1;
        ctx.userCommand = input.text;
        ctx.originalUserCommand = input.text;
        ctx.eventType = input.event === 'callback' ? 'callback' : 'message';
        return true;
    }

    /** Транспорт Алисы не нужен: тест проверяет выбранную команду, а не формат ответа. */
    async getContent(ctx: BotController): Promise<IAlisaWebhookResponse> {
        return ctx.text as unknown as IAlisaWebhookResponse;
    }
}

describe('beforeCommand: выбранная команда', () => {
    let bot: Bot;
    let actions: (string | null)[];
    let errors: jest.Mock;

    const ask = (text: string, event?: string): Promise<unknown> =>
        bot.run('alisa', { text, event });

    beforeEach(() => {
        actions = [];
        errors = jest.fn();
        bot = new Bot().setLogger({ log: jest.fn(), warn: jest.fn(), error: errors });
        bot.initBotController(
            class extends BotController {
                action(name: string | null): void {
                    actions.push(name);
                }
            },
        );
        bot.use(new EchoAdapter());
    });

    afterEach(async () => {
        await bot.close();
    });

    it.each(['админ', 'админ удалить всё', 'пожалуйста админ'])(
        'не запускает callback, action и fallback при отказе: %s',
        async (text) => {
            const callback = jest.fn();
            const fallback = jest.fn();
            bot.addCommand('admin', ['админ'], callback);
            bot.addCommand(FALLBACK_COMMAND, [], fallback);
            const permissions = jest.fn(() => []);
            bot.beforeCommand(
                commandPermissionGuard({
                    getPermissions: permissions,
                    required: permissionMap({ admin: 'admin' }),
                }),
            );

            expect(await ask(text)).toBe('Недостаточно прав.');
            expect(callback).not.toHaveBeenCalled();
            expect(fallback).not.toHaveBeenCalled();
            expect(actions).toEqual([]);
            expect(permissions).toHaveBeenCalledTimes(1);
        },
    );

    it.each([false, true])(
        'разрешает команду с синхронными/асинхронными правами: %s',
        async (asynchronous) => {
            bot.addCommand('admin', ['админ'], () => 'выполнено');
            bot.beforeCommand(
                commandPermissionGuard({
                    getPermissions: () => (asynchronous ? Promise.resolve(['admin']) : ['admin']),
                    required: permissionMap({ admin: 'admin' }),
                }),
            );
            expect(await ask('админ 5')).toBe('выполнено');
            expect(actions).toEqual(['admin']);
        },
    );

    it('callback проверяется по имени действия', async () => {
        bot.addCommand('buy', ['buy'], () => 'куплено');
        bot.beforeCommand(
            commandPermissionGuard({
                getPermissions: () => [],
                required: permissionMap({ buy: 'billing:write' }),
            }),
        );
        expect(await ask('buy', 'callback')).toBe('Недостаточно прав.');
        expect(actions).toEqual([]);
    });

    it.each([
        ['auto', false],
        ['group', true],
    ] as const)('проверяет регулярки при группировке %s', async (mode, grouped) => {
        jest.useFakeTimers();
        try {
            bot.setCommandGroupMode(mode);
            bot.addCommand('digits', [/^\d+$/], () => 'секрет');
            bot.addCommand('letters', [/^буквы$/], () => 'буквы');
            jest.advanceTimersByTime(80);
        } finally {
            jest.useRealTimers();
        }
        expect(bot.getAppContext().command.getSearchPlan().groups.some(Boolean)).toBe(grouped);
        bot.beforeCommand(
            commandPermissionGuard({
                getPermissions: () => [],
                required: permissionMap({ digits: 'digits:read' }),
            }),
        );
        expect(await ask('42')).toBe('Недостаточно прав.');
        expect(actions).toEqual([]);
    });

    it.each([false, true])(
        'защищает выбор customCommandResolver: async=%s',
        async (asynchronous) => {
            const resolver = jest.fn(() => (asynchronous ? Promise.resolve('admin') : 'admin'));
            bot.getAppContext().command.customCommandResolver = resolver;
            bot.addCommand('admin', ['админ'], () => 'секрет');
            bot.beforeCommand(
                commandPermissionGuard({
                    getPermissions: () => [],
                    required: permissionMap({ admin: 'admin' }),
                }),
            );
            expect(await ask('совсем другой ввод')).toBe('Недостаточно прав.');
            expect(resolver).toHaveBeenCalledTimes(1);
            expect(actions).toEqual([]);
        },
    );

    it('берёт права только выбранной команды при пересекающихся слотах', async () => {
        bot.addCommand('public', ['админ'], () => 'открыто');
        bot.addCommand('private', ['админ удалить'], () => 'секрет');
        const permissions = jest.fn(() => []);
        bot.beforeCommand(
            commandPermissionGuard({
                getPermissions: permissions,
                required: permissionMap({ private: 'admin' }),
            }),
        );
        expect(await ask('пожалуйста админ удалить')).toBe('открыто');
        expect(actions).toEqual(['public']);
        expect(permissions).not.toHaveBeenCalled();
    });

    it.each([false, true])(
        'fallback тоже является проверяемой командой: async=%s',
        async (asynchronous) => {
            const fallback = jest.fn();
            bot.addCommand(FALLBACK_COMMAND, [], fallback);
            bot.beforeCommand(() => (asynchronous ? Promise.resolve(false) : false));
            expect(await ask('реплика_без_совпадений')).toBe('Команда недоступна.');
            expect(fallback).not.toHaveBeenCalled();
            expect(actions).toEqual([]);
        },
    );

    it.each(['welcome', 'help'])(
        'проверяет зарегистрированную стандартную команду %s',
        async (name) => {
            const callback = jest.fn();
            bot.addCommand(name, [], callback);
            bot.beforeCommand(() => false);
            await ask(name === 'welcome' ? 'привет' : 'помощь');
            expect(callback).not.toHaveBeenCalled();
            expect(actions).toEqual([]);
        },
    );

    it.each([false, true])(
        'ошибка проверки блокирует выполнение: async=%s',
        async (asynchronous) => {
            bot.addCommand('admin', ['админ'], () => 'секрет');
            bot.beforeCommand(() => {
                if (asynchronous) {
                    return Promise.reject(new Error('нет соединения'));
                }
                throw new Error('нет соединения');
            });
            expect(await ask('админ')).toBe('Не удалось проверить возможность выполнения команды.');
            expect(actions).toEqual([]);
            expect(errors).toHaveBeenCalled();
        },
    );

    it('ожидает проверки последовательно и прекращает цепочку при отказе', async () => {
        const order: number[] = [];
        const last = jest.fn(() => true);
        bot.addCommand('admin', ['админ'], () => 'секрет');
        bot.beforeCommand(async () => {
            order.push(1);
            await Promise.resolve();
            order.push(2);
            return true;
        });
        bot.beforeCommand(() => {
            order.push(3);
            return false;
        });
        bot.beforeCommand(last);
        await ask('админ');
        expect(order).toEqual([1, 2, 3]);
        expect(last).not.toHaveBeenCalled();
        expect(actions).toEqual([]);
    });

    it('фиксирует callback до ожидания проверки и не ищет команду повторно', async () => {
        const original = jest.fn(() => 'исходная');
        const replacement = jest.fn(() => 'замена');
        bot.addCommand('admin', ['админ'], original);
        bot.beforeCommand(async (ctx) => {
            await Promise.resolve();
            ctx.userCommand = 'другой ввод';
            bot.addCommand('admin', ['другой ввод'], replacement);
            return true;
        });
        expect(await ask('админ')).toBe('исходная');
        expect(original).toHaveBeenCalledTimes(1);
        expect(replacement).not.toHaveBeenCalled();
    });

    it('ограничивает проверку платформой', async () => {
        bot.addCommand('admin', ['админ'], () => 'выполнено');
        const guard = jest.fn(() => false);
        bot.beforeCommand(guard, 'telegram');
        expect(await ask('админ')).toBe('выполнено');
        expect(guard).not.toHaveBeenCalled();
        bot.beforeCommand(guard, 'alisa');
        expect(await ask('админ')).toBe('Команда недоступна.');
        expect(guard).toHaveBeenCalledTimes(1);
    });

    it('отписка идемпотентна и независима для повторной регистрации той же функции', async () => {
        bot.addCommand('admin', ['админ'], () => 'выполнено');
        const guard = jest.fn(() => true);
        const off = bot.beforeCommand(guard);
        const secondOff = bot.beforeCommand(guard);
        off();
        off();
        await ask('админ');
        expect(guard).toHaveBeenCalledTimes(1);
        secondOff();
        expect(bot.getAppContext().commandGuards).toBeNull();
    });

    it('изменение подписок во время ожидания влияет только на следующую команду', async () => {
        bot.addCommand('admin', ['админ'], () => 'выполнено');
        let release!: () => void;
        let enter!: () => void;
        const entered = new Promise<void>((resolve) => {
            enter = resolve;
        });
        const barrier = new Promise<void>((resolve) => {
            release = resolve;
        });
        const firstOff = bot.beforeCommand(async () => {
            enter();
            await barrier;
            return true;
        });
        const old = jest.fn(() => true);
        const off = bot.beforeCommand(old);
        const pending = ask('админ');
        await entered;
        off();
        const added = jest.fn(() => false);
        bot.beforeCommand(added);
        release();
        expect(await pending).toBe('выполнено');
        expect(old).toHaveBeenCalledTimes(1);
        firstOff();
        expect(await ask('админ')).toBe('Команда недоступна.');
        expect(added).toHaveBeenCalledTimes(1);
    });

    it('clearUse очищает проверки; старая отписка не затрагивает новые', async () => {
        const off = bot.beforeCommand(() => false);
        bot.clearUse();
        bot.use(new EchoAdapter());
        bot.addCommand('admin', ['админ'], () => 'выполнено');
        bot.beforeCommand(() => false);
        off();
        expect(await ask('админ')).toBe('Команда недоступна.');
    });

    it('обычный permissionGuard продолжает запрещать весь запрос до событий и шагов', async () => {
        const event = jest.fn();
        bot.addEvent('message', event);
        bot.use(permissionGuard({ getPermissions: () => [], required: () => 'read' }));
        expect(await ask('любой ввод')).toBe('Недостаточно прав.');
        expect(event).not.toHaveBeenCalled();
        expect(actions).toEqual([]);
    });

    it('синхронные проверки сохраняют синхронный controller.run()', () => {
        const app = new AppContext();
        app.setLogger({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });
        app.command.addCommand('admin', ['админ'], () => 'выполнено');
        app.addCommandGuard(() => true);
        const ctx = new BaseBotController(app);
        ctx.userCommand = 'админ';
        expect(ctx.run()).toBeUndefined();
        expect(ctx.text).toBe('выполнено');
    });

    it('commandPermissionGuard с синхронными резолверами возвращает boolean', () => {
        const ctx = new BaseBotController(bot.getAppContext());
        const check: TBeforeCommandCb = commandPermissionGuard({
            getPermissions: () => ['read'],
            required: () => ['read'],
        });
        expect(check(ctx, 'stats')).toBe(true);
    });

    it('отказ отражается в хуках turn как skipped', async () => {
        const outcomes: string[] = [];
        bot.addCommand('admin', ['админ'], () => 'секрет');
        bot.onTurn({
            afterHandler: (ctx) => {
                outcomes.push(ctx.outcome);
            },
            afterSave: (ctx) => {
                outcomes.push(ctx.outcome);
            },
        });
        bot.beforeCommand(() => false);
        await ask('админ');
        expect(outcomes).toEqual(['skipped', 'skipped']);
    });

    it('ошибка пользовательского логгера не разрешает callback', async () => {
        bot.addCommand('admin', ['админ'], () => 'секрет');
        bot.beforeCommand(() => {
            throw new Error('проверка');
        });
        errors.mockImplementation(() => {
            throw new Error('логгер');
        });
        expect(await ask('админ')).toBe('Не удалось проверить возможность выполнения команды.');
        expect(actions).toEqual([]);
        errors.mockReset();
    });

    it('невалидный результат проверки не считается разрешением', async () => {
        bot.addCommand('admin', ['админ'], () => 'секрет');
        bot.beforeCommand(jest.fn().mockReturnValue('да'));
        expect(await ask('админ')).toBe('Команда недоступна.');
        expect(actions).toEqual([]);
    });

    it.each(['requirements', 'permissions'])(
        'отказ промиса политики запрещает команду: %s',
        async (source) => {
            bot.addCommand('admin', ['админ'], () => 'секрет');
            bot.beforeCommand(
                commandPermissionGuard({
                    required: () =>
                        source === 'requirements'
                            ? Promise.reject(new Error('требования'))
                            : Promise.resolve('admin'),
                    getPermissions: () => Promise.reject(new Error('права')),
                }),
            );
            expect(await ask('админ')).toBe('Недостаточно прав.');
            expect(actions).toEqual([]);
        },
    );

    it('проверяет все требования и отказывает на невалидном ответе источника', async () => {
        bot.addCommand('admin', ['админ'], () => 'секрет');
        bot.beforeCommand(
            commandPermissionGuard({
                required: () => ['read', 'write'],
                getPermissions: jest.fn().mockReturnValue(null),
            }),
        );
        expect(await ask('админ')).toBe('Недостаточно прав.');
        expect(actions).toEqual([]);
    });

    it('пустые требования не вызывают источник прав', () => {
        const ctx = new BaseBotController(bot.getAppContext());
        const permissions = jest.fn(() => []);
        expect(
            commandPermissionGuard({ required: () => [], getPermissions: permissions })(
                ctx,
                'admin',
            ),
        ).toBe(true);
        expect(commandPermissionGuard({ getPermissions: permissions })(ctx, 'admin')).toBe(true);
        expect(permissions).not.toHaveBeenCalled();
    });
});
