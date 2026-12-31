/**
 * адресация исходящих сообщений Telegram (тема форума и
 * цитирование), скрытые (ephemeral) ответы Bot API 10.2+ и восстановление
 * состояния отправки контроллера после проактивной отправки.
 */
import { Bot, BaseBotController } from '../../../src';
import type { IMessageRef } from '../../../src/core/interfaces/IBot';
import { makeTelegramApi, sendDocument, T_TELEGRAM, TelegramAdapter } from '../../../src/plugins';

interface ICall {
    url: string;
    body: Record<string, unknown>;
    form: Record<string, string> | null;
}

/** Бот с мок-HTTP-клиентом: реальных запросов к api.telegram.org нет. */
function makeBot(
    result: unknown = { ok: true, result: { message_id: 777, chat: { id: -1001 } } },
    options?: ConstructorParameters<typeof TelegramAdapter>[1],
): { bot: Bot; adapter: TelegramAdapter; calls: ICall[] } {
    const bot = new Bot();
    bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    const calls: ICall[] = [];
    bot.getAppContext().httpClient = async (url, init): Promise<Response> => {
        let form: Record<string, string> | null = null;
        let body: Record<string, unknown> = {};
        if (init?.body instanceof FormData) {
            form = {};
            init.body.forEach((value, key) => {
                form![key] = String(value);
            });
        } else {
            try {
                body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            } catch {
                body = {};
            }
        }
        calls.push({ url: String(url), body, form });
        return Response.json(result);
    };
    const adapter = new TelegramAdapter('1:test-token', options);
    bot.use(adapter);
    return { bot, adapter, calls };
}

/** Контроллер «запроса в теме форума» с адресом чата и пользователя. */
function makeController(bot: Bot): BaseBotController {
    const controller = new BaseBotController(bot.getAppContext());
    controller.appType = T_TELEGRAM;
    controller.userId = 42;
    controller.chatId = -1001;
    controller.threadId = 9;
    controller.platformOptions.requestData = {
        [T_TELEGRAM]: { chatId: -1001 },
    };
    controller.setApiFactory((current) => makeTelegramApi(current));
    return controller;
}

describe('Telegram: тема форума в исходящих вызовах', () => {
    it('sendTyping передаёт message_thread_id', async () => {
        const { bot, adapter, calls } = makeBot();
        const controller = makeController(bot);
        const ok = await adapter.sendTyping(controller);

        expect(ok).toBe(true);
        expect(calls[0]?.url).toContain('/sendChatAction');
        expect(calls[0]?.body).toMatchObject({
            action: 'typing',
            chat_id: -1001,
            message_thread_id: 9,
        });
    });

    it('controller.api.sendPhoto передаёт тему и цитирование', async () => {
        const { bot, calls } = makeBot();
        const controller = makeController(bot);
        controller.platformOptions.replyToMessageId = 55;

        await controller.api?.sendPhoto('AgACAgIAAxk-file', { caption: 'фото' });

        expect(calls[0]?.body).toMatchObject({
            photo: 'AgACAgIAAxk-file',
            chat_id: -1001,
            caption: 'фото',
            message_thread_id: 9,
            reply_parameters: JSON.stringify({ message_id: 55 }),
        });
    });

    it('sendDocument(ctx, buffer) сохраняет тему и цитирование', async () => {
        const { bot, calls } = makeBot();
        const controller = makeController(bot);
        controller.platformOptions.replyToMessageId = 55;

        await expect(
            sendDocument(controller, { buffer: Buffer.from('%PDF-1.4'), filename: 'report.pdf' }),
        ).resolves.toBe(true);

        const sent = calls.find((call) => call.url.endsWith('/sendDocument'));
        expect(sent?.form).toMatchObject({
            chat_id: '-1001',
            message_thread_id: '9',
            reply_parameters: JSON.stringify({ message_id: 55 }),
        });
        expect(sent?.form?.document).toBe('[object File]');
    });
});

describe('Telegram: editMessage без текста', () => {
    it('перерисовывает inline-клавиатуру методом editMessageReplyMarkup', async () => {
        const { bot, adapter, calls } = makeBot();
        const controller = makeController(bot);
        controller.buttons.addBtn('Сайт', 'https://example.com');
        const ref: IMessageRef = { platform: T_TELEGRAM, chatId: -1001, messageId: 55 };

        const result = await adapter.editMessage(ref, controller);

        expect(result).toBe(ref);
        expect(calls[0]?.url).toContain('/editMessageReplyMarkup');
        expect(calls[0]?.body.message_id).toBe(55);
        expect(String(calls[0]?.body.reply_markup)).toContain('inline_keyboard');
    });

    it('без текста и кнопок возвращает null с предупреждением', async () => {
        const { bot, adapter, calls } = makeBot();
        const controller = makeController(bot);
        const warn = jest.fn();
        bot.setLogger({ log: () => {}, error: () => {}, warn });
        const result = await adapter.editMessage(
            { platform: T_TELEGRAM, chatId: -1001, messageId: 55 },
            controller,
        );

        expect(result).toBeNull();
        expect(calls).toHaveLength(0);
        expect(warn.mock.calls[0]?.[0]).toContain('не заданы ни текст');
    });
});

describe('Telegram: скрытые (ephemeral) сообщения', () => {
    it('sendEphemeral отправляет sendMessage с ephemeral_message_parameters', async () => {
        const { bot, adapter, calls } = makeBot();
        const controller = makeController(bot);
        controller.text = 'Код 1234';

        const ok = await adapter.sendEphemeral(42, controller);

        expect(ok).toBe(true);
        expect(calls[0]?.url).toContain('/sendMessage');
        expect(calls[0]?.body).toMatchObject({
            chat_id: -1001,
            ephemeral_message_parameters: { receiver_user_id: 42 },
        });
    });

    it('bot.ephemeral() работает через capability sendEphemeral', async () => {
        const { bot, calls } = makeBot();

        const ok = await bot.ephemeral({ platform: T_TELEGRAM, userId: 42 }, 'Код 1234');

        expect(ok).toBe(true);
        expect(calls[0]?.body).toMatchObject({
            chat_id: 42,
            text: 'Код 1234',
            ephemeral_message_parameters: { receiver_user_id: 42 },
        });
    });

    it.each([-200, undefined])(
        'bot.ephemeral() использует явный адрес с chatId=%s при отправке контроллера',
        async (chatId) => {
            const { bot, calls } = makeBot();
            const controller = makeController(bot);
            controller.platformOptions.chatId = -300;
            controller.text = 'Код 1234';

            await expect(
                bot.ephemeral(
                    {
                        platform: T_TELEGRAM,
                        userId: 42,
                        ...(chatId === undefined ? {} : { chatId }),
                    },
                    controller,
                ),
            ).resolves.toBe(true);
            expect(calls[0]?.body.chat_id).toBe(chatId ?? 42);
            expect(calls[0]?.body.message_thread_id).toBeUndefined();
            expect(controller.chatId).toBe(-1001);
            expect(controller.platformOptions.chatId).toBe(-300);
            expect(controller.threadId).toBe(9);
        },
    );

    it('флаг platformOptions.ephemeral на синхронном ответе уходит скрыто', async () => {
        const { bot, adapter, calls } = makeBot();
        const controller = makeController(bot);
        controller.text = 'Код 1234';
        controller.platformOptions.ephemeral = true;

        await adapter.getContent(controller);

        expect(calls[0]?.body).toMatchObject({
            text: 'Код 1234',
            ephemeral_message_parameters: { receiver_user_id: 42 },
        });
    });

    it('карточки не отправляются публично при скрытом ответе', async () => {
        const { bot, adapter, calls } = makeBot();
        const controller = makeController(bot);
        controller.text = 'Код 1234';
        controller.platformOptions.ephemeral = true;
        controller.card.addImage('cached-photo');
        controller.card.images[0]!.imageToken = 'cached-photo';

        await adapter.getContent(controller);

        expect(calls).toHaveLength(1);
        expect(calls[0]?.url).toContain('/sendMessage');
        expect(calls[0]?.body.chat_id).toBe(-1001);
        expect(calls[0]?.body.ephemeral_message_parameters).toEqual({ receiver_user_id: 42 });
        expect(controller.platformOptions.sendFailed).toBe(true);
    });

    it('webhook-reply не используется: скрытый ответ идёт обычным POST', async () => {
        const { bot, adapter, calls } = makeBot(undefined, { telegram_webhook_reply: true });
        const controller = makeController(bot);
        controller.text = 'Код 1234';
        controller.platformOptions.ephemeral = true;

        const content = await adapter.getContent(controller);

        expect(content).toBe('ok');
        expect(calls[0]?.url).toContain('/sendMessage');
        expect(calls[0]?.body.ephemeral_message_parameters).toMatchObject({
            receiver_user_id: 42,
        });
    });

    it('без числового получателя скрытый ответ не уходит публично', async () => {
        const { bot, adapter, calls } = makeBot();
        const controller = makeController(bot);
        controller.userId = 'not-a-number';
        controller.text = 'Код 1234';
        controller.platformOptions.ephemeral = true;

        await adapter.getContent(controller);

        expect(calls).toHaveLength(0);
        expect(controller.platformOptions.sendFailed).toBe(true);
    });

    it('message_id=0 у ephemeral-сообщения не даёт ложную ссылку', async () => {
        const { adapter } = makeBot();
        expect(
            adapter.getSentMessageId({
                ok: true,
                result: { message_id: 0, ephemeral_message_id: 5 },
            }),
        ).toBeNull();
    });
});

describe('sentMessageId после проактивной отправки', () => {
    it('bot.send(userId, ctx) не оставляет id проактивного сообщения', async () => {
        const { bot } = makeBot();
        const controller = new BaseBotController(bot.getAppContext());
        controller.userId = 42;
        controller.text = 'Напоминание';
        controller.platformOptions.sentMessageId = 501;

        await bot.send(42, controller, T_TELEGRAM);

        expect(controller.platformOptions.sentMessageId).toBe(501);
    });

    it('bot.sendTo(dest, ctx) возвращает ссылку и восстанавливает прежнее состояние', async () => {
        const { bot } = makeBot();
        const controller = new BaseBotController(bot.getAppContext());
        controller.text = 'Напоминание';
        controller.platformOptions.sentMessageId = 501;

        const ref = await bot.sendTo({ platform: T_TELEGRAM, chatId: -1001 }, controller);

        expect(ref?.messageId).toBe(777);
        expect(controller.platformOptions.sentMessageId).toBe(501);
    });
});
