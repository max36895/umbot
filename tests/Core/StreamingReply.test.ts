/**
 * Bot.streaming() и Bot.typing(): обновляемый ответ с правками по темпу,
 * buffered fallback на платформе без editMessage, отмена и отказ API правки.
 */
import {
    BaseBotController,
    Bot,
    BotController,
    BotPlatformError,
    IPlatformAdapter,
    IPlatformOperationOutcome,
} from '../../src';
import { AlisaAdapter, MarusiaAdapter, SmartAppAdapter } from '../../src/plugins';

const quietLogger = { log: (): void => {}, error: (): void => {}, warn: (): void => {} };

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
    textLimit?: number;
    editResult?: (outcome?: IPlatformOperationOutcome) => IMessageAdapterLike | null;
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
            outcome?: IPlatformOperationOutcome,
        ): Promise<IMessageAdapterLike | null> => {
            adapter.edits.push(controller.text);
            return options.editResult ? options.editResult(outcome) : ref;
        };
    }
    if (options.textLimit !== undefined) {
        (adapter as unknown as { getMessageTextLimit: unknown }).getMessageTextLimit = (): number =>
            options.textLimit!;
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
        const bot = new Bot().setLogger(quietLogger).use(adapter);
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
        const bot = new Bot().setLogger(quietLogger).use(adapter);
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
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming({ platform: 'edit-empty', chatId: 'c' });

        stream.update('');
        await flush();
        expect(adapter.sent).toHaveLength(0);
        await stream.finish();
        expect(adapter.sent).toHaveLength(0);
    });

    it('update() заменяет текст целиком (прогресс вместо конкатенации)', async () => {
        const adapter = makeAdapter({ name: 'edit-update', canEdit: true });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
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
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
            const adapter = makeAdapter({ name: 'post-fail', canEdit: true });
            let attempts = 0;
            (adapter as unknown as { send: unknown }).send = (): boolean => {
                attempts++;
                return false; // пост всегда отклоняется
            };
            const bot = new Bot().setLogger(quietLogger).use(adapter);
            const stream = bot.streaming(
                { platform: 'post-fail', chatId: 'c' },
                { updateIntervalMs: 200, typing: false },
            );

            stream.append('раз');
            await jest.advanceTimersByTimeAsync(0);
            stream.append('два');
            await jest.advanceTimersByTimeAsync(0);
            expect(attempts).toBe(1); // ретрай в окне темпа не выполняется

            await jest.advanceTimersByTimeAsync(220);
            expect(attempts).toBe(2); // после интервала — ровно один повтор
            // Финальная отправка тоже отклонена: поток обязан сообщить об отказе.
            await expect(stream.finish()).rejects.toThrow('не удалось доставить финальный текст');
        } finally {
            jest.useRealTimers();
        }
    });

    it('отказ правки (rate limit) не роняет поток — полный текст уходит при finish', async () => {
        let refused = true;
        const adapter = makeAdapter({
            name: 'edit-429',
            canEdit: true,
            editResult: () => (refused ? null : { platform: 'edit-429', messageId: 1 }),
        });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'edit-429', chatId: 'c' },
            { updateIntervalMs: 0, typing: false },
        );

        stream.append('версия 1');
        await flush();
        expect(adapter.sent).toEqual([{ text: 'версия 1', chatId: 'c' }]);

        stream.append(' версия 2');
        await flush();
        // Правка была попыткой и отклонена: нового сообщения нет, текст ждёт.
        expect(adapter.edits).toEqual(['версия 1 версия 2']);
        expect(adapter.sent).toHaveLength(1);
        expect(stream.messageRef).toEqual({ platform: 'edit-429', messageId: 1, chatId: 'c' });

        refused = false;
        stream.append(' версия 3');
        await stream.finish();
        // При finish полный текст доставлен успешной правкой, а не потерян.
        expect(adapter.edits).toEqual(['версия 1 версия 2', 'версия 1 версия 2 версия 3']);
    });

    it('после серии отказов правки пауза растёт, а успех её сбрасывает', async () => {
        jest.useFakeTimers();
        try {
            jest.setSystemTime(1_000_000);
            const editTimes: number[] = [];
            let refuse = true;
            const adapter = makeAdapter({
                name: 'edit-backoff',
                canEdit: true,
                editResult: () => {
                    editTimes.push(Date.now());
                    return refuse ? null : { platform: 'edit-backoff', messageId: 1 };
                },
            });
            const bot = new Bot().setLogger(quietLogger).use(adapter);
            bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
            const stream = bot.streaming(
                { platform: 'edit-backoff', chatId: 'c' },
                { updateIntervalMs: 100, typing: false },
            );

            stream.append('1');
            await jest.advanceTimersByTimeAsync(0);
            stream.append('2');
            await jest.advanceTimersByTimeAsync(100);
            expect(editTimes).toEqual([1_000_100]);

            stream.append('3');
            await jest.advanceTimersByTimeAsync(100);
            expect(editTimes).toEqual([1_000_100, 1_000_200]);

            stream.append('4');
            await jest.advanceTimersByTimeAsync(200);
            expect(editTimes).toEqual([1_000_100, 1_000_200, 1_000_400]);

            refuse = false;
            stream.append('5');
            await jest.advanceTimersByTimeAsync(400);
            expect(editTimes).toEqual([1_000_100, 1_000_200, 1_000_400, 1_000_800]);

            refuse = true;
            stream.append('6');
            await jest.advanceTimersByTimeAsync(100);
            expect(editTimes).toEqual([1_000_100, 1_000_200, 1_000_400, 1_000_800, 1_000_900]);

            stream.append('7');
            await jest.advanceTimersByTimeAsync(100);
            expect(editTimes).toEqual([
                1_000_100, 1_000_200, 1_000_400, 1_000_800, 1_000_900, 1_001_000,
            ]);
            stream.stop();
        } finally {
            jest.useRealTimers();
        }
    });

    it('учитывает retryAfterMs из BotPlatformError при отказе правки', async () => {
        jest.useFakeTimers();
        try {
            jest.setSystemTime(2_000_000);
            const editTimes: number[] = [];
            const adapter = makeAdapter({
                name: 'edit-retry-after',
                canEdit: true,
                editResult: () => {
                    editTimes.push(Date.now());
                    throw new BotPlatformError('rate limit', {
                        kind: 'rate_limit',
                        retryAfterMs: 500,
                    });
                },
            });
            const bot = new Bot().setLogger(quietLogger).use(adapter);
            bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
            const stream = bot.streaming(
                { platform: 'edit-retry-after', chatId: 'c' },
                { updateIntervalMs: 100, typing: false },
            );

            stream.append('1');
            await jest.advanceTimersByTimeAsync(0);
            stream.append('2');
            await jest.advanceTimersByTimeAsync(100);
            expect(editTimes).toEqual([2_000_100]);

            stream.append('3');
            await jest.advanceTimersByTimeAsync(499);
            expect(editTimes).toEqual([2_000_100]);
            await jest.advanceTimersByTimeAsync(1);
            expect(editTimes).toEqual([2_000_100, 2_000_600]);
            stream.stop();
        } finally {
            jest.useRealTimers();
        }
    });

    it('ограничивает экспоненциальную паузу после отказов потолком 60 с', async () => {
        jest.useFakeTimers();
        try {
            jest.setSystemTime(3_000_000);
            const editTimes: number[] = [];
            const adapter = makeAdapter({
                name: 'edit-backoff-cap',
                canEdit: true,
                editResult: () => {
                    editTimes.push(Date.now());
                    return null;
                },
            });
            const bot = new Bot().setLogger(quietLogger).use(adapter);
            bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
            const stream = bot.streaming(
                { platform: 'edit-backoff-cap', chatId: 'c' },
                { updateIntervalMs: 60_000, typing: false },
            );

            stream.append('1');
            await jest.advanceTimersByTimeAsync(0);
            stream.append('2');
            await jest.advanceTimersByTimeAsync(60_000);
            stream.append('3');
            await jest.advanceTimersByTimeAsync(60_000);
            stream.append('4');
            await jest.advanceTimersByTimeAsync(60_000);

            expect(editTimes).toEqual([3_060_000, 3_120_000, 3_180_000]);
            stream.stop();
        } finally {
            jest.useRealTimers();
        }
    });

    it('AbortSignal останавливает эффекты, доставленное остаётся', async () => {
        const adapter = makeAdapter({ name: 'edit-abort', canEdit: true, canTyping: true });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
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
        const bot = new Bot().setLogger(quietLogger).use(adapter);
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
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
            const adapter = makeAdapter({ name: 'edit-stop', canEdit: true, canTyping: true });
            const bot = new Bot().setLogger(quietLogger).use(adapter);
            const stream = bot.streaming({ platform: 'edit-stop', chatId: 'c' });
            await jest.advanceTimersByTimeAsync(0);
            expect(adapter.typings).toEqual(['c']);

            stream.stop();
            const typingsAfterStop = adapter.typings.length;
            stream.append('не уйдёт');
            await jest.advanceTimersByTimeAsync(0);
            expect(stream.stopped).toBe(true);
            expect(adapter.sent).toHaveLength(0);
            // Таймер «печатает» снят: после полного интервала обновления новых показов нет.
            await jest.advanceTimersByTimeAsync(5000);
            expect(adapter.typings.length).toBe(typingsAfterStop);
            expect(await stream.finish()).toBeNull();
        } finally {
            jest.useRealTimers();
        }
    });

    it('append после finish() во время идущей правки не попадает в итоговый текст', async () => {
        const adapter = makeAdapter({ name: 'finish-race', canEdit: true });
        const edits: string[] = [];
        let releaseEdit: (() => void) | null = null;
        (adapter as unknown as { editMessage: unknown }).editMessage = (
            ref: IMessageAdapterLike,
            controller: BotControllerLike,
        ): Promise<IMessageAdapterLike> => {
            edits.push(controller.text);
            return new Promise((resolve) => {
                releaseEdit = (): void => {
                    resolve(ref);
                };
            });
        };
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'finish-race', chatId: 'c' },
            { updateIntervalMs: 0, typing: false },
        );

        stream.append('A');
        await flush();
        stream.append('B');
        await flush();
        const finishing = stream.finish();
        stream.append('C');
        expect(releaseEdit).not.toBeNull();
        releaseEdit!();
        await finishing;

        expect(edits.length).toBeGreaterThan(0);
        expect(edits.every((text) => !text.includes('C'))).toBe(true);
    });
});

describe('Bot.streaming: длинный финальный текст', () => {
    it('делит текст по лимиту: первый кусок — правка, остальные — новые сообщения', async () => {
        const adapter = makeAdapter({ name: 'split-ok', canEdit: true, textLimit: 5 });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-ok', chatId: 'c' },
            { updateIntervalMs: 0, typing: false },
        );

        stream.append('abcdefghijkl');
        await flush();
        const ref = await stream.finish();

        expect(ref).toEqual({ platform: 'split-ok', messageId: 1, chatId: 'c' });
        expect(adapter.edits).toEqual(['abcde']);
        expect(adapter.sent.map((record) => record.text)).toEqual(['abcdefghijkl', 'fghij', 'kl']);
        expect(
            adapter.edits[0] +
                adapter.sent
                    .slice(1)
                    .map((record) => record.text)
                    .join(''),
        ).toBe('abcdefghijkl');
    });

    it('досылает остаток, если первая часть уже доставлена целиком', async () => {
        const adapter = makeAdapter({
            name: 'split-unchanged',
            canEdit: true,
            textLimit: 4096,
            editResult: () => null,
        });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-unchanged', chatId: 'c' },
            { updateIntervalMs: 60_000, typing: false },
        );
        const first = 'x'.repeat(4096);
        stream.append(first);
        await flush();
        stream.append('продолжение');

        await expect(stream.finish()).resolves.toMatchObject({ messageId: 1 });
        expect(adapter.edits).toEqual([]);
        expect(adapter.sent.map((record) => record.text)).toEqual([first, 'продолжение']);
    });

    it('делит 10 000 символов по лимиту Telegram 4096', async () => {
        const adapter = makeAdapter({ name: 'split-10k', canEdit: true, textLimit: 4096 });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-10k', chatId: 'c' },
            { updateIntervalMs: 0, typing: false },
        );
        const text = 'x'.repeat(10_000);

        stream.append(text);
        await flush();
        await stream.finish();

        const chunks = [adapter.edits[0]!, ...adapter.sent.slice(1).map((record) => record.text)];
        expect(chunks.map((chunk) => chunk.length)).toEqual([4096, 4096, 1808]);
        expect(chunks.join('')).toBe(text);
    });

    it('делит буфер на платформе без правки', async () => {
        const adapter = makeAdapter({ name: 'split-buffered', textLimit: 5 });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-buffered', chatId: 'c' },
            { typing: false },
        );

        stream.append('abcdefghijkl');
        await flush();
        const ref = await stream.finish();

        expect(adapter.sent.map((record) => record.text)).toEqual(['abcde', 'fghij', 'kl']);
        expect(ref).toEqual({ platform: 'split-buffered', messageId: 1, chatId: 'c' });
    });

    it('короткий текст уходит одной финальной правкой', async () => {
        const adapter = makeAdapter({ name: 'split-short', canEdit: true, textLimit: 10 });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-short', chatId: 'c' },
            { updateIntervalMs: 0, typing: false },
        );

        stream.append('abc');
        await flush();
        stream.append('d');
        await stream.finish();

        expect(adapter.edits).toEqual(['abcd']);
        expect(adapter.sent).toHaveLength(1);
    });

    it('не разрывает суррогатную пару на границе куска', async () => {
        const adapter = makeAdapter({ name: 'split-emoji', canEdit: true, textLimit: 4 });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-emoji', chatId: 'c' },
            { updateIntervalMs: 0, typing: false },
        );

        stream.append('123😀456');
        await flush();
        await stream.finish();

        const chunks = [adapter.edits[0]!, ...adapter.sent.slice(1).map((record) => record.text)];
        expect(chunks.join('')).toBe('123😀456');
        for (const chunk of chunks) {
            expect(/[\uD800-\uDBFF]$/u.test(chunk)).toBe(false);
        }
    });

    it('делит по абзацу и пробелу, не разрывая слово', async () => {
        const adapter = makeAdapter({ name: 'split-boundary', canEdit: true, textLimit: 10 });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-boundary', chatId: 'c' },
            { updateIntervalMs: 0, typing: false },
        );
        const text = 'hello world\n\nsecond part';

        stream.append(text);
        await flush();
        await stream.finish();

        const chunks = [adapter.edits[0]!, ...adapter.sent.slice(1).map((record) => record.text)];
        expect(chunks.join('')).toBe(text);
        // Границы по абзацу/пробелу, а не жёсткий срез по 10 символов.
        expect(chunks).toEqual(['hello ', 'world\n\n', 'second ', 'part']);
        for (const chunk of chunks) {
            expect(chunk.length).toBeLessThanOrEqual(10);
        }
    });

    it('отказ правки первой части длинного ответа бросает ошибку', async () => {
        const adapter = makeAdapter({
            name: 'split-edit-fail',
            canEdit: true,
            textLimit: 5,
            editResult: () => null,
        });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-edit-fail', chatId: 'c' },
            { updateIntervalMs: 0, typing: false },
        );

        stream.append('abcdefghijkl');
        await flush();
        await expect(stream.finish()).rejects.toThrow('не удалось доставить финальный текст');
    });

    it('отказ отправки части на платформе с ID бросает ошибку', async () => {
        const adapter = makeAdapter({
            name: 'split-send-fail',
            textLimit: 5,
            sendResult: () => false,
        });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-send-fail', chatId: 'c' },
            { typing: false },
        );

        stream.append('abcdefghijkl');
        await flush();
        await expect(stream.finish()).rejects.toThrow('не удалось доставить финальный текст');
    });

    it('отказ второй части длинного ответа бросает ошибку', async () => {
        let sends = 0;
        const adapter = makeAdapter({
            name: 'split-tail-fail',
            textLimit: 5,
            sendResult: () => {
                sends += 1;
                return sends === 1;
            },
        });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-tail-fail', chatId: 'c' },
            { typing: false },
        );

        stream.append('abcdefghijkl');
        await flush();
        await expect(stream.finish()).rejects.toThrow('не удалось доставить финальный текст');
    });

    it('финальная правка отдаёт retryAfterMs через ошибку', async () => {
        const adapter = makeAdapter({
            name: 'split-final-outcome',
            canEdit: true,
            editResult: (outcome) => {
                if (outcome) {
                    outcome.error = new BotPlatformError('rate limit', {
                        kind: 'rate_limit',
                        retryAfterMs: 600,
                    });
                }
                return null;
            },
        });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-final-outcome', chatId: 'c' },
            { updateIntervalMs: 0, typing: false },
        );

        stream.append('x');
        await flush();
        stream.append('y');
        await expect(stream.finish()).rejects.toMatchObject({
            kind: 'rate_limit',
            retryAfterMs: 600,
        });
    });

    it('отказ финальной правки бросает ошибку, а не возвращает ссылку молча', async () => {
        const adapter = makeAdapter({
            name: 'split-final-fail',
            canEdit: true,
            editResult: () => null,
        });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'split-final-fail', chatId: 'c' },
            { updateIntervalMs: 0, typing: false },
        );

        stream.append('x');
        await flush();
        stream.append('y');
        await expect(stream.finish()).rejects.toThrow('не удалось доставить финальный текст');
    });

    it('учитывает retryAfterMs из IPlatformOperationOutcome при null правки', async () => {
        jest.useFakeTimers();
        try {
            jest.setSystemTime(4_000_000);
            const editTimes: number[] = [];
            let fail = true;
            const adapter = makeAdapter({
                name: 'edit-outcome',
                canEdit: true,
                editResult: (outcome) => {
                    editTimes.push(Date.now());
                    if (fail) {
                        if (outcome) {
                            outcome.error = new BotPlatformError('rate limit', {
                                kind: 'rate_limit',
                                retryAfterMs: 500,
                            });
                        }
                        return null;
                    }
                    return { platform: 'edit-outcome', messageId: 1 };
                },
            });
            const bot = new Bot().setLogger(quietLogger).use(adapter);
            bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
            const stream = bot.streaming(
                { platform: 'edit-outcome', chatId: 'c' },
                { updateIntervalMs: 100, typing: false },
            );

            stream.append('1');
            await jest.advanceTimersByTimeAsync(0);
            stream.append('2');
            await jest.advanceTimersByTimeAsync(100);
            expect(editTimes).toEqual([4_000_100]);

            stream.append('3');
            await jest.advanceTimersByTimeAsync(499);
            expect(editTimes).toEqual([4_000_100]);
            fail = false;
            await jest.advanceTimersByTimeAsync(1);
            expect(editTimes).toEqual([4_000_100, 4_000_600]);
            stream.stop();
        } finally {
            jest.useRealTimers();
        }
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
        const bot = new Bot().setLogger(quietLogger).use(adapter);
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
        const bot = new Bot().setLogger(quietLogger).use(adapter);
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
        const bot = new Bot().setLogger(quietLogger).use(adapter);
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

    it('финальная отправка без получателя сообщает об отказе', async () => {
        const adapter = makeAdapter({ name: 'no-recipient' });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming({ platform: 'no-recipient' });
        stream.append('текст');

        await expect(stream.finish()).rejects.toThrow('не удалось доставить финальный текст');
    });

    it('финальная отправка без подключённого адаптера сообщает об отказе', async () => {
        const bot = new Bot().setLogger(quietLogger);
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        const stream = bot.streaming({ platform: 'missing-adapter', chatId: 'c' });
        stream.append('текст');

        await expect(stream.finish()).rejects.toThrow('не удалось доставить финальный текст');
    });

    it('платформа без отправки сообщает об отказе финальной доставки', async () => {
        const adapter = makeAdapter({ name: 'voice-like', sendResult: () => false });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        const stream = bot.streaming({ platform: 'voice-like', chatId: 'c' });
        stream.append('текст');
        await expect(stream.finish()).rejects.toThrow('не удалось доставить финальный текст');
    });

    it('typing: false отключает индикатор на buffered-платформе', async () => {
        const adapter = makeAdapter({ name: 'no-typing', canTyping: true });
        const bot = new Bot().setLogger(quietLogger).use(adapter);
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
        const bot = new Bot().setLogger(quietLogger).use(adapter);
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
        const bot = new Bot().setLogger(quietLogger).use(adapter);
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
        const bot = new Bot().setLogger(quietLogger).use(makeAdapter({ name: 'ctrl-no-type' }));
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
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming({ platform: 'no-msgid', chatId: 'c' });
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        stream.append('один раз');
        await flush();

        expect(await stream.finish()).toBeNull();
        expect(await stream.finish()).toBeNull();
        expect(adapter.sent).toEqual([{ text: 'один раз', chatId: 'c' }]);
    });

    it('параллельные finish() ждут один результат и не возвращают null раньше времени', async () => {
        const adapter = makeAdapter({ name: 'finish-parallel', canEdit: true });
        let releaseEdit: (() => void) | null = null;
        (adapter as unknown as { editMessage: unknown }).editMessage = (
            ref: IMessageAdapterLike,
            controller: BotControllerLike,
        ): Promise<IMessageAdapterLike> => {
            adapter.edits.push(controller.text);
            return new Promise((resolve) => {
                releaseEdit = (): void => {
                    resolve(ref);
                };
            });
        };
        const bot = new Bot().setLogger(quietLogger).use(adapter);
        const stream = bot.streaming(
            { platform: 'finish-parallel', chatId: 'c' },
            { updateIntervalMs: 10_000, typing: false },
        );
        stream.append('A');
        await flush();
        stream.append('B');

        const first = stream.finish();
        await flush();
        let secondSettled = false;
        const second = stream.finish().then((ref) => {
            secondSettled = true;
            return ref;
        });
        await flush(5);
        expect(secondSettled).toBe(false);

        expect(releaseEdit).not.toBeNull();
        releaseEdit!();
        const [r1, r2] = await Promise.all([first, second]);
        expect(r1).toEqual({ platform: 'finish-parallel', messageId: 1, chatId: 'c' });
        expect(r2).toEqual(r1);
    });

    it.each([Number.POSITIVE_INFINITY, 3_000_000_000])(
        'updateIntervalMs: %s ограничивается пределом таймера и не зацикливает обновления',
        async (interval) => {
            const adapter = makeAdapter({ name: 'interval-max', canEdit: true });
            const bot = new Bot().setLogger(quietLogger).use(adapter);
            const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
            try {
                const stream = bot.streaming(
                    { platform: 'interval-max', chatId: 'c' },
                    { updateIntervalMs: interval, typing: false },
                );
                stream.append('раз');
                await flush();
                expect(adapter.sent).toHaveLength(1);
                stream.append('два');
                await flush(20);
                expect(adapter.edits).toHaveLength(0);
                const delays = setTimeoutSpy.mock.calls.map((call) => call[1]);
                expect(
                    delays.every(
                        (delay) =>
                            typeof delay !== 'number' ||
                            (Number.isFinite(delay) && delay <= 2 ** 31 - 1),
                    ),
                ).toBe(true);
                expect(await stream.finish()).toEqual({
                    platform: 'interval-max',
                    messageId: 1,
                    chatId: 'c',
                });
                expect(adapter.edits).toEqual(['раздва']);
            } finally {
                setTimeoutSpy.mockRestore();
            }
        },
    );

    it.each([Number.NaN, -5])(
        'updateIntervalMs: %s даёт значение по умолчанию 2000, а не отключает троттлинг',
        async (interval) => {
            jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
            try {
                const adapter = makeAdapter({ name: 'interval-default', canEdit: true });
                const bot = new Bot().setLogger(quietLogger).use(adapter);
                const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
                try {
                    const stream = bot.streaming(
                        { platform: 'interval-default', chatId: 'c' },
                        { updateIntervalMs: interval, typing: false },
                    );
                    stream.append('раз');
                    await jest.advanceTimersByTimeAsync(0);
                    stream.append('два');
                    await jest.advanceTimersByTimeAsync(0);
                    expect(setTimeoutSpy.mock.calls.map((call) => call[1])).toContain(2000);

                    await jest.advanceTimersByTimeAsync(1999);
                    expect(adapter.edits).toHaveLength(0);
                    await jest.advanceTimersByTimeAsync(1);
                    expect(adapter.edits).toEqual(['раздва']);
                    await stream.finish();
                } finally {
                    setTimeoutSpy.mockRestore();
                }
            } finally {
                jest.useRealTimers();
            }
        },
    );
});

describe('Bot.typing', () => {
    it('платформа с sendTyping отвечает true и получает адрес чата', async () => {
        const adapter = makeAdapter({ name: 'typing-ok', canTyping: true });
        const bot = new Bot().setLogger(quietLogger).use(adapter);

        expect(await bot.typing({ platform: 'typing-ok', chatId: 42 })).toBe(true);
        expect(adapter.typings).toEqual([42]);
    });

    it('sendTyping выкинувший исключение даёт false, а не падение', async () => {
        const adapter = makeAdapter({ name: 'typing-fail' });
        (adapter as unknown as { sendTyping: unknown }).sendTyping = async (): Promise<boolean> => {
            throw new Error('API down');
        };
        const bot = new Bot().setLogger(quietLogger).use(adapter);

        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        expect(await bot.typing({ platform: 'typing-fail', chatId: 42 })).toBe(false);
    });

    it('без sendTyping, без адаптера и без адреса — false', async () => {
        const adapter = makeAdapter({ name: 'typing-none' });
        const typing = makeAdapter({ name: 'typing-ok', canTyping: true });
        const bot = new Bot().setLogger(quietLogger).use(adapter).use(typing);

        expect(await bot.typing({ platform: 'typing-none', chatId: 1 })).toBe(false);
        expect(await bot.typing({ platform: 'missing', chatId: 1 })).toBe(false);
        // Адаптер с sendTyping есть, но адресата нет — вызов не уходит.
        expect(await bot.typing({ platform: 'typing-ok' })).toBe(false);
        expect(typing.typings).toEqual([]);
    });
});
