import { createHash } from 'node:crypto';
import { AppContext, Bot, BotController, BotUnsupportedError } from '../../src';
import {
    AlisaAdapter,
    MarusiaAdapter,
    MaxAdapter,
    MongoAdapter,
    FileAdapter,
    T_ALISA,
    T_MARUSIA,
    T_MAX_APP,
    T_TELEGRAM,
    TelegramAdapter,
    type IAlisaWebhookResponse,
} from '../../src/plugins';
import {
    createMessageHistory,
    DbMessageHistoryStore,
    MemoryMessageHistoryStore,
} from '../../src/extPlugins';
import type { IHistoryMessage, IHistoryScope, IMessageHistoryStore } from '../../src/extPlugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

/**
 * История сообщений. Проверяем контракт store, автоматическую запись
 * turn'ов, пагинацию, retention, правку и сохранение в FileAdapter.
 */
const SCOPE: IHistoryScope = {
    platform: 'alisa',
    conversationKey: 'test',
    userId: 'test',
};

function getContent(query: string, count = 1): string {
    return JSON.stringify({
        meta: {
            locale: 'ru-Ru',
            timezone: 'UTC',
            client_id: 'yandex.searchplugin_local',
            interfaces: { payments: null, account_linking: null, screen: true },
        },
        session: {
            message_id: count,
            session_id: 'local',
            skill_id: 'local_test',
            user_id: 'test',
            new: count === 1,
        },
        request: {
            command: query.toLowerCase(),
            original_utterance: query,
            nlu: {},
            type: 'SimpleUtterance',
        },
        state: { session: {} },
        version: '1.0',
    });
}

/** Адаптер правки: проверяет обработку `message_edited` без сети. */
class EditAdapter extends AlisaAdapter {
    public isVoice = false;
    public setQueryData(query: unknown, controller: BotController): boolean {
        const data = query as { event?: string; text?: string; messageId?: number };
        controller.userId = 'test';
        controller.chatId = null;
        controller.threadId = null;
        controller.messageId = data.messageId ?? 1;
        controller.userCommand = data.text ?? '';
        controller.originalUserCommand = data.text ?? '';
        controller.eventType = data.event === 'edited' ? 'message_edited' : 'message';
        return true;
    }

    /** Транспорт Алисы не нужен: тест проверяет запись истории, а не формат ответа. */
    public async getContent(): Promise<IAlisaWebhookResponse> {
        return 'ok' as unknown as IAlisaWebhookResponse;
    }
}

function message(id: string, at: number, text = id): IHistoryMessage {
    return { id, role: 'user', text, at };
}

describe('MemoryMessageHistoryStore', () => {
    it('сортирует, пагинирует и отдаёт hasMore/nextBefore', async () => {
        const store = new MemoryMessageHistoryStore();
        store.append(SCOPE, [message('a', 1), message('c', 3), message('b', 2)]);

        const page = await store.list(SCOPE, { limit: 2 });
        expect(page.messages.map((item) => item.id)).toEqual(['b', 'c']);
        expect(page.hasMore).toBe(true);
        expect(page.nextBefore).not.toBeNull();

        const older = await store.list(SCOPE, {
            limit: 2,
            ...(page.nextBefore ? { before: page.nextBefore } : {}),
        });
        expect(older.messages.map((item) => item.id)).toEqual(['a']);
        expect(older.hasMore).toBe(false);
        expect(older.nextBefore).toBeNull();
    });

    it('курсор проходит все записи с одинаковым id и временем ровно один раз', async () => {
        const store = new MemoryMessageHistoryStore();
        store.append(SCOPE, [
            message('dup', 1, 'первое'),
            message('dup', 1, 'второе'),
            message('dup', 1, 'третье'),
        ]);

        const newest = await store.list(SCOPE, { limit: 1 });
        const middle = await store.list(SCOPE, { limit: 1, before: newest.nextBefore! });
        const oldest = await store.list(SCOPE, { limit: 1, before: middle.nextBefore! });

        expect(newest.messages[0]?.text).toBe('третье');
        expect(middle.messages[0]?.text).toBe('второе');
        expect(oldest.messages[0]?.text).toBe('первое');
        expect(oldest.hasMore).toBe(false);
        expect(oldest.nextBefore).toBeNull();
    });

    it('курсор сохраняет позицию после вытеснения более старой записи с тем же id', async () => {
        const store = new MemoryMessageHistoryStore();
        store.append(SCOPE, [
            message('dup', 1, 'первое'),
            message('dup', 1, 'второе'),
            message('dup', 1, 'третье'),
        ]);
        const latest = await store.list(SCOPE, { limit: 1 });
        store.trim(SCOPE, { maxMessages: 2, maxAgeMs: 0 });

        const previous = await store.list(SCOPE, { limit: 1, before: latest.nextBefore! });
        expect(previous.messages.map(({ text }) => text)).toEqual(['второе']);
        expect(previous.hasMore).toBe(false);
    });

    it('принимает ID записи как курсор при чтении страницы', async () => {
        const store = new MemoryMessageHistoryStore();
        store.append(SCOPE, [message('a', 1), message('b', 2)]);
        const previous = await store.list(SCOPE, { before: 'b' });
        expect(previous.messages.map(({ id }) => id)).toEqual(['a']);
    });

    it('для положительного лимита меньше единицы возвращает одну запись', async () => {
        const store = new MemoryMessageHistoryStore();
        store.append(SCOPE, [message('a', 1)]);
        expect((await store.list(SCOPE, { limit: 0.5 })).messages).toEqual([message('a', 1)]);
    });

    it('применяет retention по количеству и возрасту', async () => {
        const store = new MemoryMessageHistoryStore();
        store.append(SCOPE, [message('a', 1), message('b', 2), message('c', 3)]);
        store.trim(SCOPE, { maxMessages: 2, maxAgeMs: 0 });
        expect((await store.list(SCOPE)).messages.map((item) => item.id)).toEqual(['b', 'c']);

        const now = Date.now();
        store.append(SCOPE, [message('old', now - 100_000), message('new', now)]);
        store.trim(SCOPE, { maxMessages: 0, maxAgeMs: 10_000 });
        expect((await store.list(SCOPE)).messages.map((item) => item.id)).toEqual(['new']);
    });

    it('не теряет длинную историю при очистке только по возрасту', async () => {
        const store = new MemoryMessageHistoryStore();
        const now = Date.now();
        const count = 140_000;
        store.append(SCOPE, [message('expired', 0)]);
        for (let i = 0; i < count; i++) {
            store.append(SCOPE, [message(String(i), now - count + i)]);
        }

        const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
        try {
            // У первой оставшейся записи at точно равен включительной границе.
            store.trim(SCOPE, { maxMessages: 0, maxAgeMs: count });
        } finally {
            clock.mockRestore();
        }
        const oldest = await store.list(SCOPE, { before: '1', limit: 1 });
        expect(oldest.messages[0]?.id).toBe('0');
        expect(oldest.hasMore).toBe(false);
        const latest = await store.list(SCOPE, { limit: 1 });
        expect(latest.messages[0]?.id).toBe(String(count - 1));
        store.trim(SCOPE, { maxMessages: 2.5, maxAgeMs: 0 });
        const previous = await store.list(SCOPE, { before: latest.nextBefore! });
        expect(previous.messages.map(({ id }) => id)).toEqual([String(count - 2)]);
        expect(previous.hasMore).toBe(false);
    });

    it('обновляет, удаляет и очищает записи', async () => {
        const store = new MemoryMessageHistoryStore();
        store.append(SCOPE, [message('a', 1), message('b', 2)]);

        expect(store.update(SCOPE, 'a', { text: 'new' })).toBe(true);
        expect(store.update(SCOPE, 'missing', { text: 'x' })).toBe(false);
        expect((await store.list(SCOPE)).messages[0]?.text).toBe('new');

        expect(store.delete(SCOPE, 'a')).toBe(true);
        expect(store.delete(SCOPE, 'a')).toBe(false);
        expect((await store.list(SCOPE)).messages.map((item) => item.id)).toEqual(['b']);

        store.clear(SCOPE);
        expect((await store.list(SCOPE)).messages).toEqual([]);
    });

    it('ограничивает число разговоров через LRU', async () => {
        const store = new MemoryMessageHistoryStore({ maxConversations: 1 });
        store.append(SCOPE, [message('a', 1)]);
        store.append({ ...SCOPE, conversationKey: 'other' }, [message('b', 1)]);

        expect((await store.list(SCOPE)).messages).toEqual([]);
        expect((await store.list({ ...SCOPE, conversationKey: 'other' })).messages).toHaveLength(1);
    });

    it('чтение обновляет LRU: прочитанный разговор не вытесняется', async () => {
        const store = new MemoryMessageHistoryStore({ maxConversations: 2 });
        store.append(SCOPE, [message('a', 1)]);
        store.append({ ...SCOPE, conversationKey: 'other' }, [message('b', 1)]);
        await store.list(SCOPE);
        store.append({ ...SCOPE, conversationKey: 'third' }, [message('c', 1)]);

        expect((await store.list(SCOPE)).messages).toHaveLength(1);
        expect((await store.list({ ...SCOPE, conversationKey: 'other' })).messages).toEqual([]);
    });

    it('не смешивает платформы с одинаковым ключом', async () => {
        const store = new MemoryMessageHistoryStore();
        store.append(SCOPE, [message('a', 1)]);
        store.append({ ...SCOPE, platform: 'telegram' }, [message('b', 1)]);

        expect((await store.list(SCOPE)).messages.map((item) => item.id)).toEqual(['a']);
        expect(
            (await store.list({ ...SCOPE, platform: 'telegram' })).messages.map((item) => item.id),
        ).toEqual(['b']);
    });
});

describe('createMessageHistory: автоматическая запись turn', () => {
    let bot: Bot;
    let tempDir: string;

    beforeEach(() => {
        tempDir = createTestDir('messageHistory');
        bot = new Bot();
        bot.setAppConfig({ isLocalStorage: true, json: tempDir });
        bot.setLogger({ error: () => {}, warn: () => {}, log: () => {} });
        bot.use(new AlisaAdapter());
    });

    afterEach(async () => {
        await bot.close();
        await removeTestDir(tempDir);
    });

    it('bot.close сохраняет обе фоновые записи до отключения БД', async () => {
        bot.use(new FileAdapter());
        await bot.connect();
        const db = bot.getAppContext().database.adapter!;
        let release!: () => void;
        const pending = new Promise<boolean>((resolve) => {
            release = (): void => resolve(true);
        });
        const ensure = jest.spyOn(db, 'ensureSchema').mockReturnValueOnce(pending);
        const history = createMessageHistory({ awaitWrites: false });
        bot.use(history.plugin);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'ответ';
        });
        await bot.run(T_ALISA, getContent('привет'));
        const closing = bot.close();
        // Запись вопроса ещё ждёт схему, ответ стоит за ней в очереди разговора.
        await new Promise<void>((resolve) => setImmediate(resolve));
        release();
        await closing;
        expect(ensure).toHaveBeenCalledTimes(1);

        const reader = new Bot()
            .setLogger({ error: jest.fn(), warn: jest.fn() })
            .setAppConfig({ json: tempDir })
            .use(new FileAdapter());
        try {
            await reader.connect();
            const store = new DbMessageHistoryStore(reader.getAppContext());
            const page = await store.list(SCOPE);
            expect(page.messages.map((item) => item.text)).toEqual(['привет', 'ответ']);
        } finally {
            await reader.close();
        }
    });

    it('использует ключ истории для чтения в обработчике и для обеих записей', async () => {
        const conversationKey = jest.fn(() => 'workspace');
        const history = createMessageHistory({ conversationKey });
        bot.setAppConfig({ conversationKey: () => 'session' });
        bot.use(history.plugin);
        bot.addCommand('history', ['история'], async (_, ctx) => {
            ctx.text = (await history.latest(ctx)).map((item) => item.text).join(', ');
        });
        await bot.run(T_ALISA, getContent('история'));

        const records = await history.latest({ ...SCOPE, conversationKey: 'workspace' });
        expect(records.map(({ role, text }) => [role, text])).toEqual([
            ['user', 'история'],
            ['assistant', 'история'],
        ]);
        expect(await history.latest({ ...SCOPE, conversationKey: 'session' })).toEqual([]);
        expect(conversationKey).toHaveBeenCalledTimes(1);
    });

    it('пустой ключ плагина отключает запись для запроса с ключом сессии', async () => {
        const history = createMessageHistory({ conversationKey: () => '' });
        bot.use(history.plugin);
        bot.addCommand('hello', ['hello'], (_, ctx) => {
            ctx.text = 'ответ';
        });
        await bot.run(T_ALISA, getContent('hello'));
        expect(await history.latest(SCOPE)).toEqual([]);
    });

    it.each([
        ['memory', T_ALISA],
        ['file', T_ALISA],
        ['memory', T_MARUSIA],
        ['file', T_MARUSIA],
    ])(
        'разные голосовые сессии не теряют записи и страницы: %s / %s',
        async (backend, platform) => {
            bot.use(new MarusiaAdapter());
            const scope = { ...SCOPE, platform };
            bot.use(new FileAdapter());
            await bot.connect();
            const history = createMessageHistory({
                store:
                    backend === 'memory'
                        ? new MemoryMessageHistoryStore()
                        : new DbMessageHistoryStore(bot.getAppContext()),
            });
            bot.use(history.plugin);
            bot.use((ctx) => {
                ctx.text = 'ответ';
                ctx.isEnd = true;
            });
            await bot.run(
                platform,
                getContent('первое').replace('"session_id":"local"', '"session_id":"one"'),
            );
            await bot.run(
                platform,
                getContent('второе').replace('"session_id":"local"', '"session_id":"two"'),
            );
            const messages = await history.latest(scope, 10);
            expect(messages).toHaveLength(4);
            expect(new Set(messages.map((item) => item.id)).size).toBe(4);
            const page = await history.list(scope, { limit: 2 });
            const older = await history.list(scope, { limit: 2, before: page.nextBefore! });
            expect(older.messages.map((item) => item.text)).toEqual(['первое', 'ответ']);
        },
    );

    it('MAX обновляет историю правкой без отдельного addEvent', async () => {
        bot.use(new MaxAdapter());
        const history = createMessageHistory({ store: new MemoryMessageHistoryStore() });
        bot.use(history.plugin);
        bot.use((ctx) => {
            ctx.skipAutoReply = true;
            ctx.isEnd = true;
        });
        const message = {
            sender: { user_id: 9 },
            recipient: { chat_id: 42 },
            body: { mid: 'mid', text: 'старое' },
        };
        await bot.run(T_MAX_APP, { update_type: 'message_created', timestamp: 1, message });
        await bot.run(T_MAX_APP, {
            update_type: 'message_edited',
            timestamp: 2,
            message: { ...message, body: { mid: 'mid', text: 'новое' } },
        });
        const messages = await history.latest({ platform: T_MAX_APP, conversationKey: '9_42' }, 10);
        expect(messages).toHaveLength(1);
        expect(messages[0]?.text).toBe('новое');
    });

    it('записывает входящее и ответ, handler видит текущее сообщение', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            trimEvery: 1,
        });
        bot.use(history.plugin);
        let seenInHandler: readonly IHistoryMessage[] = [];
        let currentRecorded: boolean | null = null;
        bot.addCommand('hello', ['привет'], async (_, ctx) => {
            seenInHandler = await history.latest(ctx, 10);
            currentRecorded = history.hasCurrentIncoming?.(ctx) ?? null;
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));

        expect(seenInHandler.map((item) => item.text)).toEqual(['привет']);
        // latest() дождался очереди записи — признак текущего входящего уже стоит.
        expect(currentRecorded).toBe(true);
        const messages = await history.latest(SCOPE, 10);
        expect(messages.map((item) => [item.role, item.text])).toEqual([
            ['user', 'привет'],
            ['assistant', 'Ответ'],
        ]);
    });

    it('записывает медиа с подписью и /start по умолчанию', async () => {
        bot.use(new TelegramAdapter('1:t', { telegram_webhook_reply: true }));
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            trimEvery: 1,
        });
        bot.use(history.plugin);
        bot.use((ctx) => {
            ctx.text = 'Ответ';
        });
        const user = { id: 7, is_bot: false, first_name: 'U' };
        const chat = { id: 7, type: 'private' };
        await bot.run(T_TELEGRAM, {
            update_id: 1,
            message: {
                message_id: 10,
                from: user,
                chat,
                photo: [{ file_id: 'photo', width: 1, height: 1 }],
                caption: 'фото',
            },
        });
        await bot.run(T_TELEGRAM, {
            update_id: 2,
            message: { message_id: 11, from: user, chat, text: '/start promo' },
        });

        const messages = await history.latest({ platform: T_TELEGRAM, conversationKey: '7' }, 10);
        expect(messages.map((item) => [item.role, item.text, item.eventType])).toEqual([
            ['user', 'фото', 'photo'],
            ['assistant', 'Ответ', 'photo'],
            ['user', '/start promo', 'start'],
            ['assistant', 'Ответ', 'start'],
        ]);
    });

    it('hasCurrentIncoming подтверждает входящее в handler и выключенную запись', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            trimEvery: 1,
            record: { incoming: false },
        });
        bot.use(history.plugin);
        let hasIncoming: boolean | null = null;
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            hasIncoming = history.hasCurrentIncoming?.(ctx) ?? null;
            ctx.text = 'Ответ';
        });
        await bot.run(T_ALISA, getContent('привет'));
        expect(hasIncoming).toBe(false);
    });

    it('записывает ответ middleware (turn skipped, но текст доставлен)', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            trimEvery: 1,
        });
        bot.use(history.plugin);
        bot.use((ctx) => {
            ctx.text = 'Ответ middleware';
            ctx.isEnd = true;
        });
        await bot.run(T_ALISA, getContent('привет'));

        const messages = await history.latest(SCOPE, 10);
        expect(messages.map((item) => [item.role, item.text])).toEqual([
            ['user', 'привет'],
            ['assistant', 'Ответ middleware'],
        ]);
    });

    it('не записывает ответ при skipAutoReply', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            trimEvery: 1,
        });
        bot.use(history.plugin);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Не доставлено';
            ctx.skipAutoReply = true;
        });
        await bot.run(T_ALISA, getContent('привет'));

        const messages = await history.latest(SCOPE, 10);
        expect(messages.map((item) => [item.role, item.text])).toEqual([['user', 'привет']]);
    });

    it('не записывает ответ, который адаптер пометил недоставленным', async () => {
        class ReplyFailedAdapter extends AlisaAdapter {
            public setQueryData(_query: unknown, controller: BotController): boolean {
                controller.userId = 'test';
                controller.chatId = null;
                controller.threadId = null;
                controller.messageId = 1;
                controller.userCommand = 'привет';
                controller.originalUserCommand = 'привет';
                controller.eventType = 'message';
                return true;
            }

            /** Транспорт Алисы не нужен: важна только пометка о недоставке. */
            public async getContent(controller: BotController): Promise<IAlisaWebhookResponse> {
                controller.platformOptions.sendFailed = true;
                return 'ok' as unknown as IAlisaWebhookResponse;
            }
        }
        bot.use(new ReplyFailedAdapter());
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            trimEvery: 1,
        });
        bot.use(history.plugin);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });
        await bot.run(T_ALISA, getContent('привет'));

        const messages = await history.latest(SCOPE, 10);
        expect(messages.map((item) => [item.role, item.text])).toEqual([['user', 'привет']]);
    });

    it('не записывает ответ при ошибке turn', async () => {
        class ContentFailedAdapter extends AlisaAdapter {
            public setQueryData(_query: unknown, controller: BotController): boolean {
                controller.userId = 'test';
                controller.chatId = null;
                controller.threadId = null;
                controller.messageId = 1;
                controller.userCommand = 'привет';
                controller.originalUserCommand = 'привет';
                controller.eventType = 'message';
                return true;
            }

            public getContent(): Promise<IAlisaWebhookResponse> {
                throw new Error('content boom');
            }
        }
        bot.use(new ContentFailedAdapter());
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            trimEvery: 1,
        });
        bot.use(history.plugin);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });
        // Адаптер не сформировал ответ: «Ответ» пользователю не доставлен.
        await expect(bot.run(T_ALISA, getContent('привет'))).rejects.toThrow('content boom');

        const messages = await history.latest(SCOPE, 10);
        expect(messages.map((item) => [item.role, item.text])).toEqual([['user', 'привет']]);
    });

    it('пагинирует историю и сохраняет порядок', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            trimEvery: 1,
        });
        bot.use(history.plugin);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = `Ответ ${ctx.userCommand}`;
        });

        for (let index = 1; index <= 3; index += 1) {
            await bot.run(T_ALISA, getContent('привет', index));
        }

        const all = await history.list(SCOPE, { limit: 10 });
        expect(all.messages.map((item) => item.text)).toEqual([
            'привет',
            'Ответ привет',
            'привет',
            'Ответ привет',
            'привет',
            'Ответ привет',
        ]);
        const newest = await history.list(SCOPE, { limit: 2 });
        expect(newest.messages.map((item) => item.text)).toEqual(['привет', 'Ответ привет']);
        expect(newest.hasMore).toBe(true);

        const older = await history.list(SCOPE, {
            limit: 2,
            ...(newest.nextBefore ? { before: newest.nextBefore } : {}),
        });
        expect(older.messages.map((item) => item.text)).toEqual(['привет', 'Ответ привет']);
    });

    it('ограничивает счётчики при потоке коротких разговоров и вытесняет старые', async () => {
        const trim = jest.fn();
        const history = createMessageHistory({
            store: {
                append: () => {},
                trim,
                list: async () => ({ messages: [], hasMore: false, nextBefore: null }),
            },
            maxConversations: 4,
            trimEvery: 3,
        });
        bot.use(history.plugin);
        for (let i = 0; i < 100; i++) {
            await history.append(
                { ...SCOPE, conversationKey: `short-${i}` },
                { role: 'user', text: 'hello' },
            );
        }
        // Каждый новый разговор сразу получает retention.
        expect(trim).toHaveBeenCalledTimes(100);

        const before = trim.mock.calls.length;
        await history.append(
            { ...SCOPE, conversationKey: 'short-0' },
            { role: 'user', text: 'again' },
        );
        // Старый разговор вытеснен из кольца: снова считается новым и получает trim.
        expect(trim).toHaveBeenCalledTimes(before + 1);
        await history.append(
            { ...SCOPE, conversationKey: 'short-0' },
            { role: 'user', text: 'again' },
        );
        // Теперь счётчик живой (1 из trimEvery=3): повтор trim не запускает.
        expect(trim).toHaveBeenCalledTimes(before + 1);
        await history.close();
    });

    it('flush ждёт снимок очереди и не зависает при новых записях', async () => {
        const gates: Array<() => void> = [];
        const store: IMessageHistoryStore = {
            append: () =>
                new Promise<void>((resolve) => {
                    gates.push(resolve);
                }),
            trim: () => {},
            list: async () => ({ messages: [], hasMore: false, nextBefore: null }),
        };
        const history = createMessageHistory({ store });
        bot.use(history.plugin);

        const first = history.append(SCOPE, { role: 'user', text: 'first' });
        const flushing = history.flush();
        const second = history.append(
            { ...SCOPE, conversationKey: 'second' },
            { role: 'user', text: 'second' },
        );

        // Обе записи уже в очереди; flush снял только первую.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(gates).toHaveLength(2);

        gates[0]?.();
        await expect(flushing).resolves.toBeUndefined();

        gates[1]?.();
        await Promise.all([first, second]);
    });

    it('дробный maxConversations округляется вниз: 2.9 сохраняет только два разговора', async () => {
        const trim = jest.fn();
        const store: IMessageHistoryStore = {
            append: () => {},
            trim,
            list: async () => ({ messages: [], hasMore: false, nextBefore: null }),
        };
        const history = createMessageHistory({ store, maxConversations: 2.9, trimEvery: 3 });
        bot.use(history.plugin);
        for (const key of ['a', 'b', 'c']) {
            await history.append({ ...SCOPE, conversationKey: key }, { role: 'user', text: key });
        }
        const before = trim.mock.calls.length;
        await history.append({ ...SCOPE, conversationKey: 'a' }, { role: 'user', text: 'again' });
        // При лимите 2 разговор «a» вытеснен третьим и снова считается новым.
        expect(trim).toHaveBeenCalledTimes(before + 1);
        await history.close();
    });

    it.each([0.5, Number.POSITIVE_INFINITY])(
        'невалидный maxConversations=%s даёт конечный предел 1000, а не безграничное кольцо',
        async (maxConversations) => {
            const trim = jest.fn();
            const store: IMessageHistoryStore = {
                append: () => {},
                trim,
                list: async () => ({ messages: [], hasMore: false, nextBefore: null }),
            };
            const history = createMessageHistory({ store, maxConversations, trimEvery: 10 });
            bot.use(history.plugin);
            for (let i = 0; i <= 1000; i++) {
                await history.append(
                    { ...SCOPE, conversationKey: `k-${i}` },
                    { role: 'user', text: 'hello' },
                );
            }
            const before = trim.mock.calls.length;
            await history.append(
                { ...SCOPE, conversationKey: 'k-0' },
                { role: 'user', text: 'again' },
            );
            // Первый разговор вытеснен из кольца на 1000 записей — trim срабатывает снова.
            expect(trim).toHaveBeenCalledTimes(before + 1);
            await history.close();
        },
    );

    it('не удерживает изменяемый адрес вызывающего кода в кольце счётчиков', async () => {
        const error = jest.fn();
        bot.setLogger({ log: () => {}, warn: () => {}, error });
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            maxConversations: 1,
        });
        bot.use(history.plugin);
        const target = { ...SCOPE };
        await history.append(target, { role: 'user', text: 'hello' });
        target.platform = 'telegram';
        target.conversationKey = 'other';
        await history.append(target, { role: 'user', text: 'next' });
        expect(error).not.toHaveBeenCalled();
        expect((await history.latest(target, 1))[0]?.text).toBe('next');
    });

    it('очищает новый и вытесненный разговор сразу, а активный — с заданным интервалом', async () => {
        const store = new MemoryMessageHistoryStore({ maxConversations: 10 });
        const trim = jest.spyOn(store, 'trim');
        const history = createMessageHistory({
            store,
            maxConversations: 1,
            trimEvery: 3,
            maxMessages: 1,
        });
        bot.use(history.plugin);
        const append = (scope: IHistoryScope): Promise<void> =>
            history.append(scope, { role: 'user', text: 'hello' });
        await append(SCOPE);
        expect(trim).toHaveBeenCalledTimes(1);
        await append(SCOPE);
        await append(SCOPE);
        expect(trim).toHaveBeenCalledTimes(1);
        await append(SCOPE);
        expect(trim).toHaveBeenCalledTimes(2);
        const other = { ...SCOPE, conversationKey: 'other' };
        for (let i = 0; i < 10; i++) {
            await append(other);
            await append(SCOPE);
        }
        expect((await store.list(SCOPE)).messages).toHaveLength(1);
        expect((await store.list(other)).messages).toHaveLength(1);
    });

    it('применяет retention после trimEvery turn', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            maxMessages: 2,
            trimEvery: 1,
        });
        bot.use(history.plugin);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, getContent('привет'));
        await bot.run(T_ALISA, getContent('привет'));

        const messages = await history.latest(SCOPE, 10);
        expect(messages).toHaveLength(2);
        expect(messages.map((item) => item.role)).toEqual(['user', 'assistant']);
    });

    it('правка обновляет запись, а не добавляет дубль', async () => {
        bot.use(new EditAdapter());
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            trimEvery: 1,
        });
        bot.use(history.plugin);
        bot.addCommand('hello', ['старое'], (_, ctx) => {
            ctx.text = 'Ответ';
        });

        await bot.run(T_ALISA, JSON.stringify({ event: 'message', text: 'старое', messageId: 7 }));
        bot.addCommand('hello', ['новое'], (_, ctx) => {
            ctx.text = '';
        });
        await bot.run(T_ALISA, JSON.stringify({ event: 'edited', text: 'новое', messageId: 7 }));

        const messages = await history.latest(SCOPE, 10);
        const userMessages = messages.filter((item) => item.role === 'user');
        expect(userMessages).toHaveLength(1);
        expect(userMessages[0]?.text).toBe('новое');
    });

    it('ошибка store логируется и не ломает ответ', async () => {
        const logError = jest.fn();
        bot.setLogger({ error: logError, warn: () => {}, log: () => {} });
        const store: IMessageHistoryStore = {
            append: () => {
                throw new Error('store down');
            },
            list: async () => ({ messages: [], hasMore: false, nextBefore: null }),
            trim: () => {},
        };
        const history = createMessageHistory({ store, awaitWrites: true });
        bot.use(history.plugin);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });

        const response = (await bot.run(T_ALISA, getContent('привет'))) as {
            response?: { text?: string };
        };
        expect(response.response?.text).toBe('Ответ');

        expect(logError).toHaveBeenCalled();
        expect((await history.latest(SCOPE)).length).toBe(0);
    });

    it('переполнение maxPendingWrites отбрасывает запись и не ломает ответ', async () => {
        const logError = jest.fn();
        bot.setLogger({ error: logError, warn: () => {}, log: () => {} });
        // Первая запись (входящее) держится открытой: вторая при этом обязана упасть в отказ.
        let releaseAppend!: () => void;
        const gate = new Promise<void>((resolve) => {
            releaseAppend = resolve;
        });
        const collected: IHistoryMessage[] = [];
        const store: IMessageHistoryStore = {
            append: (_scope, messages) => {
                collected.push(...messages);
                return gate;
            },
            list: async () => ({
                messages: [...collected].sort((a, b) => a.at - b.at),
                hasMore: false,
                nextBefore: null,
            }),
            trim: () => {},
        };
        const history = createMessageHistory({ store, maxPendingWrites: 1, awaitWrites: true });
        bot.use(history.plugin);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });

        const running = bot.run(T_ALISA, getContent('привет'));
        // Ждём, пока afterSave упрётся в полный лимит очереди (отброшенный исходящий).
        for (let i = 0; i < 50 && logError.mock.calls.length === 0; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        releaseAppend();
        expect(await running).toBeTruthy();

        expect(logError.mock.calls.some((call) => String(call[0]).includes('переполнена'))).toBe(
            true,
        );
        // Исходящий ответ отброшен — в истории только входящее сообщение.
        const messages = await history.latest(SCOPE, 10);
        expect(messages.map((item) => item.role)).toEqual(['user']);
    });

    it('close снимает таймер чтения после завершения хода и игнорирует позднюю ошибку store', async () => {
        let rejectRead!: (error: Error) => void;
        const logError = jest.fn();
        bot.setLogger({ error: logError });
        const list = jest.fn(
            (): Promise<never> =>
                new Promise<never>((_, reject) => {
                    rejectRead = reject;
                }),
        );
        const history = createMessageHistory({
            store: { append: jest.fn(), trim: jest.fn(), list },
            storeTimeoutMs: 5000,
        });
        bot.use(history.plugin);
        jest.useFakeTimers();
        try {
            const read = history.latest(SCOPE);
            await Promise.resolve();
            expect(list).toHaveBeenCalledTimes(1);
            expect(jest.getTimerCount()).toBe(1);
            await history.close();
            expect(jest.getTimerCount()).toBe(0);
            await expect(read).resolves.toEqual([]);
            rejectRead(new Error('late'));
            await Promise.resolve();
            expect(logError).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
    });

    it('зависший store не удерживает turn дольше storeTimeoutMs', async () => {
        const logError = jest.fn();
        bot.setLogger({ error: logError, warn: () => {}, log: () => {} });
        const store: IMessageHistoryStore = {
            // Провайдер никогда не отвечает: turn обязан завершиться по таймауту.
            append: () => new Promise<void>(() => {}),
            list: async () => ({ messages: [], hasMore: false, nextBefore: null }),
            trim: () => {},
        };
        const history = createMessageHistory({ store, storeTimeoutMs: 20, awaitWrites: true });
        bot.use(history.plugin);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });

        expect(await bot.run(T_ALISA, getContent('привет'))).toBeTruthy();

        expect(
            logError.mock.calls.some((call) => String(call[0]).includes('не ответил за 20 мс')),
        ).toBe(true);
    });

    it('без sessionKey ничего не пишет', async () => {
        const store = new MemoryMessageHistoryStore();
        const history = createMessageHistory({ store });
        bot.use(history.plugin);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Ответ';
        });
        // Пустой userId → conversationKey = null.
        const adapter = new AlisaAdapter();
        jest.spyOn(adapter, 'setQueryData').mockImplementation((_query, controller) => {
            controller.userId = null;
            controller.userCommand = 'привет';
            controller.originalUserCommand = 'привет';
            return true;
        });
        bot.use(adapter);

        await bot.run(T_ALISA, getContent('привет'));

        expect((await store.list({ platform: 'alisa', conversationKey: '' })).messages).toEqual([]);
        expect((await store.list(SCOPE)).messages).toEqual([]);
    });
});

describe('createMessageHistory: правила хранения на ручном API', () => {
    let bot: Bot;
    let tempDir: string;

    beforeEach(() => {
        tempDir = createTestDir('messageHistoryRules');
        bot = new Bot();
        bot.setAppConfig({ isLocalStorage: true, json: tempDir });
        bot.setLogger({ error: () => {}, warn: () => {} });
    });

    afterEach(async () => {
        await bot.close();
        await removeTestDir(tempDir);
    });

    it('update обрезает текст по maxTextChars', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            maxTextChars: 5,
        });
        bot.use(history.plugin);
        await history.append(SCOPE, { role: 'user', text: 'старое' });
        const [stored] = await history.latest(SCOPE, 1);
        await history.update(SCOPE, stored!.id, { text: 'очень длинный текст' });

        const [updated] = await history.latest(SCOPE, 1);
        expect(updated?.text).toBe('очень');
    });

    it('maxTextChars не разрезает суррогатную пару', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            maxTextChars: 2,
        });
        bot.use(history.plugin);
        await history.append(SCOPE, { role: 'user', text: 'a😀b' });

        const [stored] = await history.latest(SCOPE, 1);
        expect(stored?.text).toBe('a');
    });

    it('maxTextChars: Infinity даёт значение по умолчанию 4096, а не безграничный текст', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            maxTextChars: Infinity,
        });
        bot.use(history.plugin);
        await history.append(SCOPE, { role: 'user', text: 'x'.repeat(5000) });

        const [stored] = await history.latest(SCOPE, 1);
        expect(stored?.text).toHaveLength(4096);
    });

    it('maxTextChars: положительная дробь округляется до 1, а не обнуляет текст', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            maxTextChars: 0.5,
        });
        bot.use(history.plugin);
        await history.append(SCOPE, { role: 'user', text: 'abc' });

        const [stored] = await history.latest(SCOPE, 1);
        expect(stored?.text).toBe('a');
    });

    it('storeTimeoutMs: Infinity означает без таймаута, а не 1 мс', async () => {
        const logError = jest.fn();
        bot.setLogger({ error: logError, warn: () => {}, log: () => {} });
        let releaseAppend: (() => void) | null = null;
        const store: IMessageHistoryStore = {
            append: () =>
                new Promise<void>((resolve) => {
                    releaseAppend = resolve;
                }),
            list: async () => ({ messages: [], hasMore: false, nextBefore: null }),
            trim: () => {},
        };
        const history = createMessageHistory({ store, storeTimeoutMs: Infinity });
        bot.use(history.plugin);
        let settled = false;
        const pending = history.append(SCOPE, { role: 'user', text: 'hi' }).then(() => {
            settled = true;
        });

        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(settled).toBe(false);
        expect(logError).not.toHaveBeenCalled();

        releaseAppend!();
        await pending;
    });

    it('storeTimeoutMs: положительная дробь округляется до 1 мс, а не отключает таймаут', async () => {
        const logError = jest.fn();
        bot.setLogger({ error: logError, warn: () => {}, log: () => {} });
        const store: IMessageHistoryStore = {
            append: () => new Promise<void>(() => {}),
            list: async () => ({ messages: [], hasMore: false, nextBefore: null }),
            trim: () => {},
        };
        const history = createMessageHistory({ store, storeTimeoutMs: 0.5 });
        bot.use(history.plugin);

        await expect(history.append(SCOPE, { role: 'user', text: 'hi' })).rejects.toThrow(
            'не ответил за 1 мс',
        );
        expect(
            logError.mock.calls.some((call) => String(call[0]).includes('не ответил за 1 мс')),
        ).toBe(true);
    });

    it('привязывает срок хранения к часам, не к числу записей и явным датам', async () => {
        const clock = jest.spyOn(Date, 'now').mockReturnValue(10_000);
        try {
            const history = createMessageHistory({
                store: new MemoryMessageHistoryStore(),
                maxAgeMs: 5,
            });
            bot.use(history.plugin);
            await history.append(SCOPE, { text: 'импорт с явной датой', role: 'user', at: 20_000 });
            const other = { ...SCOPE, conversationKey: 'second' };
            for (let i = 0; i < 12; i++) {
                await history.append(other, { text: String(i), role: 'user' });
            }
            const entries = await history.latest(other, 12);
            expect(entries.map((entry) => entry.at)).toEqual(Array<number>(12).fill(10_000));
            expect(entries.map((entry) => entry.text)).toEqual(
                Array.from({ length: 12 }, (_, i) => String(i)),
            );
            clock.mockReturnValue(10_005);
            expect(await history.latest(other, 12)).toHaveLength(12);
            clock.mockReturnValue(10_006);
            expect(await history.latest(other, 12)).toEqual([]);
            expect((await history.latest(SCOPE))[0]?.at).toBe(20_000);
        } finally {
            clock.mockRestore();
        }
    });

    it('list не отдаёт сообщения старше maxAgeMs без ожидания trim', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            maxAgeMs: 1_000,
        });
        bot.use(history.plugin);
        await history.append(SCOPE, { role: 'user', text: 'просрочено', at: Date.now() - 5_000 });
        await history.append(SCOPE, { role: 'user', text: 'свежее' });

        const messages = await history.latest(SCOPE, 10);
        expect(messages.map((item) => item.text)).toEqual(['свежее']);
    });

    it('list при maxAgeMs не отдаёт hasMore и nextBefore, если живых сообщений нет', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            maxAgeMs: 1_000,
        });
        bot.use(history.plugin);
        for (let i = 0; i < 5; i++) {
            await history.append(SCOPE, {
                role: 'user',
                text: `старое ${i}`,
                at: Date.now() - 5_000 - i,
            });
        }

        // Возрастной фильтр применяется до пагинации: страница пустая и страниц больше нет.
        const page = await history.list(SCOPE, { limit: 2 });
        expect(page).toEqual({ messages: [], hasMore: false, nextBefore: null });
    });

    it('list при maxAgeMs пагинирует только живые сообщения', async () => {
        const history = createMessageHistory({
            store: new MemoryMessageHistoryStore(),
            maxAgeMs: 1_000,
        });
        bot.use(history.plugin);
        await history.append(SCOPE, { role: 'user', text: 'старое', at: Date.now() - 5_000 });
        await history.append(SCOPE, { role: 'user', text: 'свежее 1' });
        await history.append(SCOPE, { role: 'user', text: 'свежее 2' });

        const page = await history.list(SCOPE, { limit: 2 });
        expect(page.messages.map((item) => item.text)).toEqual(['свежее 1', 'свежее 2']);
        expect(page.hasMore).toBe(false);
        expect(page.nextBefore).toBeNull();
    });

    it('явный minAt фильтрует и без maxAgeMs', async () => {
        const history = createMessageHistory({ store: new MemoryMessageHistoryStore() });
        bot.use(history.plugin);
        await history.append(SCOPE, { role: 'user', text: 'старое', at: 1 });
        await history.append(SCOPE, { role: 'user', text: 'новое' });

        const page = await history.list(SCOPE, { limit: 10, minAt: Date.now() - 1_000 });
        expect(page.messages.map((item) => item.text)).toEqual(['новое']);
    });

    it('сторонний store без поддержки minAt: плагин сам отсекает старые сообщения', async () => {
        const fresh: IHistoryMessage = { id: 'new', role: 'user', text: 'новое', at: Date.now() };
        const old: IHistoryMessage = { id: 'old', role: 'user', text: 'старое', at: 1 };
        const store: IMessageHistoryStore = {
            append: () => {},
            list: async () => ({ messages: [old, fresh], hasMore: false, nextBefore: null }),
            trim: () => {},
        };
        const history = createMessageHistory({ store, maxAgeMs: 1_000 });
        bot.use(history.plugin);

        const page = await history.list(SCOPE, { limit: 10 });
        expect(page.messages.map((item) => item.id)).toEqual(['new']);
    });
});

describe('DbMessageHistoryStore', () => {
    let tempDir: string;
    let bot: Bot;

    beforeEach(async () => {
        tempDir = createTestDir('messageHistoryDb');
        bot = new Bot();
        bot.setAppConfig({ json: tempDir, isLocalStorage: false });
        bot.setLogger({ error: () => {}, warn: () => {}, log: () => {} });
        bot.use(new FileAdapter());
        await bot.connect();
    });

    afterEach(async () => {
        await bot.close();
        await removeTestDir(tempDir);
    });

    it('вызывает ensureSchema с адаптером в this и разделяет подготовку между запросами', async () => {
        const adapter = bot.getAppContext().database.adapter!;
        const ensure = jest.spyOn(adapter, 'ensureSchema').mockImplementation(function (
            this: typeof adapter,
        ) {
            expect(this).toBe(adapter);
            return true;
        });
        const store = new DbMessageHistoryStore(bot.getAppContext());
        await Promise.all([store.list(SCOPE), store.list(SCOPE)]);
        expect(ensure).toHaveBeenCalledTimes(1);
        expect(ensure.mock.contexts[0]).toBe(adapter);
    });

    it('не переносит в новую БД ни начатую запись, ни запись из очереди истории', async () => {
        const store = new DbMessageHistoryStore(bot.getAppContext());
        const history = createMessageHistory({ store });
        bot.use(history.plugin);
        const started = store.append(SCOPE, [message('old', 1)]);
        const queued = history.append(SCOPE, { text: 'из очереди', role: 'user' });
        const next = new FileAdapter();
        const insert = jest.spyOn(next, 'insert');
        bot.use(next);
        await Promise.all([
            expect(started).rejects.toThrow('БД'),
            expect(queued).rejects.toThrow('БД'),
        ]);
        expect(insert).not.toHaveBeenCalled();
        await history.append(SCOPE, { text: 'новая запись', role: 'user' });
        expect((await history.latest(SCOPE)).map((item) => item.text)).toEqual(['новая запись']);
    });

    it('не переносит ответ в другую БД при смене адаптера в обработчике', async () => {
        const next = new FileAdapter();
        const insert = jest.spyOn(next, 'insert');
        bot.use(new AlisaAdapter());
        bot.setAppConfig({ isLocalStorage: true });
        const history = createMessageHistory({ record: { incoming: false } });
        bot.use(history.plugin);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            bot.use(next);
            ctx.text = 'ответ';
        });
        await bot.run(T_ALISA, getContent('привет'));
        await history.flush();
        expect(insert).not.toHaveBeenCalled();
        await bot.run(T_ALISA, getContent('привет', 2));
        expect(insert).toHaveBeenCalledTimes(1);
    });

    it.each(['update', 'delete', 'clear', 'trim'] as const)(
        'не продолжает %s после смены БД между чтением и записью',
        async (operation) => {
            const first = bot.getAppContext().database.adapter!;
            const next = new FileAdapter();
            const update = jest.spyOn(next, 'update');
            const remove = jest.spyOn(next, 'remove');
            const store = new DbMessageHistoryStore(bot.getAppContext());
            jest.spyOn(first, 'select').mockImplementation(async () => {
                bot.use(next);
                return { status: true, data: [{ id: 'a', role: 'user', at: '1', text: 'текст' }] };
            });
            const operations = {
                update: (): Promise<boolean> => store.update(SCOPE, 'a', { text: 'изменено' }),
                delete: (): Promise<boolean> => store.delete(SCOPE, 'a'),
                clear: (): Promise<void> => store.clear(SCOPE),
                trim: (): Promise<void> => store.trim(SCOPE, { maxAgeMs: 1, maxMessages: 0 }),
            };
            await expect(operations[operation]()).rejects.toThrow('БД');
            expect(update).not.toHaveBeenCalled();
            expect(remove).not.toHaveBeenCalled();
        },
    );

    it('готовит схему истории заново при повторной регистрации того же адаптера', async () => {
        const adapter = bot.getAppContext().database.adapter!;
        const store = new DbMessageHistoryStore(bot.getAppContext());
        const ensure = jest.spyOn(adapter, 'ensureSchema');
        await store.list(SCOPE);
        bot.clearUse().use(adapter);
        await store.list(SCOPE);
        expect(ensure).toHaveBeenCalledTimes(2);
    });

    it('отклоняет запрос истории без подключённой БД', async () => {
        const store = new DbMessageHistoryStore(new AppContext());
        await expect(store.list(SCOPE)).rejects.toBeInstanceOf(BotUnsupportedError);
    });

    it('все ожидающие безопасно продолжают чтение при сбое подготовки схемы', async () => {
        const adapter = bot.getAppContext().database.adapter!;
        const ensure = jest.spyOn(adapter, 'ensureSchema').mockRejectedValue(new Error('DDL'));
        const select = jest.spyOn(adapter, 'select').mockResolvedValue({ status: true, data: [] });
        const store = new DbMessageHistoryStore(bot.getAppContext());

        const pages = await Promise.all([store.list(SCOPE), store.list(SCOPE)]);

        expect(pages.map((page) => page.messages)).toEqual([[], []]);
        expect(ensure).toHaveBeenCalledTimes(1);
        expect(select).toHaveBeenCalledTimes(2);
    });

    it('повторяет подготовку схемы после неудачной попытки', async () => {
        const adapter = bot.getAppContext().database.adapter!;
        const ensure = jest
            .spyOn(adapter, 'ensureSchema')
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true);
        const store = new DbMessageHistoryStore(bot.getAppContext());

        await store.list(SCOPE);
        await store.list(SCOPE);

        expect(ensure).toHaveBeenCalledTimes(2);
    });

    it('использует один и тот же индексируемый фильтр в MongoAdapter при записи и чтении', async () => {
        const insertOne = jest.fn(async (_row: Record<string, unknown>) => ({
            acknowledged: true,
        }));
        const find = jest.fn((_filter: Record<string, unknown>) => ({
            toArray: async (): Promise<unknown[]> => [],
        }));
        const createIndex = jest.fn(async () => 'ok');
        const collection = {
            findOne: async (): Promise<null> => null,
            insertOne,
            find,
            createIndex,
        };
        const ctx = new AppContext();
        ctx.setAppConfig({ db: { host: 'mongodb://localhost', database: 'test' } });
        new MongoAdapter().init(ctx);
        ctx.database.databaseInfo = {
            mongoClient: null,
            mongoConnect: {
                db: (): unknown => ({ collection: (): unknown => collection }),
            } as never,
        };
        const store = new DbMessageHistoryStore(ctx);
        await store.append(SCOPE, [{ ...message('one', 5), sequence: 2 }]);
        await store.list(SCOPE);
        const row = insertOne.mock.calls[0]![0];
        expect(row.scopeId).toMatch(/^[a-f0-9]{64}$/);
        expect(createIndex).toHaveBeenCalledWith(
            { platform: 1, scopeId: 1, at: 1 },
            expect.objectContaining({ name: 'umbot_platform_scopeId_at' }),
        );
        expect(find).toHaveBeenCalledWith({ platform: SCOPE.platform, scopeId: row.scopeId });
    });

    it('генерирует стабильный id из составного ключа без потери границ и кодовых единиц', async () => {
        const history = createMessageHistory({
            store: new DbMessageHistoryStore(bot.getAppContext()),
        });
        bot.use(history.plugin);
        const keys = [
            'отдел:финансы',
            'отдел:кадры',
            'код-' + String.fromCharCode(0xd802),
            'код-' + String.fromCharCode(0xd803),
        ];
        const ids = new Set<string>();
        for (const conversationKey of keys) {
            const scope = { ...SCOPE, conversationKey };
            await history.append(scope, { role: 'user', text: 'отчёт', platformMessageId: 12 });
            const rows = await history.latest(scope);
            expect(rows).toHaveLength(1);
            ids.add(rows[0]!.id);
        }
        expect(ids.size).toBe(keys.length);
    });

    it('хранит порядок одинакового времени независимо от id и возвращает его после чтения', async () => {
        const store = new DbMessageHistoryStore(bot.getAppContext());
        await store.append(SCOPE, [
            { ...message('z', 100), sequence: 10 },
            { ...message('a', 100), sequence: 11 },
        ]);
        const later = await store.list(SCOPE, { limit: 1 });
        expect(later.messages).toEqual([{ ...message('a', 100), sequence: 11 }]);
        const older = await store.list(SCOPE, { limit: 1, before: later.nextBefore! });
        expect(older.messages).toEqual([{ ...message('z', 100), sequence: 10 }]);
        await store.trim(SCOPE, { maxMessages: 1, maxAgeMs: 0 });
        expect((await store.list(SCOPE)).messages.map((entry) => entry.id)).toEqual(['a']);
    });

    it('кодирует ключи любой длины в одной схеме и не читает старые строки без scopeId', async () => {
        const store = new DbMessageHistoryStore(bot.getAppContext());
        const adapter = bot.getAppContext().database.adapter!;
        const inserts = jest.spyOn(adapter, 'insert');
        const other = { ...SCOPE, conversationKey: 'scope-'.repeat(50) };
        await store.append(SCOPE, [message('first', 1)]);
        await store.append(other, [message('second', 1)]);
        const first = inserts.mock.calls[0]![0];
        const second = inserts.mock.calls[1]![0];
        expect(first.data?.scopeId).toMatch(/^[a-f0-9]{64}$/);
        expect(second.data?.scopeId).toMatch(/^[a-f0-9]{64}$/);
        expect(first.data?.scopeId).not.toBe(second.data?.scopeId);
        // Архивная строка не становится записью новой схемы при чтении или очистке.
        const { scopeId, ...row } = first.data!;
        const legacy = { ...first, data: { ...row, id: 'legacy', conversationId: scopeId } };
        expect(await adapter.insert(legacy)).toBe(true);
        await store.clear(other);
        expect((await store.list(SCOPE)).messages.map((entry) => entry.id)).toEqual(['first']);
        const raw = await adapter.select(first, { id: 'legacy' }, true);
        expect(raw.status).toBe(true);
    });

    it('изолирует длинный ключ от буквального ключа, совпадающего с его старым хэшем', async () => {
        const store = new DbMessageHistoryStore(bot.getAppContext());
        const long = { ...SCOPE, conversationKey: 'x'.repeat(251) };
        const literal = {
            ...SCOPE,
            conversationKey: createHash('sha256').update(long.conversationKey).digest('hex'),
        };
        await store.append(long, [message('first', 1)]);
        expect((await store.list(literal)).messages).toEqual([]);
        await store.append(literal, [message('second', 2)]);
        expect(await store.update(literal, 'first', { text: 'wrong' })).toBe(false);
        expect(await store.delete(literal, 'first')).toBe(false);
        await store.clear(literal);
        expect((await store.list(long)).messages).toEqual([message('first', 1)]);
    });

    it('различает два длинных ключа и обновляет записи в той же области', async () => {
        const store = new DbMessageHistoryStore(bot.getAppContext());
        const prefix = 'tenant-'.repeat(40);
        const first = { ...SCOPE, conversationKey: prefix + '1' };
        const second = { ...SCOPE, conversationKey: prefix + '2' };
        await store.append(first, [message('first', 1, 'Первый')]);
        await store.append(second, [message('second', 2, 'Второй')]);

        expect(await store.update(first, 'first', {})).toBe(true);
        expect(await store.update(first, 'missing', {})).toBe(false);
        expect(await store.update(first, 'first', { text: 'Обновлённый' })).toBe(true);
        expect((await store.list(first)).messages.map((item) => item.text)).toEqual([
            'Обновлённый',
        ]);
        expect((await store.list(second)).messages.map((item) => item.text)).toEqual(['Второй']);
    });

    it('удаляет просроченную строку по возрасту, сохраняя актуальные строки', async () => {
        const store = new DbMessageHistoryStore(bot.getAppContext());
        await store.append(SCOPE, [message('old', 1), message('new', Date.now())]);

        await store.trim(SCOPE, { maxMessages: 0, maxAgeMs: 60_000 });

        expect((await store.list(SCOPE)).messages.map((item) => item.id)).toEqual(['new']);
    });

    it('отбрасывает строки с неизвестной ролью и игнорирует повреждённые метаданные', async () => {
        const adapter = bot.getAppContext().database.adapter!;
        jest.spyOn(adapter, 'select').mockResolvedValue({
            status: true,
            data: [
                { id: 'a', role: 'unknown', at: 1, text: 'Неизвестная роль' },
                { id: 'b', role: 'user', at: 2, text: 'Сообщение', payload: '{' },
            ],
        });
        const store = new DbMessageHistoryStore(bot.getAppContext(), { ensureSchema: false });

        expect((await store.list(SCOPE)).messages).toEqual([
            { id: 'b', role: 'user', at: 2, text: 'Сообщение' },
        ]);
    });

    it('update/delete не задевают запись другой области на FileAdapter', async () => {
        const store = new DbMessageHistoryStore(bot.getAppContext());
        const other: IHistoryScope = { ...SCOPE, conversationKey: 'other' };
        await store.append(SCOPE, [message('a', 1, 'A')]);

        await store.update(other, 'a', { text: 'hacked' });
        expect((await store.list(SCOPE)).messages[0]?.text).toBe('A');

        await store.delete(other, 'a');
        expect((await store.list(SCOPE)).messages.map((item) => item.id)).toEqual(['a']);
    });

    it('сохраняет и читает историю после перезапуска', async () => {
        const store = new DbMessageHistoryStore(bot.getAppContext());
        await store.append(SCOPE, [message('a', 1, 'первое'), message('b', 2, 'второе')]);
        expect((await store.list(SCOPE)).messages.map((item) => item.text)).toEqual([
            'первое',
            'второе',
        ]);

        await store.update(SCOPE, 'a', { text: 'изменено' });
        expect((await store.list(SCOPE)).messages[0]?.text).toBe('изменено');
        await store.delete(SCOPE, 'b');
        expect((await store.list(SCOPE)).messages.map((item) => item.id)).toEqual(['a']);

        await bot.close();
        const nextBot = new Bot();
        nextBot.setAppConfig({ json: tempDir, isLocalStorage: false });
        nextBot.setLogger({ error: () => {}, warn: () => {}, log: () => {} });
        nextBot.use(new FileAdapter());
        await nextBot.connect();
        const nextStore = new DbMessageHistoryStore(nextBot.getAppContext());
        expect((await nextStore.list(SCOPE)).messages.map((item) => item.text)).toEqual([
            'изменено',
        ]);
        await nextBot.close();
        bot = nextBot;
    });

    it('trim соблюдает количество и не задевает другие области', async () => {
        const store = new DbMessageHistoryStore(bot.getAppContext());
        const other: IHistoryScope = { platform: 'telegram', conversationKey: 'test' };
        await store.append(SCOPE, [message('a', 1), message('b', 2), message('c', 3)]);
        await store.append(other, [message('x', 1)]);

        await store.trim(SCOPE, { maxMessages: 2, maxAgeMs: 0 });

        expect((await store.list(SCOPE)).messages.map((item) => item.id)).toEqual(['b', 'c']);
        expect((await store.list(other)).messages.map((item) => item.id)).toEqual(['x']);
    });

    it('list с maxAgeMs не отдаёт hasMore, когда вся история просрочена', async () => {
        const history = createMessageHistory({
            store: new DbMessageHistoryStore(bot.getAppContext()),
            maxAgeMs: 1_000,
        });
        bot.use(history.plugin);
        for (let i = 0; i < 4; i++) {
            await history.append(SCOPE, {
                role: 'user',
                text: `старое ${i}`,
                at: Date.now() - 5_000 - i,
            });
        }

        // Фильтр возраста в store применяется до пагинации (а не после неё).
        const page = await history.list(SCOPE, { limit: 2 });
        expect(page).toEqual({ messages: [], hasMore: false, nextBefore: null });
    });
});

describe('createMessageHistory: ключ разговора по умолчанию', () => {
    class TestController extends BotController {
        action(): void {}
    }

    function makeController(
        userId: string,
        chatId: string | null,
        threadId: string | null = null,
    ): BotController {
        const controller = new TestController();
        controller.userId = userId;
        controller.chatId = chatId;
        controller.threadId = threadId;
        controller.appType = T_TELEGRAM;
        return controller;
    }

    it('разные разговоры со строковыми id с «_» получают разные ключи', () => {
        const history = createMessageHistory();
        const first = history.scope(makeController('ann_100', '200'));
        const second = history.scope(makeController('ann', '100_200'));

        expect(first.conversationKey).not.toBe(second.conversationKey);
        expect(first.conversationKey).toBe(JSON.stringify(['ann_100', '200']));
    });

    it('личный id с «_» не совпадает с чужим групповым ключом', () => {
        const history = createMessageHistory();
        const personal = history.scope(makeController('ann_100', null));
        const group = history.scope(makeController('ann', '100'));

        expect(personal.conversationKey).not.toBe(group.conversationKey);
        expect(personal.conversationKey).toBe(JSON.stringify(['ann_100']));
    });

    it('сообщение одного разговора не читается в другом', async () => {
        const history = createMessageHistory();
        const bot = new Bot();
        bot.setLogger({ error: () => {}, warn: () => {}, log: () => {} });
        bot.use(history.plugin);
        try {
            const first = history.scope(makeController('ann_100', '200'));
            const second = history.scope(makeController('ann', '100_200'));

            await history.append(first, { role: 'user', text: 'secret' });

            expect(await history.latest(second)).toEqual([]);
        } finally {
            await bot.close();
        }
    });
});
