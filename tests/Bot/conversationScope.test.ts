/**
 * Ключ разговорной сессии (A1): состояние диалога ключуется парой
 * «пользователь + чат», поэтому один человек в разных группах/тредах получает
 * независимые шаги и формы. Личные чаты и голосовые платформы ключуются по
 * userId как раньше — старые записи читаются без миграции.
 */
global.fetch = jest.fn();

import { readFileSync } from 'fs';
import { join } from 'path';
import { Bot, BotController } from '../../src';
import { FileAdapter, TelegramAdapter } from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const noopLogger = { log: (): void => {}, error: (): void => {}, warn: (): void => {} };

class StepController extends BotController {
    action(): void {
        if (this.userCommand === 'старт') {
            this.thisIntentName = 'ask_name';
            this.text = 'как вас зовут?';
            return;
        }
        if (this.oldIntentName === 'ask_name') {
            this.userData.name = this.originalUserCommand;
            this.text = 'запомнил';
            return;
        }
        this.text = 'нет шага';
    }
}

interface ITgUpdateOptions {
    chatId: number;
    userId?: number;
    text: string;
    updateId?: number;
    threadId?: number;
    isForum?: boolean;
}

const tgUpdate = (options: ITgUpdateOptions): Record<string, unknown> => {
    const { chatId, userId = 42, text, updateId = 1, threadId, isForum } = options;
    const chat: Record<string, unknown> = { id: chatId, type: isForum ? 'supergroup' : 'private' };
    if (isForum) {
        chat.is_forum = true;
    }
    const message: Record<string, unknown> = {
        message_id: updateId,
        from: { id: userId, is_bot: false, first_name: 'U' },
        chat,
        text,
    };
    if (threadId !== undefined) {
        message.message_thread_id = threadId;
    }
    return { update_id: updateId, message };
};

describe('Ключ разговорной сессии: пользователь + чат', () => {
    let dir: string;
    let bot: Bot;

    beforeEach(() => {
        dir = createTestDir('convscore');
        bot = new Bot();
        bot.setLogger(noopLogger);
        bot.setAppConfig({
            json: dir,
            error_log: dir,
            tokens: { telegram: { token: '1:x' } },
        });
        bot.use(new TelegramAdapter()).use(new FileAdapter());
        bot.initBotController(StepController);
        bot.getAppContext().httpClient = (async () =>
            new Response(JSON.stringify({ ok: true, result: {} }), {
                status: 200,
            })) as typeof fetch;
    });

    afterEach(async () => {
        await bot.close();
        await removeTestDir(dir);
    });

    it('читает старую строковую запись при числовом ID платформы', async () => {
        const adapter = bot.getAppContext().database.adapter!;
        const select = jest.spyOn(adapter, 'select').mockResolvedValueOnce({
            status: true,
            data: { userId: '42', platform: 'telegram', meta: '{}', data: '{"saved":17}' },
        });
        let saved: unknown;
        bot.addCommand('read', ['read'], (_, ctx) => {
            saved = ctx.userData.saved;
            ctx.text = 'ok';
        });
        await bot.run('telegram', tgUpdate({ chatId: 42, text: 'read' }));
        expect(select.mock.calls[0]?.[1]).toEqual({ userId: '42', platform: 'telegram' });
        expect(saved).toBe(17);
    });

    it('шаг в группе A не съедает сообщение из группы B', async () => {
        await bot.webhookEvent(
            JSON.stringify(tgUpdate({ chatId: -1001, text: 'старт', updateId: 1 })),
            {},
        );
        // Сообщение из другого чата того же пользователя идёт обычным конвейером.
        await bot.webhookEvent(
            JSON.stringify(tgUpdate({ chatId: -1002, text: 'Аня', updateId: 2 })),
            {},
        );
        // Сообщение в чате шага потребляется шагом.
        await bot.webhookEvent(
            JSON.stringify(tgUpdate({ chatId: -1001, text: 'Аня', updateId: 3 })),
            {},
        );
        await bot.close();
        const name1 = await readUserData(dir, '42_-1001');
        expect(name1).toBe('Аня');
    });

    it('личный чат ключуется по userId как раньше: состояние продолжается', async () => {
        await bot.webhookEvent(
            JSON.stringify(tgUpdate({ chatId: 42, text: 'старт', updateId: 1 })),
            {},
        );
        await bot.webhookEvent(
            JSON.stringify(tgUpdate({ chatId: 42, text: 'Аня', updateId: 2 })),
            {},
        );
        await bot.close();
        // Старый формат записи — голый userId без склейки.
        const name = await readUserData(dir, '42');
        expect(name).toBe('Аня');
    });

    it('группа и личный чат одного человека — разные записи', async () => {
        await bot.webhookEvent(
            JSON.stringify(tgUpdate({ chatId: 42, text: 'старт', updateId: 1 })),
            {},
        );
        await bot.webhookEvent(
            JSON.stringify(tgUpdate({ chatId: -1001, text: 'Аня', updateId: 2 })),
            {},
        );
        // Групповая запись не потребила шаг личного чата: состояние группы пустое,
        // у личного чата остаётся активный шаг.
        await bot.close();
        const groupName = await readUserData(dir, '42_-1001');
        expect(groupName).toBeUndefined();
        const privateName = await readUserData(dir, '42');
        expect(privateName).toBeUndefined();
    });

    it('темы форума независимы: шаг в теме 5 не съедает сообщение из темы 6', async () => {
        await bot.webhookEvent(
            JSON.stringify(
                tgUpdate({ chatId: -1003, text: 'старт', updateId: 1, threadId: 5, isForum: true }),
            ),
            {},
        );
        await bot.webhookEvent(
            JSON.stringify(
                tgUpdate({ chatId: -1003, text: 'Аня', updateId: 2, threadId: 6, isForum: true }),
            ),
            {},
        );
        await bot.webhookEvent(
            JSON.stringify(
                tgUpdate({ chatId: -1003, text: 'Аня', updateId: 3, threadId: 5, isForum: true }),
            ),
            {},
        );
        await bot.close();
        const name = await readUserData(dir, '42_-1003_5');
        expect(name).toBe('Аня');
    });

    it('userId контроллера остаётся настоящим идентификатором человека', async () => {
        let seenUserId: string | number | null | undefined = null;
        bot.addCommand('кто', ['кто'], (_, ctx) => {
            seenUserId = ctx.userId;
            ctx.text = 'ok';
        });
        await bot.webhookEvent(
            JSON.stringify(tgUpdate({ chatId: -1001, text: 'кто', updateId: 1 })),
            {},
        );
        expect(seenUserId).toBe(42);
    });

    it('пустой conversationKey не читает и не сохраняет запись БД', async () => {
        bot.setAppConfig({ conversationKey: () => '' });
        const adapter = bot.getAppContext().database.adapter!;
        const select = jest.spyOn(adapter, 'select');
        const insert = jest.spyOn(adapter, 'insert');
        await bot.run('telegram', tgUpdate({ chatId: -1001, text: 'старт' }));
        expect(select).not.toHaveBeenCalled();
        expect(insert).not.toHaveBeenCalled();
    });

    it('conversationKey hook переопределяет ключ: состояние общее для всего чата', async () => {
        await bot.close();
        await removeTestDir(dir);
        dir = createTestDir('convscore2');
        bot = new Bot();
        bot.setLogger(noopLogger);
        bot.setAppConfig({
            json: dir,
            error_log: dir,
            tokens: { telegram: { token: '1:x' } },
            conversationKey: (controller) => String(controller.chatId ?? controller.userId),
        });
        bot.use(new TelegramAdapter()).use(new FileAdapter());
        bot.initBotController(StepController);
        bot.getAppContext().httpClient = (async () =>
            new Response(JSON.stringify({ ok: true, result: {} }), {
                status: 200,
            })) as typeof fetch;

        await bot.webhookEvent(
            JSON.stringify(tgUpdate({ chatId: -1001, userId: 42, text: 'старт', updateId: 1 })),
            {},
        );
        // Другой пользователь того же чата потребляет шаг: ключ — чат, а не пара.
        await bot.webhookEvent(
            JSON.stringify(tgUpdate({ chatId: -1001, userId: 43, text: 'Борис', updateId: 2 })),
            {},
        );
        await bot.close();
        const name = await readUserData(dir, '-1001');
        expect(name).toBe('Борис');
    });
});

/** Читает поле name из записи UsersData с заданным ключом сессии (userId записи). */
function readUserData(dir: string, key: string): string | undefined {
    const tablePath = join(dir, 'UsersData.json');
    let content: string;
    try {
        content = readFileSync(tablePath, 'utf-8');
    } catch {
        return undefined;
    }
    const parsed = JSON.parse(content) as Record<
        string,
        { userId?: unknown; data?: unknown; meta?: unknown; platform?: unknown }
    >;
    for (const record of Object.values(parsed)) {
        if (String(record.userId) !== key) {
            continue;
        }
        // validate() сериализует data строкой JSON перед записью.
        const data = typeof record.data === 'string' ? JSON.parse(record.data) : record.data;
        return (data as Record<string, unknown> | null)?.['name'] as string | undefined;
    }
    return undefined;
}
