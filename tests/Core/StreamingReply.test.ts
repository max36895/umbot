/**
 * Bot.streaming() и Bot.typing(): обновляемый ответ с правками по темпу,
 * buffered fallback на платформе без editMessage, отмена и отказ API правки.
 */
import { BaseBotController, Bot, BotController, IPlatformAdapter } from '../../src';
import { AlisaAdapter, MarusiaAdapter, SmartAppAdapter } from '../../src/plugins';

/** Минимальный вид контроллера, который читают send/edit заглушки. */
interface BotControllerLike {
    text: string;
    platformOptions: { sentMessageId?: string | number };
}

/** Минимальный вид ссылки на сообщение. */
type IMessageAdapterLike = { platform: string; messageId: string | number };

/** Запись доставки: текст и адрес. */
interface ISentRecord {
    text: string;
    chatId: string | number;
}

/**
 * Платформа-заглушка с настраиваемыми capabilities: send/edit/typing пишут
 * вызовы в массивы — движок проверяется без сети. Здесь же память вызовов
 * и счётчик сообщений, по которым тест проверяет результат.
 */
type TStreamingTestAdapter = IPlatformAdapter & {
    sent: ISentRecord[];
    edits: string[];
    typings: (string | number | null)[];
    nextMessageId: number;
};

/**
 * Создаёт платформу-заглушку с указанными capabilities.
 * @param options Возможности (edit/typing) и готовые ответы send/edit
 */
function makeAdapter(options: {
    name: string;
    canEdit?: boolean;
    canTyping?: boolean;
    editResult?: () => IMessageAdapterLike | null;
    sendResult?: () => boolean;
}): TStreamingTestAdapter {
    const adapter: TStreamingTestAdapter = {
        platformName: options.name,
        isVoice: false,
        limit: null,
        sent: [] as ISentRecord[],
        edits: [] as string[],
        typings: [] as (string | number | null)[],
        nextMessageId: 0,
        isPlatformOnQuery: (): boolean => true,
        setQueryData: (): boolean => true,
        getContent: (): string => 'ok',
        getRatingContext: (): string => 'ok',
        updateTimeStart: (): void => undefined,
        getProcessingTime: (): number => 0,
        isLocalStorage: (): boolean => false,
        getLocalStorage: (): unknown => null,
        setLocalStorage: (): void => undefined,
        getQueryExample: (): Record<string, unknown> => ({}),
        // Регистрация через bot.use(): контекст приходит от ядра
        init(appContext: { platforms: Record<string, unknown> }): void {
            appContext.platforms[options.name] = adapter;
        },
        send(
            userId: string | number,
            controllerOrText: BotControllerLike | string,
        ): unknown | boolean {
            if (options.sendResult?.() === false) {
                return false;
            }
            const text =
                typeof controllerOrText === 'string' ? controllerOrText : controllerOrText.text;
            const controller = controllerOrText as { platformOptions: { sentMessageId?: number } };
            controller.platformOptions.sentMessageId = ++adapter.nextMessageId;
            adapter.sent.push({ text: String(text), chatId: userId });
            return 'ok';
        },
    } as unknown as TStreamingTestAdapter;
    if (options.canEdit) {
        (adapter as unknown as { editMessage: unknown }).editMessage = async (
            ref: IMessageAdapterLike,
            controller: BotControllerLike,
        ): Promise<IMessageAdapterLike | null> => {
            adapter.edits.push(controller.text);
            return options.editResult ? options.editResult() : ref;
        };
    }
    if (options.canTyping) {
        (adapter as unknown as { sendTyping: unknown }).sendTyping = async (controller: {
            chatId?: string | number | null;
            userId?: string | number | null;
        }): Promise<boolean> => {
            adapter.typings.push(controller.chatId ?? controller.userId ?? null);
            return true;
        };
    }
    return adapter;
}

/** Контроллер «текущего запроса» для тестов адресации через контроллер. */
function makeController(bot: Bot): BotController {
    return new BaseBotController(bot.getAppContext());
}

/** Пауза для фоновых эффектов потока (цепочка обновлений, таймеры темпа). */
const flush = async (ms = 30): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, ms));
};

describe('Bot.streaming: платформа с правкой сообщений', () => {
    it('первый append отправляет сообщение, следующие правят его по темпу', async () => {
        const adapter = makeAdapter({ name: 'edit-ok', canEdit: true, canTyping: true });
        const bot = new Bot().use(adapter);
        const destination = { platform: 'edit-ok', chatId: 'chat-1' };

        const stream = bot.streaming(destination, { updateIntervalMs: 0 });
        await flush();
        // До первого append «печатает» уже показывается.
        expect(adapter.typings).toContain('chat-1');

        stream.append('Привет');
        await flush();
        expect(adapter.sent).toHaveLength(1);
        expect(adapter.sent[0]).toMatchObject({ text: 'Привет', chatId: 'chat-1' });
        expect(stream.messageRef).toEqual({ platform: 'edit-ok', messageId: 1, chatId: 'chat-1' });
        // После поста индикатор больше не нужен.
        expect(adapter.typings).toHaveLength(1);

        stream.append(', мир');
        await flush();
        expect(adapter.edits).toEqual(['Привет, мир']);

        await stream.finish();
        expect(adapter.edits).toEqual(['Привет, мир']);
        expect(adapter.sent).toHaveLength(1);
    });

    it('append в окно темпа не порождает правку — доставит финальный finish', async () => {
        const adapter = makeAdapter({ name: 'edit-paced', canEdit: true });
        const bot = new Bot().use(adapter);
        const stream = bot.streaming(
            { platform: 'edit-paced', chatId: 'c' },
            { updateIntervalMs: 10_000 },
        );

        stream.append('часть 1');
        await flush();
        expect(adapter.sent).toHaveLength(1);

        stream.append('часть 2');
        await flush();
        // Рановато для правки: полный текст уйдёт на финализации.
        expect(adapter.edits).toHaveLength(0);
        expect(await stream.finish()).toEqual({
            platform: 'edit-paced',
            messageId: 1,
            chatId: 'c',
        });
        expect(adapter.edits).toEqual(['часть 1часть 2']);
    });

    it('update("") — без действия: пустое сообщение платформа отклонила бы', async () => {
        const adapter = makeAdapter({ name: 'edit-empty', canEdit: true });
        const bot = new Bot().use(adapter);
        const stream = bot.streaming({ platform: 'edit-empty', chatId: 'c' });

        stream.update('');
        await flush();
        expect(adapter.sent).toHaveLength(0);
        await stream.finish();
        expect(adapter.sent).toHaveLength(0);
    });

    it('update() заменяет текст целиком (прогресс вместо конкатенации)', async () => {
        const adapter = makeAdapter({ name: 'edit-update', canEdit: true });
        const bot = new Bot().use(adapter);
        const stream = bot.streaming(
            { platform: 'edit-update', chatId: 'c' },
            { updateIntervalMs: 0 },
        );

        stream.update('шаг 1 из 3');
        await flush();
        stream.update('шаг 2 из 3');
        await flush();

        expect(adapter.sent).toEqual([{ text: 'шаг 1 из 3', chatId: 'c' }]);
        expect(adapter.edits).toEqual(['шаг 2 из 3']);
        await stream.finish();
    });

    it('неудачный пост ретраится по темпу, а не на каждом append', async () => {
        const adapter = makeAdapter({ name: 'post-fail', canEdit: true });
        let attempts = 0;
        (adapter as unknown as { send: unknown }).send = (): boolean => {
            attempts++;
            return false; // пост всегда отклоняется
        };
        const bot = new Bot().use(adapter);
        const stream = bot.streaming(
            { platform: 'post-fail', chatId: 'c' },
            { updateIntervalMs: 200 },
        );

        stream.append('раз');
        await flush();
        stream.append('два');
        await flush();
        expect(attempts).toBe(1); // ретрай в окне темпа не выполняется

        await flush(220);
        expect(attempts).toBe(2); // после интервала — ровно один повтор
        await stream.finish();
    });

    it('отказ правки (rate limit) не роняет поток — полный текст уйдёт позже', async () => {
        let refused = true;
        const adapter = makeAdapter({
            name: 'edit-429',
            canEdit: true,
            editResult: () => (refused ? null : { platform: 'edit-429', messageId: 1 }),
        });
        const bot = new Bot().use(adapter);
        const stream = bot.streaming(
            { platform: 'edit-429', chatId: 'c' },
            { updateIntervalMs: 0 },
        );

        stream.append('версия 1');
        await flush();
        expect(adapter.edits).toHaveLength(0);

        refused = false;
        stream.append('версия 2');
        await flush();
        expect(adapter.edits).toEqual(['версия 1версия 2']);
        await stream.finish();
    });

    it('AbortSignal останавливает эффекты, доставленное остаётся', async () => {
        const adapter = makeAdapter({ name: 'edit-abort', canEdit: true, canTyping: true });
        const bot = new Bot().use(adapter);
        const controller = new AbortController();
        const stream = bot.streaming(
            { platform: 'edit-abort', chatId: 'c' },
            { signal: controller.signal },
        );

        stream.append('до отмены');
        await flush();
        expect(adapter.sent).toHaveLength(1);

        controller.abort();
        stream.append('после отмены');
        await flush();
        expect(adapter.edits).toHaveLength(0);
        expect(stream.stopped).toBe(true);
        expect(await stream.finish()).toEqual({
            platform: 'edit-abort',
            messageId: 1,
            chatId: 'c',
        });
        expect(adapter.sent).toHaveLength(1);
        expect(adapter.edits).toHaveLength(0);
    });

    it('finish() на отменённом до первого поста потоке ничего не отправляет', async () => {
        const adapter = makeAdapter({ name: 'edit-abort-early', canEdit: true, canTyping: true });
        const bot = new Bot().use(adapter);
        const controller = new AbortController();
        controller.abort();
        const stream = bot.streaming(
            { platform: 'edit-abort-early', chatId: 'c' },
            { signal: controller.signal },
        );

        stream.append('не уйдёт');
        expect(await stream.finish()).toBeNull();
        expect(adapter.sent).toHaveLength(0);
        expect(adapter.typings).toHaveLength(0);
    });

    it('stop() гасит «печатает» и закрывает поток', async () => {
        const adapter = makeAdapter({ name: 'edit-stop', canEdit: true, canTyping: true });
        const bot = new Bot().use(adapter);
        const stream = bot.streaming({ platform: 'edit-stop', chatId: 'c' });
        await flush();

        stream.stop();
        const typingsAfterStop = adapter.typings.length;
        stream.append('не уйдёт');
        await flush();
        expect(stream.stopped).toBe(true);
        expect(adapter.sent).toHaveLength(0);
        // Таймер «печатает» снят: новых показов нет.
        await flush(60);
        expect(adapter.typings.length).toBe(typingsAfterStop);
        expect(await stream.finish()).toBeNull();
    });
});

describe('Bot.streaming: buffered fallback без editMessage', () => {
    it.each([
        ['Алиса', new AlisaAdapter(), { response: { text: 'Привет, мир!', tts: 'Привет, мир!' } }],
        [
            'Маруся',
            new MarusiaAdapter(),
            { response: { text: 'Привет, мир!', tts: 'Привет, мир!' } },
        ],
        ['SmartApp', new SmartAppAdapter(), { payload: { pronounceText: 'Привет, мир!' } }],
    ] as const)('возвращает буфер в ответе платформы %s', async (_name, adapter, expected) => {
        const bot = new Bot().use(adapter);
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        bot.setAppConfig({ isLocalStorage: false });
        bot.addCommand('stream', ['готово'], async (_, ctx) => {
            const stream = bot.streaming(ctx);
            stream.append('Привет, ');
            stream.append('мир!');
            expect(await stream.finish()).toBeNull();
        });

        const query = adapter.getQueryExample('готово', 'test-user', 1, '');
        expect(await bot.run(adapter.platformName, query)).toMatchObject(expected);
    });

    it('отмена голосового потока сохраняет текст текущего ответа', async () => {
        const adapter = new AlisaAdapter();
        const bot = new Bot().use(adapter);
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        bot.setAppConfig({ isLocalStorage: false });
        bot.addCommand('stream', ['готово'], async (_, ctx) => {
            const signal = new AbortController();
            ctx.text = 'Ответ команды';
            const stream = bot.streaming(ctx, { signal: signal.signal });
            stream.append('Отменённый текст');
            signal.abort();
            await stream.finish();
        });

        const query = adapter.getQueryExample('готово', 'test-user', 1, '');
        expect(await bot.run(adapter.platformName, query)).toMatchObject({
            response: { text: 'Ответ команды', tts: 'Ответ команды' },
        });
    });

    it('текст копится и уходит одним сообщением на finish()', async () => {
        const adapter = makeAdapter({ name: 'no-edit', canTyping: true });
        const bot = new Bot().use(adapter);
        const stream = bot.streaming({ platform: 'no-edit', chatId: 'c' });

        stream.append('часть ');
        stream.append('1');
        stream.append('часть 2');
        await flush();

        expect(adapter.sent).toHaveLength(0);
        // «Печатает» работает, пока ничего не отправлено.
        expect(adapter.typings).toContain('c');

        const ref = await stream.finish();
        expect(adapter.sent).toEqual([{ text: 'часть 1часть 2', chatId: 'c' }]);
        expect(ref).toEqual({ platform: 'no-edit', messageId: 1, chatId: 'c' });
    });

    it('голосовая платформа без отправки возвращает null и не падает', async () => {
        const adapter = makeAdapter({ name: 'voice-like', sendResult: () => false });
        const bot = new Bot().use(adapter);
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        const stream = bot.streaming({ platform: 'voice-like', chatId: 'c' });
        stream.append('текст');
        expect(await stream.finish()).toBeNull();
    });

    it('typing: false отключает индикатор на buffered-платформе', async () => {
        const adapter = makeAdapter({ name: 'no-typing', canTyping: true });
        const bot = new Bot().use(adapter);
        const stream = bot.streaming({ platform: 'no-typing', chatId: 'c' }, { typing: false });
        stream.append('текст');
        await flush();
        expect(adapter.typings).toHaveLength(0);
        await stream.finish();
    });
});

describe('Bot.streaming/typing с контроллером вместо адреса', () => {
    it('сохраняет отправку и правку у голосового адаптера с capability editMessage', async () => {
        const adapter = makeAdapter({ name: 'voice-edit', canEdit: true });
        adapter.isVoice = true;
        const bot = new Bot().use(adapter);
        const controller = makeController(bot);
        controller.appType = adapter.platformName;
        controller.chatId = 'c';
        const stream = bot.streaming(controller, { updateIntervalMs: 0 });

        stream.append('Первая часть');
        await flush();
        stream.append(' и конец');
        expect(await stream.finish()).toMatchObject({ platform: 'voice-edit', messageId: 1 });
        expect(adapter.sent).toEqual([{ chatId: 'c', text: 'Первая часть' }]);
        expect(adapter.edits).toEqual(['Первая часть и конец']);
    });

    it('адрес берётся из контроллера запроса (platform, chatId, threadId)', async () => {
        const adapter = makeAdapter({ name: 'ctrl-dest', canEdit: true, canTyping: true });
        const bot = new Bot().use(adapter);
        const controller = makeController(bot);
        controller.appType = 'ctrl-dest';
        controller.chatId = 'chat-9';
        controller.userId = 'user-9';
        controller.threadId = 'topic-9';

        const stream = bot.streaming(controller, { updateIntervalMs: 0 });
        stream.append('текст');
        await flush();
        expect(adapter.sent[0]).toMatchObject({ chatId: 'chat-9' });
        await stream.finish();

        expect(await bot.typing(controller)).toBe(true);
        expect(adapter.typings[adapter.typings.length - 1]).toBe('chat-9');
    });

    it('контроллер вне обработки запроса (без платформы) — понятная ошибка', () => {
        const bot = new Bot().use(makeAdapter({ name: 'ctrl-no-type' }));
        const controller = makeController(bot);
        controller.appType = null;

        expect(() => bot.streaming(controller)).toThrow('не знает свою платформу');
    });

    it('finish() идемпотентен: платформа без ID сообщения не получит дубль', async () => {
        const adapter = makeAdapter({ name: 'no-msgid', canTyping: false });
        // Платформа доставляет текст, но не возвращает идентификатор сообщения
        // (WeChat/Slack): sendTo вернёт null.
        (adapter as unknown as { send: unknown }).send = (
            userId: string,
            controllerOrText: BotControllerLike | string,
        ): string => {
            adapter.sent.push({
                text:
                    typeof controllerOrText === 'string' ? controllerOrText : controllerOrText.text,
                chatId: userId,
            });
            return 'ok';
        };
        const bot = new Bot().use(adapter);
        const stream = bot.streaming({ platform: 'no-msgid', chatId: 'c' });
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        stream.append('один раз');
        await flush();

        expect(await stream.finish()).toBeNull();
        expect(await stream.finish()).toBeNull();
        expect(adapter.sent).toEqual([{ text: 'один раз', chatId: 'c' }]);
    });
});

describe('Bot.typing', () => {
    it('платформа с sendTyping отвечает true и получает адрес чата', async () => {
        const adapter = makeAdapter({ name: 'typing-ok', canTyping: true });
        const bot = new Bot().use(adapter);

        expect(await bot.typing({ platform: 'typing-ok', chatId: 42 })).toBe(true);
        expect(adapter.typings).toEqual([42]);
    });

    it('sendTyping выкинувший исключение даёт false, а не падение', async () => {
        const adapter = makeAdapter({ name: 'typing-fail' });
        (adapter as unknown as { sendTyping: unknown }).sendTyping = async (): Promise<boolean> => {
            throw new Error('API down');
        };
        const bot = new Bot().use(adapter);

        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        expect(await bot.typing({ platform: 'typing-fail', chatId: 42 })).toBe(false);
    });

    it('без sendTyping, без адаптера и без адреса — false', async () => {
        const adapter = makeAdapter({ name: 'typing-none' });
        const bot = new Bot().use(adapter);

        expect(await bot.typing({ platform: 'typing-none', chatId: 1 })).toBe(false);
        expect(await bot.typing({ platform: 'missing', chatId: 1 })).toBe(false);
        expect(await bot.typing({ platform: 'typing-ok', chatId: 1 })).toBe(false);
    });
});
