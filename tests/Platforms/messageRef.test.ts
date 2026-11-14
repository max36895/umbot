/**
 * Адресация сообщений (A8): bot.sendTo/replyTo/editMessage/deleteMessage и
 * controller.messageRef. Ссылка (IMessageRef) собирается из идентификатора,
 * который адаптер извлекает из ответа API (getSentMessageId); неподдерживаемая
 * операция бросает BotUnsupportedError — молчаливого успеха нет.
 */
import { Bot, BaseBotController, BotUnsupportedError } from '../../src';
import {
    MarusiaAdapter,
    T_MARUSIA,
    T_TELEGRAM,
    TelegramAdapter,
    TelegramRequest,
} from '../../src/plugins';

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

describe('bot.sendTo(): Telegram', () => {
    it('возвращает ссылку на доставленное сообщение', async () => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('1:t'));
        const ref = await bot.sendTo({ platform: T_TELEGRAM, chatId: -1001 }, 'Напоминание');
        expect(ref).toEqual({ platform: T_TELEGRAM, chatId: -1001, messageId: 777 });
        const body = JSON.parse(calls[0].body) as { chat_id: number; text: string };
        expect(calls[0].url).toContain('/sendMessage');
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
            expect(JSON.parse(calls[0].body)).toMatchObject({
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
            expect(JSON.parse(calls[0].body)).not.toHaveProperty('message_thread_id');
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
            controller.card.images.push({ imageToken: `cached_photo_${i}`, desc: 'Фото' });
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
        controller.card.images.push({ imageToken: 'cached_photo', desc: 'Фото' });
        try {
            expect(
                await bot.sendTo({ platform: T_TELEGRAM, userId: 42, chatId: -1001 }, controller),
            ).toMatchObject({ messageId: 777, chatId: -1001 });
            expect(JSON.parse(calls[0].body).chat_id).toBe(-1001);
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
        const body = JSON.parse(calls[0].body) as { chat_id: number };
        expect(body.chat_id).toBe(-1001);
    });

    it('replyTo проставляет reply_to_message_id', async () => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('1:t'));
        const source = { platform: T_TELEGRAM, chatId: -1001, messageId: 42 } as const;
        const ref = await bot.replyTo(source, 'Ответ в тред');
        expect(ref?.messageId).toBe(777);
        const body = JSON.parse(calls[0].body) as { reply_to_message_id: number };
        expect(body.reply_to_message_id).toBe(42);
    });

    it('сообщение с кнопками уходит через sendTo', async () => {
        const { bot, calls } = makeBot(json(tgSendMessageResult));
        bot.use(new TelegramAdapter('1:t'));
        const ref = await bot.sendTo(
            { platform: T_TELEGRAM, chatId: -1001 },
            { text: 'Меню', buttons: ['Открыть'] },
        );
        expect(ref?.messageId).toBe(777);
        const body = JSON.parse(calls[0].body) as { text: string; reply_markup: string };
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
        const body = JSON.parse(calls[0].body) as {
            text: string;
            message_id: number;
            chat_id: number;
            reply_markup: string;
        };
        expect(calls[0].url).toContain('/editMessageText');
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
    it('удаляет сообщение по ссылке', async () => {
        const { bot, calls } = makeBot(json({ ok: true, result: true }));
        bot.use(new TelegramAdapter('1:t'));
        await expect(
            bot.deleteMessage({ platform: T_TELEGRAM, chatId: -1001, messageId: 42 }),
        ).resolves.toBe(true);
        const body = JSON.parse(calls[0].body) as { message_id: number; chat_id: number };
        expect(calls[0].url).toContain('/deleteMessage');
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

    it('spies TelegramRequest для проверки захвата sentMessageId через checkSendResult', async () => {
        const { bot } = makeBot(json({ ok: true, result: { message_id: 9 } }));
        bot.use(new TelegramAdapter('1:t'));
        jest.spyOn(TelegramRequest.prototype, 'sendMessage').mockResolvedValue({
            ok: true,
            result: { message_id: 9 },
        });
        const ref = await bot.sendTo({ platform: T_TELEGRAM, chatId: -1001 }, 'Через спай');
        expect(ref?.messageId).toBe(9);
    });
});
