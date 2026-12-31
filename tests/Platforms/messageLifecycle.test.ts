import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BaseBotController, Bot } from '../../src';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';
import {
    MaxAdapter,
    TelegramAdapter,
    VkAdapter,
    MarusiaAdapter,
    T_MAX_APP,
    MaxRequest,
} from '../../src/plugins';

interface IApiCall {
    url: string;
    params: Record<string, string>;
}

function setup(response: unknown): { bot: Bot; calls: IApiCall[] } {
    const bot = new Bot();
    bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
    const calls: IApiCall[] = [];
    bot.getAppContext().httpClient = async (url, options): Promise<Response> => {
        const body = String(options?.body ?? '');
        const fields = body.startsWith('{')
            ? (JSON.parse(body) as Record<string, unknown>)
            : Object.fromEntries(new URLSearchParams(body));
        calls.push({
            url: String(url),
            params: Object.fromEntries(
                Object.entries(fields).map(([key, value]) => [key, String(value)]),
            ),
        });
        return Response.json(response);
    };
    return { bot, calls };
}

describe('Изоляция последовательных отправок', () => {
    it('повторная отправка контроллера возвращает новый messageId', async () => {
        const { bot } = setup(null);
        let id = 0;
        bot.getAppContext().httpClient = async (): Promise<Response> =>
            Response.json({ ok: true, result: { message_id: ++id } });
        bot.use(new TelegramAdapter('fake'));
        const controller = new BaseBotController(bot.getAppContext());
        controller.text = 'Сообщение';
        try {
            const first = await bot.sendTo({ platform: 'telegram', chatId: 10 }, controller);
            const second = await bot.sendTo({ platform: 'telegram', chatId: 20 }, controller);
            expect(first?.messageId).toBe(1);
            expect(second?.messageId).toBe(2);
        } finally {
            await bot.close();
        }
    });

    it('адрес и цитирование sendTo не утекают в следующую отправку', async () => {
        const { bot, calls } = setup({ ok: true, result: { message_id: 1 } });
        bot.use(new TelegramAdapter('fake'));
        const controller = new BaseBotController(bot.getAppContext());
        controller.userId = 42;
        controller.chatId = -100;
        controller.threadId = 5;
        controller.text = 'Сообщение';
        try {
            await bot.replyTo({ platform: 'telegram', chatId: -200, messageId: 7 }, controller);
            await bot.sendTo({ platform: 'telegram', userId: 20 }, controller);
            expect(calls[1]?.params.chat_id).toBe('20');
            expect(calls[1]?.params).not.toHaveProperty('reply_to_message_id');
            expect(controller.userId).toBe(42);
            expect(controller.chatId).toBe(-100);
            expect(controller.threadId).toBe(5);
        } finally {
            await bot.close();
        }
    });

    it('clearStoreData сбрасывает адрес разговора', () => {
        const controller = new BaseBotController();
        controller.chatId = -100;
        controller.threadId = 5;
        controller.clearStoreData();
        expect(controller.chatId).toBeNull();
        expect(controller.threadId).toBeNull();
    });

    it('голосовая платформа не выдаёт ссылку на сообщение по номеру реплики', async () => {
        const { bot } = setup(null);
        const adapter = new MarusiaAdapter();
        bot.use(adapter);
        const controller = new BaseBotController(bot.getAppContext());
        const query = adapter.getQueryExample('привет', 'actor', 1, {});
        try {
            expect(await adapter.setQueryData(query as never, controller)).toBe(true);
            expect(controller.messageId).toBe(1);
            expect(controller.messageRef).toBeNull();
        } finally {
            await bot.close();
        }
    });

    it('editMessage восстанавливает адрес входящего контроллера', async () => {
        const { bot, calls } = setup({ ok: true, result: { message_id: 7 } });
        bot.use(new TelegramAdapter('fake'));
        const controller = new BaseBotController(bot.getAppContext());
        controller.userId = 42;
        controller.chatId = -100;
        controller.threadId = 5;
        controller.text = 'Новый текст';
        try {
            await bot.editMessage(
                { platform: 'telegram', userId: 99, chatId: -200, messageId: 7 },
                controller,
            );
            // Правка реально ушла на адрес из ref, а контроллер вернул свой адрес.
            expect(calls).toHaveLength(1);
            expect(calls[0]?.url).toContain('editMessageText');
            expect(calls[0]?.params.chat_id).toBe('-200');
            expect(calls[0]?.params.message_id).toBe('7');
            expect([controller.userId, controller.chatId, controller.threadId]).toEqual([
                42, -100, 5,
            ]);
        } finally {
            await bot.close();
        }
    });
});

describe('VK: пространство ID сообщения', () => {
    it('sendTo получает messageId из развёрнутого ответа VkRequest', async () => {
        const { bot } = setup({ response: 123 });
        bot.use(new VkAdapter('fake'));
        try {
            expect(await bot.sendTo({ platform: 'vk', chatId: 2000000001 }, 'Текст')).toMatchObject(
                { messageId: 123 },
            );
        } finally {
            await bot.close();
        }
    });

    it('callback-ссылка содержит conversation scope', async () => {
        const { bot } = setup(null);
        const adapter = new VkAdapter('fake', { vk_load_user_info: false });
        bot.use(adapter);
        const controller = new BaseBotController(bot.getAppContext());
        controller.appType = 'vk';
        try {
            await adapter.setQueryData(
                {
                    type: 'message_event',
                    object: {
                        user_id: 42,
                        peer_id: 2000000001,
                        conversation_message_id: 7,
                        event_id: 'event',
                        payload: {},
                    },
                },
                controller,
            );
            expect(controller.messageRef).toMatchObject({
                messageId: 7,
                messageIdScope: 'conversation',
            });
        } finally {
            await bot.close();
        }
    });

    it.each(['platform', 'conversation'] as const)(
        'edit использует правильный параметр для %s',
        async (scope) => {
            const { bot, calls } = setup({ response: true });
            bot.use(new VkAdapter('fake'));
            try {
                const ref = {
                    platform: 'vk',
                    chatId: 2000000001,
                    messageId: 7,
                    messageIdScope: scope,
                };
                expect(await bot.editMessage(ref, 'Текст')).not.toBeNull();
                expect(calls[0]?.params[scope === 'conversation' ? 'cmid' : 'message_id']).toBe(
                    '7',
                );
                expect(calls[0]?.params).not.toHaveProperty(
                    scope === 'conversation' ? 'message_id' : 'cmid',
                );
            } finally {
                await bot.close();
            }
        },
    );

    it.each(['platform', 'conversation'] as const)(
        'delete использует правильный параметр для %s',
        async (scope) => {
            const { bot, calls } = setup({
                response: [
                    { peer_id: 2000000001, message_id: 7, conversation_message_id: 7, response: 1 },
                ],
            });
            bot.use(new VkAdapter('fake'));
            try {
                expect(
                    await bot.deleteMessage({
                        platform: 'vk',
                        chatId: 2000000001,
                        messageId: 7,
                        messageIdScope: scope,
                    }),
                ).toBe(true);
                expect(calls[0]?.params[scope === 'conversation' ? 'cmids' : 'message_ids']).toBe(
                    '7',
                );
                expect(calls[0]?.params).not.toHaveProperty(
                    scope === 'conversation' ? 'message_ids' : 'cmids',
                );
            } finally {
                await bot.close();
            }
        },
    );

    it('отрицательные результаты edit/delete не превращаются в успех', async () => {
        const { bot } = setup({ response: 0 });
        bot.use(new VkAdapter('fake'));
        const ref = { platform: 'vk', chatId: 2000000001, messageId: 7 };
        try {
            expect(await bot.editMessage(ref, 'Текст')).toBeNull();
            expect(await bot.deleteMessage(ref)).toBe(false);
        } finally {
            await bot.close();
        }
    });
});

describe('MAX: явный результат операции', () => {
    it('ошибка подготовки нового изображения не удаляет прежние вложения', async () => {
        const dir = createTestDir('lifecycle-max');
        const imagePath = join(dir, 'failed-image.png');
        writeFileSync(imagePath, Buffer.from([0xff, 0xd8, 0xff]));
        const { bot, calls } = setup({ success: true });
        bot.use(new MaxAdapter('fake'));
        const upload = jest.spyOn(MaxRequest.prototype, 'upload').mockResolvedValue(null);
        const controller = new BaseBotController(bot.getAppContext());
        controller.text = 'Новый текст';
        controller.card.addImage(imagePath, 'Фото');
        try {
            expect(
                await bot.editMessage(
                    { platform: T_MAX_APP, chatId: 10, messageId: 'mid' },
                    controller,
                ),
            ).toBeNull();
            // Подготовка карточки реально пыталась загрузить картинку и упала.
            expect(upload).toHaveBeenCalledTimes(1);
            // PUT /messages не отправлялся: старые вложения на сервере не тронуты.
            expect(calls).toHaveLength(0);
        } finally {
            await bot.close();
            await removeTestDir(dir);
        }
    });

    it.each(['', 'Новый текст'])(
        'явный пустой attachments очищает вложения, текст=%p',
        async (text) => {
            const { bot } = setup(null);
            bot.use(new MaxAdapter('fake'));
            let body: unknown;
            bot.getAppContext().httpClient = async (_url, options): Promise<Response> => {
                body = JSON.parse(String(options?.body));
                return Response.json({ success: true });
            };
            try {
                expect(
                    await new MaxRequest(bot.getAppContext()).messagesEdit('mid', text, {
                        attachments: [],
                    }),
                ).not.toBeNull();
                expect(body).toEqual(text ? { text, attachments: [] } : { attachments: [] });
            } finally {
                await bot.close();
            }
        },
    );

    it('success:false не считается успешным edit/delete', async () => {
        const { bot } = setup({ success: false });
        bot.use(new MaxAdapter('fake'));
        const ref = { platform: T_MAX_APP, chatId: 10, messageId: 'mid' };
        try {
            expect(await bot.editMessage(ref, 'Текст')).toBeNull();
            expect(await bot.deleteMessage(ref)).toBe(false);
        } finally {
            await bot.close();
        }
    });
});

describe('Отрицательный результат удаления отдельного сообщения', () => {
    it.each([
        { response: [{ peer_id: 2000000001, message_id: 7, response: 0 }] },
        { response: [{ peer_id: 2000000001, message_id: 8, response: 1 }] },
        { response: { '7': 0 } },
        { error: { error_code: 5, error_msg: 'denied' } },
    ])('VK не подтверждает удаление по постороннему/ошибочному результату %j', async (response) => {
        const { bot } = setup(response);
        bot.use(new VkAdapter('fake'));
        try {
            expect(
                await bot.deleteMessage({ platform: 'vk', chatId: 2000000001, messageId: 7 }),
            ).toBe(false);
        } finally {
            await bot.close();
        }
    });

    it('старая VK-ссылка без scope использует platform и принимает map-ответ', async () => {
        const { bot, calls } = setup({ response: { '7': 1 } });
        bot.use(new VkAdapter('fake'));
        try {
            expect(
                await bot.deleteMessage({ platform: 'vk', chatId: 2000000001, messageId: 7 }),
            ).toBe(true);
            expect(calls[0]?.params.message_ids).toBe('7');
        } finally {
            await bot.close();
        }
    });

    it('MAX принимает только явный положительный результат', async () => {
        const { bot } = setup({ success: true });
        bot.use(new MaxAdapter('fake'));
        const ref = { platform: T_MAX_APP, chatId: 10, messageId: 'mid' };
        try {
            expect(await bot.editMessage(ref, 'Текст')).toEqual(ref);
            expect(await bot.deleteMessage(ref)).toBe(true);
        } finally {
            await bot.close();
        }
    });
});

describe('MAX: индикатор «печатает»', () => {
    it('sendTyping уходит в /chats/{chatId}/actions с typing_on', async () => {
        const { bot, calls } = setup({ success: true });
        bot.use(new MaxAdapter('fake'));
        const controller = new BaseBotController(bot.getAppContext());
        controller.chatId = 909_001;
        const adapter = bot.getAppContext().platforms[T_MAX_APP]!;
        try {
            expect(await adapter.sendTyping!(controller)).toBe(true);
            expect(calls[0]?.url).toBe('https://platform-api2.max.ru/chats/909001/actions');
            expect(calls[0]?.params.action).toBe('typing_on');
        } finally {
            await bot.close();
        }
    });

    it('без chatId typing не вызывает API: /chats/{id} принимает только чат', async () => {
        const { bot, calls } = setup({ success: true });
        bot.use(new MaxAdapter('fake'));
        const controller = new BaseBotController(bot.getAppContext());
        controller.userId = 42;
        const adapter = bot.getAppContext().platforms[T_MAX_APP]!;
        try {
            expect(await adapter.sendTyping!(controller)).toBe(false);
            expect(calls).toHaveLength(0);
        } finally {
            await bot.close();
        }
    });
});
