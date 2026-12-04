/**
 * Служебные события: `eventHandlersOnly` — публичный контракт адаптера.
 * Событие без обработчиков подтверждается до middleware/команд, с обработчиком —
 * доходит только до `addEvent` и не запускает команды/fallback.
 */
import { Bot, BotController, TEventType } from '../../src';
import { BasePlatformAdapter, FileAdapter } from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

interface IServiceQuery {
    kind: 'message' | 'edited';
    userId: string;
    text?: string;
}

class ServiceAdapter extends BasePlatformAdapter<IServiceQuery> {
    platformName = 'service';
    isVoice = false;
    supportedEvents: readonly TEventType[] = ['message', 'message_edited'];

    isPlatformOnQuery(query: IServiceQuery): boolean {
        return query?.kind !== undefined;
    }

    setQueryData(query: IServiceQuery, controller: BotController): boolean {
        controller.userId = query.userId;
        controller.messageId = 0;
        if (query.kind === 'edited') {
            controller.eventType = 'message_edited';
            controller.platformOptions.eventHandlersOnly = true;
            controller.skipAutoReply = true;
            return true;
        }
        controller.eventType = 'message';
        controller.userCommand = (query.text ?? '').toLowerCase();
        controller.originalUserCommand = query.text ?? '';
        return true;
    }

    getContent(): string {
        return 'ok';
    }
}

function makeBot(): { bot: Bot; command: jest.Mock } {
    const bot = new Bot();
    bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
    bot.use(new ServiceAdapter());
    const command = jest.fn();
    bot.addCommand('edited_command', ['edited text'], command);
    return { bot, command };
}

const editedQuery = JSON.stringify({ kind: 'edited', userId: 'u1', text: 'edited text' });

describe('eventHandlersOnly: служебные события', () => {
    it('без обработчика отвечает ok и не запускает команду', async () => {
        const { bot, command } = makeBot();
        try {
            await expect(bot.run('service', editedQuery)).resolves.toBe('ok');
            expect(command).not.toHaveBeenCalled();
        } finally {
            await bot.close();
        }
    });

    it('обработчик получает событие, команда не запускается', async () => {
        const { bot, command } = makeBot();
        const handler = jest.fn((ctx: BotController) => {
            ctx.text = 'изменено';
        });
        bot.addEvent('message_edited', handler);
        try {
            await expect(bot.run('service', editedQuery)).resolves.toBe('ok');
            expect(handler).toHaveBeenCalledTimes(1);
            expect(command).not.toHaveBeenCalled();
        } finally {
            await bot.close();
        }
    });

    it('обработчик вернул false — команда всё равно не запускается', async () => {
        const { bot, command } = makeBot();
        bot.addEvent('message_edited', () => false);
        try {
            await expect(bot.run('service', editedQuery)).resolves.toBe('ok');
            expect(command).not.toHaveBeenCalled();
        } finally {
            await bot.close();
        }
    });

    it('обычное сообщение по-прежнему запускает команду', async () => {
        const { bot, command } = makeBot();
        try {
            await expect(
                bot.run(
                    'service',
                    JSON.stringify({ kind: 'message', userId: 'u1', text: 'edited text' }),
                ),
            ).resolves.toBe('ok');
            expect(command).toHaveBeenCalledTimes(1);
        } finally {
            await bot.close();
        }
    });

    it('хук получает сокращённый turn без middleware и обращений к БД', async () => {
        const tempDir = createTestDir('serviceEvents');
        const bot = new Bot();
        bot.setAppConfig({ isLocalStorage: false, json: tempDir });
        bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
        const adapter = new FileAdapter();
        bot.use(adapter);
        bot.use(new ServiceAdapter());
        const select = jest.spyOn(adapter, '_select');
        const insert = jest.spyOn(adapter, '_insert');
        const update = jest.spyOn(adapter, '_update');
        const middleware = jest.fn();
        bot.use(async (_ctx, next) => {
            middleware();
            await next();
        });
        const command = jest.fn();
        bot.addCommand('edited_command', ['edited text'], command);
        const stages: string[] = [];
        bot.onTurn({
            beforeTurn: () => {
                stages.push('before');
            },
            afterHandler: (ctx) => {
                stages.push(`handler:${ctx.outcome}`);
            },
            afterResponse: (ctx) => {
                stages.push(`response:${ctx.outcome}`);
            },
            afterSave: (ctx) => {
                stages.push(`save:${ctx.outcome}`);
            },
        });
        try {
            await bot.connect();
            await expect(bot.run('service', editedQuery)).resolves.toBe('ok');

            expect(stages).toEqual(['before', 'handler:skipped', 'response:ok', 'save:skipped']);
            expect(middleware).not.toHaveBeenCalled();
            expect(command).not.toHaveBeenCalled();
            expect(select).not.toHaveBeenCalled();
            expect(insert).not.toHaveBeenCalled();
            expect(update).not.toHaveBeenCalled();
        } finally {
            await bot.close();
            await removeTestDir(tempDir);
        }
    });
});
