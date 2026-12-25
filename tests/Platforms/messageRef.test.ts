/**
 * Адресация сообщений: bot.sendTo/replyTo/editMessage/deleteMessage и
 * controller.messageRef. Ссылка (IMessageRef) собирается из идентификатора,
 * который адаптер извлекает из ответа API (getSentMessageId); неподдерживаемая
 * операция бросает BotUnsupportedError — молчаливого успеха нет.
 */
import { Bot, BaseBotController, BotController, BotUnsupportedError, IImageType } from '../../src';
import {
    MarusiaAdapter,
    MaxAdapter,
    T_MARUSIA,
    T_MAX_APP,
    T_TELEGRAM,
    T_VIBER,
    T_VK,
    TelegramAdapter,
    ViberAdapter,
    VkAdapter,
} from '../../src/plugins';
import { getMessageAddressParams } from '../../src/plugins/platforms/Telegram/utils';

interface ICall {
    url: string;
    body: string;
}

function makeBot(response: () => Promise<Response>): { bot: Bot; calls: ICall[] } {
    const bot = new Bot();
    bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    const calls: ICall[] = [];
    bot.getAppContext().httpClient = async (url, options): Promise<Response> => {
        const body = options?.body;
        const fields: Record<string, string> = {};
        if (body instanceof FormData) {
            body.forEach((value, key) => {
                fields[key] = String(value);
            });
        }
        calls.push({
            url: String(url),
            body: body instanceof FormData ? JSON.stringify(fields) : String(body ?? ''),
        });
        return response();
    };
    return { bot, calls };
}

const json =
    (data: unknown, status = 200) =>
    (): Promise<Response> =>
        Promise.resolve(Response.json(data, { status }));

const tgSendMessageResult = { ok: true, result: { message_id: 777, chat: { id: -1001 } } };

afterEach(() => {
    jest.restoreAllMocks();
});

it.each(['photo', 'album'] as const)(
    'replyTo сохраняет цитирование и тему для %s',
    async (kind) => {
        const message = { message_id: 777, chat: { id: -1001 } };
        const { bot, calls } = makeBot(
            json({ ok: true, result: kind === 'album' ? [message] : message }),
        );
        bot.use(new TelegramAdapter('test-token'));
        const controller = new BaseBotController(bot.getAppContext());
        controller.card.addImage('unused');
        controller.card.images[0]!.imageToken = 'cached-photo';
        if (kind === 'album') {
            controller.card.isOne = false;
            controller.card.addImage('unused-2');
            controller.card.images[1]!.imageToken = 'cached-photo-2';
        }
        try {
            const ref = await bot.replyTo(
                { platform: T_TELEGRAM, chatId: -1001, messageId: 55, threadId: 9 },
                controller,
            );
            expect(ref?.messageId).toBe(777);
            const method = kind === 'photo' ? 'sendPhoto' : 'sendMediaGroup';
            const sent = calls.find((call) => call.url.endsWith(method));
            expect(sent).toBeDefined();
            const fields = JSON.parse(sent!.body) as Record<string, unknown>;
            expect(JSON.parse(String(fields.reply_parameters))).toEqual({ message_id: 55 });
            expect(String(fields.message_thread_id)).toBe('9');
        } finally {
            await bot.close();
        }
    },
);

describe('bot.replyTo(): VK, MAX, Viber', () => {
    it('VK: глобальный message_id уходит в reply_to', async () => {
        const { bot, calls } = makeBot(json({ response: 1 }));
        bot.use(new VkAdapter('vk-token'));
        try {
            const ref = await bot.replyTo(
                { platform: T_VK, chatId: 2000000001, messageId: 77 },
                'Ответ',
            );
            expect(ref?.messageId).toBe(1);
            const body = new URLSearchParams(calls[0]?.body ?? '');
            expect(body.get('reply_to')).toBe('77');
            expect(body.has('forward')).toBe(false);
        } finally {
            await bot.close();
        }
    });

    it('VK: conversation_message_id уходит в forward.is_reply', async () => {
        const { bot, calls } = makeBot(json({ response: 1 }));
        bot.use(new VkAdapter('vk-token'));
        try {
            await bot.replyTo(
                {
                    platform: T_VK,
                    chatId: 2000000001,
                    messageId: 12,
                    messageIdScope: 'conversation',
                },
                'Ответ',
            );
            const body = new URLSearchParams(calls[0]?.body ?? '');
            expect(body.has('reply_to')).toBe(false);
            expect(JSON.parse(body.get('forward') ?? '{}')).toEqual({
                peer_id: 2000000001,
                conversation_message_ids: [12],
                is_reply: true,
            });
        } finally {
            await bot.close();
        }
    });

    it('VK: scope цели replyTo не остаётся в переиспользуемом контроллере', async () => {
        const { bot, calls } = makeBot(json({ response: 1 }));
        bot.use(new VkAdapter('vk-token'));
        const controller = new BaseBotController(bot.getAppContext());
        controller.text = 'Ответ';
        try {
            await bot.sendTo({ platform: T_VK, chatId: 2000000001 }, controller, {
                replyTo: {
                    platform: T_VK,
                    chatId: 2000000001,
                    messageId: 12,
                    messageIdScope: 'conversation',
                },
            });
            expect(controller.platformOptions.replyToMessageIdScope).toBeUndefined();
            controller.text = 'Ещё';
            await bot.sendTo({ platform: T_VK, chatId: 2000000001 }, controller);
            const body = new URLSearchParams(calls[1]?.body ?? '');
            expect(body.has('forward')).toBe(false);
            expect(body.has('reply_to')).toBe(false);
        } finally {
            await bot.close();
        }
    });

    it('MAX: mid цели уходит в link.type=reply', async () => {
        const { bot, calls } = makeBot(
            json({ success: true, message: { body: { mid: 'mid.1' } } }),
        );
        bot.use(new MaxAdapter('max-token'));
        try {
            const ref = await bot.replyTo(
                { platform: T_MAX_APP, chatId: 10, messageId: 'mid.42' },
                'Ответ',
            );
            expect(ref?.messageId).toBe('mid.1');
            const body = JSON.parse(calls[0]?.body ?? '{}') as { link?: unknown };
            expect(body.link).toEqual({ type: 'reply', mid: 'mid.42' });
        } finally {
            await bot.close();
        }
    });

    it('Viber: предупреждает один раз, сообщение отправляется без цитирования', async () => {
        const warn = jest.fn();
        const bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn });
        const calls: ICall[] = [];
        bot.getAppContext().httpClient = async (url, options): Promise<Response> => {
            calls.push({ url: String(url), body: String(options?.body ?? '') });
            return Response.json({ status: 0, status_message: 'ok', message_token: 1 });
        };
        bot.use(new ViberAdapter('viber-token', { viber_sender: 'Bot' }));
        try {
            const ref = await bot.replyTo(
                { platform: T_VIBER, userId: 'u-1', messageId: 5 },
                'Ответ',
            );
            expect(ref?.messageId).toBe(1);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(String(warn.mock.calls[0]?.[0])).toContain(
                'не поддерживает ответ с цитированием',
            );
            await bot.replyTo({ platform: T_VIBER, userId: 'u-1', messageId: 5 }, 'Ещё');
            expect(warn).toHaveBeenCalledTimes(1);
            expect(calls).toHaveLength(2);
        } finally {
            await bot.close();
        }
    });
});

describe('bot.sendTo(): Telegram', () => {
    it('возвращает ссылку на доставленное сообщение', async () => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('1:t'));
        const ref = await bot.sendTo({ platform: T_TELEGRAM, chatId: -1001 }, 'Напоминание');
        expect(ref).toEqual({ platform: T_TELEGRAM, chatId: -1001, messageId: 777 });
        const body = JSON.parse(calls[0]!.body) as { chat_id: number; text: string };
        expect(calls[0]!.url).toContain('/sendMessage');
        expect(body.chat_id).toBe(-1001);
        expect(body.text).toBe('Напоминание');
    });

    it.each([55, '55'])('sendTo передаёт тему %p в API Telegram', async (threadId) => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('1:t'));
        try {
            const ref = await bot.sendTo(
                { platform: T_TELEGRAM, chatId: -1001, threadId },
                'В тему',
            );
            expect(JSON.parse(calls[0]!.body)).toMatchObject({
                chat_id: -1001,
                message_thread_id: 55,
            });
            expect(ref?.threadId).toBe(threadId);
        } finally {
            await bot.close();
        }
    });

    it('sendTo без темы не наследует threadId повторно используемого контроллера', async () => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('1:t'));
        const controller = new BaseBotController(bot.getAppContext());
        controller.text = 'Повторная отправка';
        controller.threadId = 55;
        try {
            const ref = await bot.sendTo({ platform: T_TELEGRAM, chatId: -1002 }, controller);
            expect(JSON.parse(calls[0]!.body)).not.toHaveProperty('message_thread_id');
            expect(ref).not.toHaveProperty('threadId');
        } finally {
            await bot.close();
        }
    });

    it.each([1, 2])('sendTo передаёт тему при отправке %i изображений', async (count) => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('1:t'));
        const controller = new BaseBotController(bot.getAppContext());
        controller.text = 'Фото в тему';
        for (let i = 0; i < count; i++) {
            // imageDir не задан намеренно: адаптер использует imageToken.
            controller.card.images.push({
                imageToken: `cached_photo_${i}`,
                desc: 'Фото',
            } as unknown as IImageType);
        }
        controller.card.isOne = count === 1;
        try {
            await bot.sendTo({ platform: T_TELEGRAM, chatId: -1001, threadId: 55 }, controller);
            expect(
                calls.some((call) =>
                    call.url.includes(count === 1 ? '/sendPhoto' : '/sendMediaGroup'),
                ),
            ).toBe(true);
            for (const call of calls) {
                const body = JSON.parse(call.body) as {
                    chat_id: string | number;
                    message_thread_id: string | number;
                };
                expect(String(body.chat_id)).toBe('-1001');
                expect(Number(body.message_thread_id)).toBe(55);
            }
        } finally {
            await bot.close();
        }
    });

    it('sendTo возвращает ссылку на одиночное фото без текстового сообщения', async () => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('fake'));
        const controller = new BaseBotController(bot.getAppContext());
        // imageDir не задан намеренно: адаптер использует imageToken.
        controller.card.images.push({
            imageToken: 'cached_photo',
            desc: 'Фото',
        } as unknown as IImageType);
        try {
            expect(
                await bot.sendTo({ platform: T_TELEGRAM, userId: 42, chatId: -1001 }, controller),
            ).toMatchObject({ messageId: 777, chatId: -1001 });
            expect(JSON.parse(calls[0]!.body).chat_id).toBe(-1001);
        } finally {
            await bot.close();
        }
    });

    it('webhook-reply передаёт тему входящего сообщения', async () => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('1:t', { telegram_webhook_reply: true }));
        bot.initBotController(BaseBotController);
        bot.addCommand('reply', ['тема'], (_text, ctx) => {
            ctx.text = 'Ответ в тему';
        });
        try {
            const response = await bot.run(T_TELEGRAM, {
                update_id: 1,
                message: {
                    message_id: 1,
                    from: { id: 42, first_name: 'U', is_bot: false },
                    chat: { id: -1001, type: 'supergroup', is_forum: true },
                    message_thread_id: 55,
                    text: 'тема',
                },
            });
            expect(response).toMatchObject({
                method: 'sendMessage',
                chat_id: -1001,
                message_thread_id: 55,
            });
            expect(calls).toHaveLength(0);
        } finally {
            await bot.close();
        }
    });

    it('адресует в чат, а не пользователю, при обоих полях адреса', async () => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('1:t'));
        const ref = await bot.sendTo(
            { platform: T_TELEGRAM, chatId: -1001, userId: 42 },
            'В группу',
        );
        expect(ref?.chatId).toBe(-1001);
        const body = JSON.parse(calls[0]!.body) as { chat_id: number };
        expect(body.chat_id).toBe(-1001);
    });

    it('replyTo проставляет reply_parameters', async () => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('1:t'));
        const source = { platform: T_TELEGRAM, chatId: -1001, messageId: 42 } as const;
        const ref = await bot.replyTo(source, 'Ответ в тред');
        expect(ref?.messageId).toBe(777);
        const body = JSON.parse(calls[0]!.body) as { reply_parameters: string };
        expect(JSON.parse(body.reply_parameters)).toEqual({ message_id: 42 });
    });

    it('сообщение с кнопками уходит через sendTo', async () => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('1:t'));
        const ref = await bot.sendTo(
            { platform: T_TELEGRAM, chatId: -1001 },
            { text: 'Меню', buttons: ['Открыть'] },
        );
        expect(ref?.messageId).toBe(777);
        const body = JSON.parse(calls[0]!.body) as { text: string; reply_markup: string };
        expect(body.text).toBe('Меню');
        expect(body.reply_markup).toContain('Открыть');
    });

    it('без getSentMessageId-ответа API ссылка недоступна (null, не тихий успех)', async () => {
        const { bot } = makeBot(json({ ok: true, result: null }));
        bot.use(new TelegramAdapter('1:t'));
        const ref = await bot.sendTo({ platform: T_TELEGRAM, chatId: -1001 }, 'Текст');
        expect(ref).toBeNull();
    });
});

describe('bot.editMessage(): Telegram', () => {
    it('изменяет текст и кнопки сообщения по ссылке', async () => {
        const { bot, calls } = makeBot(
            json({ ok: true, result: { message_id: 777, chat: { id: -1001 } } }),
        );
        bot.use(new TelegramAdapter('1:t'));
        const ref = await bot.editMessage(
            { platform: T_TELEGRAM, chatId: -1001, messageId: 42 },
            { text: 'Готово', buttons: ['Заново'] },
        );
        expect(ref?.messageId).toBe(42);
        const body = JSON.parse(calls[0]!.body) as {
            text: string;
            message_id: number;
            chat_id: number;
            reply_markup: string;
        };
        expect(calls[0]!.url).toContain('/editMessageText');
        expect(body.chat_id).toBe(-1001);
        expect(body.message_id).toBe(42);
        expect(body.text).toBe('Готово');
        expect(body.reply_markup).toContain('Заново');
    });

    it('отказ API — null', async () => {
        const { bot } = makeBot(json({ ok: false, result: null, error_code: 400 }));
        bot.use(new TelegramAdapter('1:t'));
        const ref = await bot.editMessage(
            { platform: T_TELEGRAM, chatId: -1001, messageId: 42 },
            'Готово',
        );
        expect(ref).toBeNull();
    });
});

describe('bot.deleteMessage(): Telegram', () => {
    it('без адреса Telegram отклоняет удаление до HTTP', async () => {
        const { bot, calls } = makeBot(json({ ok: true, result: true }));
        bot.use(new TelegramAdapter('1:t'));
        await expect(bot.deleteMessage({ platform: T_TELEGRAM, messageId: 42 })).rejects.toThrow(
            /chatId/,
        );
        expect(calls).toHaveLength(0);
    });

    it('удаляет сообщение по ссылке', async () => {
        const { bot, calls } = makeBot(json({ ok: true, result: true }));
        bot.use(new TelegramAdapter('1:t'));
        await expect(
            bot.deleteMessage({ platform: T_TELEGRAM, chatId: -1001, messageId: 42 }),
        ).resolves.toBe(true);
        const body = JSON.parse(calls[0]!.body) as { message_id: number; chat_id: number };
        expect(calls[0]!.url).toContain('/deleteMessage');
        expect(body.chat_id).toBe(-1001);
        expect(body.message_id).toBe(42);
    });
});

describe('неподдерживаемые операции — BotUnsupportedError', () => {
    it('editMessage на платформе без capability бросает ошибку', async () => {
        const { bot } = makeBot(json({ ok: true, result: {} }));
        bot.use(new MarusiaAdapter('m:t'));
        await expect(
            bot.editMessage({ platform: T_MARUSIA, userId: 42, messageId: 1 }, 'Новый текст'),
        ).rejects.toBeInstanceOf(BotUnsupportedError);
    });

    it('deleteMessage на платформе без capability бросает ошибку', async () => {
        const { bot } = makeBot(json({ ok: true, result: {} }));
        bot.use(new MarusiaAdapter('m:t'));
        await expect(
            bot.deleteMessage({ platform: T_MARUSIA, userId: 42, messageId: 1 }),
        ).rejects.toBeInstanceOf(BotUnsupportedError);
    });
});

describe('controller.messageRef: адрес сообщения текущего запроса', () => {
    it('собирает ссылку из chatId и messageId входящего сообщения', async () => {
        const { bot } = makeBot(json({ ok: true, result: {} }));
        bot.use(new TelegramAdapter('1:t'));
        let seen: unknown = null;
        class RefController extends BaseBotController {
            action(): void {
                seen = this.messageRef;
            }
        }
        bot.initBotController(RefController);
        await bot.webhookEvent(
            JSON.stringify({
                update_id: 1,
                message: {
                    message_id: 55,
                    from: { id: 42, is_bot: false, first_name: 'U' },
                    chat: { id: -1001, type: 'supergroup' },
                    text: 'привет',
                },
            }),
            {},
        );
        expect(seen).toEqual({ platform: T_TELEGRAM, chatId: -1001, userId: 42, messageId: 55 });
    });

    it('callback в теме форума даёт полный ключ разговорной сессии (chatId + threadId)', async () => {
        const { bot } = makeBot(json({ ok: true, result: {} }));
        bot.use(new TelegramAdapter('1:t'));
        const seen: Record<string, unknown> = {};
        class CallbackController extends BaseBotController {
            action(): void {
                seen.chatId = this.chatId;
                seen.threadId = this.threadId;
                seen.userId = this.userId;
            }
        }
        bot.initBotController(CallbackController);
        await bot.webhookEvent(
            JSON.stringify({
                update_id: 1,
                callback_query: {
                    id: 'cb-1',
                    from: { id: 42, is_bot: false, first_name: 'U' },
                    // Кнопка под сообщением внутри темы форума
                    message: {
                        message_id: 55,
                        message_thread_id: 9,
                        chat: { id: -1001, type: 'supergroup' },
                        date: 1700000000,
                    },
                    data: 'buy',
                },
            }),
            {},
        );
        // Без темы callback попал бы в другую очередь и другое разговорное состояние
        expect(seen).toEqual({ chatId: -1001, threadId: 9, userId: 42 });
    });

    it('апдейт message без chat — некорректный: 200 без обработки, handler не вызван', async () => {
        const { bot } = makeBot(json({ ok: true, result: {} }));
        bot.use(new TelegramAdapter('1:t'));
        let handled = false;
        class ShouldNotRunController extends BaseBotController {
            action(): void {
                handled = true;
            }
        }
        bot.initBotController(ShouldNotRunController);
        const result = await bot.webhookEvent(
            JSON.stringify({
                update_id: 1,
                message: { message_id: 55, text: 'привет' },
            }),
            {},
        );
        // 200, а не 5xx: на ошибку Telegram повторил бы апдейт бесконечно
        expect(result.statusCode).toBe(200);
        expect(handled).toBe(false);
    });
});

describe('getMessageAddressParams: приведение адресов Telegram к числам', () => {
    it('строковые threadId и replyTo приводятся к Integer, битые отфильтровываются', () => {
        // IMessageRef хранит messageId строкой или числом: Telegram требует Integer
        expect(
            getMessageAddressParams({
                threadId: '9',
                platformOptions: { replyToMessageId: '55' },
            } as unknown as BotController),
        ).toEqual({ message_thread_id: 9, reply_parameters: JSON.stringify({ message_id: 55 }) });
        expect(
            getMessageAddressParams({
                threadId: 5,
                platformOptions: {},
            } as unknown as BotController),
        ).toEqual({ message_thread_id: 5 });
        // Оба битых — параметров нет вообще, а не мусорные NaN в запросе
        expect(
            getMessageAddressParams({
                threadId: 'не число',
                platformOptions: { replyToMessageId: 'abc' },
            } as unknown as BotController),
        ).toBeNull();
    });
});
