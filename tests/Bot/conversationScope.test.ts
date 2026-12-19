/**
 * Проверяет изоляцию групповых сессий и чтение личной сессии по userId.
 */
global.fetch = jest.fn();

import { readFileSync } from 'fs';
import { join } from 'path';
import { Bot, BotController } from '../../src';
import { BasePlatformAdapter, FileAdapter, TelegramAdapter } from '../../src/plugins';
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

/** Адаптер со строковыми идентификаторами — как у внешнего пакета платформы. */
class StringIdAdapter extends BasePlatformAdapter {
    platformName = 'stringid';

    isPlatformOnQuery(query: unknown): boolean {
        return typeof query === 'object' && query !== null && 'user' in query;
    }

    setQueryData(query: unknown, controller: BotController): boolean {
        const update = query as {
            user?: string;
            chat?: string | number;
            thread?: string | number;
            text?: string;
        };
        controller.userId = update.user ?? '';
        if (update.chat !== undefined) {
            controller.chatId = update.chat;
        }
        if (update.thread !== undefined) {
            controller.threadId = update.thread;
        }
        controller.userCommand = update.text ?? '';
        controller.originalUserCommand = update.text ?? '';
        controller.text = update.text ?? '';
        return true;
    }

    getContent(): string {
        return 'ok';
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

    it('строковые id с «_» не дают общей записи двум разным парам', async () => {
        await bot.use(new StringIdAdapter());
        // При склейке через «_» обе пары дали бы ключ ann_100_200.
        await bot.webhookEvent(JSON.stringify({ user: 'ann_100', chat: '200', text: 'старт' }), {});
        await bot.webhookEvent(JSON.stringify({ user: 'ann', chat: '100_200', text: 'Аня' }), {});
        await bot.webhookEvent(JSON.stringify({ user: 'ann_100', chat: '200', text: 'Аня' }), {});
        await bot.close();
        expect(readUserData(dir, '["ann_100","200"]')).toBe('Аня');
        expect(readUserData(dir, 'ann_100_200')).toBeUndefined();
    });

    it('строковая тема с «_» тоже собирается в JSON-ключ', async () => {
        await bot.use(new StringIdAdapter());
        const key = { user: '42', chat: '100', thread: 't_1' };
        await bot.webhookEvent(JSON.stringify({ ...key, text: 'старт' }), {});
        await bot.webhookEvent(JSON.stringify({ ...key, text: 'Аня' }), {});
        await bot.close();
        expect(readUserData(dir, '["42","100","t_1"]')).toBe('Аня');
    });

    it('личный диалог строкового id с «_» тоже собирается в JSON-ключ', async () => {
        await bot.use(new StringIdAdapter());
        const key = { user: 'ann_100', chat: 'ann_100' };
        await bot.webhookEvent(JSON.stringify({ ...key, text: 'старт' }), {});
        await bot.webhookEvent(JSON.stringify({ ...key, text: 'Аня' }), {});
        await bot.close();
        expect(readUserData(dir, '["ann_100"]')).toBe('Аня');
    });

    it('строковый чат с «_» не путается с темой другого разговора', async () => {
        await bot.use(new StringIdAdapter());
        // (42, '100_200') без темы и (42, 100, тема 200): склейка дала бы 42_100_200 обоим.
        await bot.webhookEvent(JSON.stringify({ user: '42', chat: '100_200', text: 'старт' }), {});
        await bot.webhookEvent(
            JSON.stringify({ user: '42', chat: 100, thread: 200, text: 'Аня' }),
            {},
        );
        await bot.webhookEvent(JSON.stringify({ user: '42', chat: '100_200', text: 'Аня' }), {});
        await bot.close();
        expect(readUserData(dir, '["42","100_200"]')).toBe('Аня');
        expect(readUserData(dir, '42_100_200')).toBeUndefined();
    });

    it('строковые id без «_» сохраняют прежний ключ: личный и групповой', async () => {
        await bot.use(new StringIdAdapter());
        // Личный диалог: ключ — сам id, без JSON.
        await bot.webhookEvent(JSON.stringify({ user: 'ann', text: 'старт' }), {});
        await bot.webhookEvent(JSON.stringify({ user: 'ann', text: 'Аня' }), {});
        // Групповой разговор: прежняя склейка через «_».
        await bot.webhookEvent(JSON.stringify({ user: 'ann', chat: 'room', text: 'старт' }), {});
        await bot.webhookEvent(JSON.stringify({ user: 'ann', chat: 'room', text: 'Аня' }), {});
        await bot.close();
        expect(readUserData(dir, 'ann')).toBe('Аня');
        expect(readUserData(dir, 'ann_room')).toBe('Аня');
    });

    it.each([false, true])('ключ темы и границы JSON при наличии БД %s', async (withDb) => {
        const instance = withDb ? bot : new Bot();
        if (!withDb) {
            instance.setAppConfig({ isLocalStorage: true });
        }
        instance.use(new StringIdAdapter());
        const keys: (string | null)[] = [];
        instance.onTurn({
            beforeTurn: (ctx) => {
                keys.push(ctx.conversationKey);
            },
        });
        instance.addCommand('hello', ['hello'], (_, ctx) => {
            ctx.text = 'ok';
        });
        try {
            for (const input of [
                { user: 'a_b' },
                { user: '["a', chat: 'b"]' },
                { user: '7', chat: 7, thread: 1 },
                { user: '7', thread: 2 },
                { user: '7' },
                { user: '["7","7","1"]' },
            ]) {
                await instance.run('stringid', { ...input, text: 'hello' });
            }
        } finally {
            if (!withDb) {
                await instance.close();
            }
        }
        if (withDb) {
            expect(keys).toEqual(['["a_b"]', '["a_b"]', '7', '7', '7', '["7","7","1"]']);
        } else {
            expect(new Set(keys).size).toBe(keys.length);
        }
    });

    it('пустой userId: предупреждение о потере состояния — один раз на платформу', async () => {
        const warn = jest.fn();
        const testBot = new Bot();
        testBot.setLogger({ log: (): void => {}, error: (): void => {}, warn });
        testBot.setAppConfig({ isLocalStorage: true });
        testBot.use(new StringIdAdapter());
        testBot.initBotController(StepController);
        try {
            await testBot.webhookEvent(
                JSON.stringify({ user: '', chat: '200', text: 'привет' }),
                {},
            );
            await testBot.webhookEvent(
                JSON.stringify({ user: '', chat: '201', text: 'привет' }),
                {},
            );
        } finally {
            await testBot.close();
        }
        const messages = warn.mock.calls.map((call) => String(call[0]));
        expect(messages.filter((text) => text.includes('пустой userId'))).toHaveLength(1);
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
