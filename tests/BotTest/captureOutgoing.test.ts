/**
 * BotTest.simulate: опция captureOutgoing — перехват исходящих HTTP-запросов
 * без реальной сети, с восстановлением клиента и без изменения формы withDetails.
 */
import { BotController } from '../../src';
import { BotTest } from '../../src/core/BotTest';
import {
    createMessageHistory,
    IHistoryScope,
    MemoryMessageHistoryStore,
} from '../../src/extPlugins';
import { T_TELEGRAM, TelegramAdapter, T_VK, VkAdapter } from '../../src/plugins';

/** Адаптер, у которого падает формирование ответа — проверка восстановления клиента. */
class FailingTelegramAdapter extends TelegramAdapter {
    public override getContent(): string {
        throw new Error('getContent упал');
    }
}

function makeBot(onCommand: (ctx: BotController) => void): BotTest {
    const bot = new BotTest(T_TELEGRAM);
    bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
    bot.use(new TelegramAdapter('test-token'));
    bot.addCommand('menu', ['меню'], (_text, ctx) => onCommand(ctx));
    return bot;
}

describe('BotTest.simulate: captureOutgoing', () => {
    it.each([false, true])(
        'команда JavaScript сохраняет ответ при нестроковом результате (async = %s)',
        async (asyncHandler) => {
            const bot = new BotTest(T_TELEGRAM).use(new TelegramAdapter('test-token'));
            bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
            const handler = (_text: string, ctx: BotController): unknown => {
                ctx.text = 'Ответ команды';
                return ctx.buttons.addBtn('Кнопка');
            };
            // Reflect.apply имитирует регистрацию из JavaScript без проверки типа возврата.
            Reflect.apply(bot.addCommand, bot, [
                'menu',
                ['меню'],
                asyncHandler
                    ? async (text: string, ctx: BotController): Promise<unknown> =>
                          handler(text, ctx)
                    : handler,
            ]);

            try {
                const details = await bot.simulate('меню', {
                    platform: T_TELEGRAM,
                    captureOutgoing: true,
                });
                expect(details.result).toBe('ok');
                expect(details.text).toBe('Ответ команды');
                expect(details.outgoing).toHaveLength(1);
                const body = JSON.parse(details.outgoing[0]!.body as string) as {
                    text: string;
                    reply_markup: string;
                };
                expect(body.text).toBe('Ответ команды');
                expect(JSON.parse(body.reply_markup)).toMatchObject({
                    keyboard: [[{ text: 'Кнопка' }]],
                });
            } finally {
                await bot.close();
            }
        },
    );

    it.each(['', 'Возвращённый текст'])(
        'команда обрабатывает строковый результат %j',
        async (returnedText) => {
            const bot = new BotTest(T_TELEGRAM).use(new TelegramAdapter());
            bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
            bot.addCommand('menu', ['меню'], (_text, ctx) => {
                ctx.text = 'Текст контроллера';
                return returnedText;
            });

            try {
                const details = await bot.simulate('меню', { withDetails: true });
                expect(details.text).toBe(returnedText || 'Текст контроллера');
            } finally {
                await bot.close();
            }
        },
    );

    it('без своего HTTP-клиента сохраняет в истории VK обе стороны диалога', async () => {
        const bot = new BotTest(T_VK);
        bot.use(new VkAdapter('test-token', { vk_load_user_info: false }));
        const history = createMessageHistory({ store: new MemoryMessageHistoryStore() });
        bot.use(history.plugin);
        let scope: IHistoryScope | undefined;
        bot.use((ctx) => {
            scope = history.scope(ctx);
            ctx.text = 'Ответ';
        });
        try {
            const result = await bot.simulate('привет', {
                userId: '42',
                count: 1,
                captureOutgoing: true,
            });
            expect(result.outgoing[0]?.url).toContain('/method/messages.send');
            expect(scope).toBeDefined();
            expect((await history.latest(scope!, 10)).map((item) => item.text)).toEqual([
                'привет',
                'Ответ',
            ]);
        } finally {
            await bot.close();
        }
    });

    it('сохраняет порядок параллельных вызовов при асинхронном чтении Request', async () => {
        const bot = makeBot(async (ctx) => {
            await Promise.all([
                ctx.appContext.httpClient(
                    new Request('https://example.test/first', { method: 'POST', body: 'first' }),
                ),
                ctx.appContext.httpClient('https://example.test/second'),
            ]);
            ctx.text = 'Ответ';
        });
        try {
            const details = await bot.simulate('меню', { captureOutgoing: true });
            expect(details.outgoing.slice(0, 2).map((request) => request.url)).toEqual([
                'https://example.test/first',
                'https://example.test/second',
            ]);
            expect(details.outgoing[0]?.body).toBe('first');
        } finally {
            await bot.close();
        }
    });

    it('пользовательский клиент задаёт ответы API, перехват сохраняет бинарное и multipart тело Request', async () => {
        const file = new Request('https://example.test/file', {
            method: 'POST',
            body: new Uint8Array([0, 255]),
        });
        const form = new FormData();
        form.append('label', 'test');
        const multipart = new Request('https://example.test/form', { method: 'POST', body: form });
        const bot = makeBot(async (ctx) => {
            const response = await ctx.appContext.httpClient(file);
            ctx.text = await response.text();
            await ctx.appContext.httpClient(multipart);
            await ctx.appContext.httpClient(new Request('https://example.test/empty'));
        });
        const httpClient = jest.fn(
            async (input: URL | RequestInfo) =>
                new Response(
                    String(input).includes('api.telegram.org')
                        ? '{"ok":true,"result":{}}'
                        : 'тестовый ответ',
                ),
        );
        try {
            const result = await bot.simulate('меню', { captureOutgoing: true, httpClient });
            expect(result.text).toBe('тестовый ответ');
            expect(result.outgoing[0]?.body).toEqual(Buffer.from([0, 255]));
            expect((result.outgoing[1]?.body as FormData).get('label')).toBe('test');
            expect(result.outgoing[2]?.body).toBeNull();
            expect(file.bodyUsed).toBe(false);
            expect(multipart.bodyUsed).toBe(false);
        } finally {
            await bot.close();
        }
    });

    it('сохраняет параметры Request и учитывает переопределения init', async () => {
        const request = new Request('https://example.test/action', {
            method: 'POST',
            headers: { 'x-id': 'original' },
            body: 'payload',
        });
        const bot = makeBot(async (ctx) => {
            await ctx.appContext.httpClient(request);
            await ctx.appContext.httpClient(request, {
                method: 'PUT',
                headers: { 'x-id': 'override' },
                body: 'replacement',
            });
            ctx.text = 'Ответ';
        });
        try {
            const details = await bot.simulate('меню', { captureOutgoing: true });
            expect(details.outgoing.slice(0, 2)).toEqual([
                {
                    url: request.url,
                    method: 'POST',
                    headers: { 'content-type': 'text/plain;charset=UTF-8', 'x-id': 'original' },
                    body: 'payload',
                },
                {
                    url: request.url,
                    method: 'PUT',
                    headers: { 'x-id': 'override' },
                    body: 'replacement',
                },
            ]);
            expect(request.bodyUsed).toBe(false);
        } finally {
            await bot.close();
        }
    });

    it('перехватывает исходящий sendMessage и не ходит в сеть', async () => {
        const bot = makeBot((ctx) => {
            ctx.text = 'Ответ';
            ctx.buttons.addBtn('Кнопка');
        });
        const ctx = bot.getAppContext();
        const originalHttpClient = ctx.httpClient;
        const fetchMock = jest
            .spyOn(globalThis, 'fetch')
            .mockRejectedValue(new Error('сеть запрещена в тесте'));
        try {
            const details = await bot.simulate('меню', {
                platform: 'telegram',
                captureOutgoing: true,
            });

            expect(details.result).toBe('ok');
            expect(details.text).toBe('Ответ');
            expect(details.outgoing).toHaveLength(1);
            const request = details.outgoing[0]!;
            expect(request.url).toContain('api.telegram.org');
            expect(request.url).toContain('sendMessage');
            expect(request.method).toBe('POST');
            expect(request.headers['content-type']).toBe('application/json');
            const body = JSON.parse(request.body as string) as {
                chat_id?: unknown;
                text?: string;
                reply_markup?: string;
            };
            expect(body.chat_id).toBe('test_user');
            expect(body.text).toBe('Ответ');
            const replyMarkup = JSON.parse(body.reply_markup ?? '{}') as {
                keyboard?: { text?: string }[][];
            };
            expect(replyMarkup.keyboard?.[0]?.[0]?.text).toBe('Кнопка');
            // Глобальный fetch не используется, клиент контекста восстановлен.
            expect(fetchMock).not.toHaveBeenCalled();
            expect(ctx.httpClient).toBe(originalHttpClient);
        } finally {
            fetchMock.mockRestore();
            await bot.close();
        }
    });

    it('восстанавливает httpClient, если отправка ответа упала', async () => {
        const bot = new BotTest(T_TELEGRAM);
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });
        bot.use(new FailingTelegramAdapter('test-token'));
        bot.addCommand('menu', ['меню'], (_text, ctx) => {
            ctx.text = 'Ответ';
        });
        const ctx = bot.getAppContext();
        const originalHttpClient = ctx.httpClient;
        try {
            await expect(
                bot.simulate('меню', { platform: 'telegram', captureOutgoing: true }),
            ).rejects.toThrow('getContent упал');

            expect(ctx.httpClient).toBe(originalHttpClient);
        } finally {
            await bot.close();
        }
    });

    it('обычный withDetails не добавляет outgoing и не трогает клиент', async () => {
        const bot = makeBot((ctx) => {
            ctx.text = 'Ответ';
        });
        const ctx = bot.getAppContext();
        const originalHttpClient = ctx.httpClient;
        try {
            const details = await bot.simulate('меню', {
                platform: 'telegram',
                withDetails: true,
            });

            expect(details.outgoing).toBeUndefined();
            expect(ctx.httpClient).toBe(originalHttpClient);
        } finally {
            await bot.close();
        }
    });
});
