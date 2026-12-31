/**
 * Регрессионные тесты устойчивости вебхук-конвейера к мусорному вводу.
 *
 * Все точки JSON.parse на пути запроса защищены (Bot.#parseContent, webhookHandle,
 * webhookEvent, tryParse/normalizeActionPayload для payload кнопок, isCorrectQuery у VK).
 * Тест фиксирует контракт: битое тело или битые поля апдейта не дают HTTP 5xx —
 * на 5xx платформы ретраят доставку бесконечно.
 */
import { createHmac } from 'node:crypto';
import { Bot, BotController } from '../../src';
import {
    AlisaAdapter,
    MarusiaAdapter,
    MaxAdapter,
    SmartAppAdapter,
    T_TELEGRAM,
    TelegramAdapter,
    ViberAdapter,
    VkAdapter,
} from '../../src/plugins';

class SilentController extends BotController {
    action(): void {
        this.skipAutoReply = true;
    }
}

function createBot(): Bot {
    const bot = new Bot();
    bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    bot.setAppConfig({ isLocalStorage: true });
    bot.initBotController(SilentController);
    return bot;
}

describe('Мусорное тело вебхука', () => {
    it('валидный JSON неизвестной формы → 400', async () => {
        const bot = createBot();
        bot.use(new TelegramAdapter('tg-token'));
        const result = await bot.webhookEvent(JSON.stringify({ unknown: 'shape' }), {});
        expect(result.statusCode).toBe(400);
    });

    it('JSON-массив вместо объекта → 400', async () => {
        const bot = createBot();
        bot.use(new TelegramAdapter('tg-token'));
        const result = await bot.webhookEvent(JSON.stringify([1, 2, 3]), {});
        expect(result.statusCode).toBe(400);
    });
});

describe('Битый JSON в payload-полях апдейта', () => {
    const expectNot5xx = async (bot: Bot, update: unknown, expected = 200): Promise<void> => {
        const result = await bot.webhookEvent(JSON.stringify(update), {});
        // Контракт выживания: точный ответ платформе, а не 5xx/ретрай.
        expect(result.statusCode).toBe(expected);
    };

    it('Telegram: callback_query с битым data', async () => {
        const bot = createBot();
        bot.use(new TelegramAdapter('tg-token'));
        await expectNot5xx(bot, {
            update_id: 1,
            callback_query: {
                id: 'cb-1',
                from: { id: 42 },
                message: { message_id: 1, chat: { id: 42, type: 'private' }, date: 1 },
                data: '{битый json',
            },
        });
    });

    it('VK: message_new с битым payload', async () => {
        const bot = createBot();
        bot.use(new VkAdapter('vk-token'));
        await expectNot5xx(bot, {
            type: 'message_new',
            group_id: 1,
            object: { message: { from_id: 42, text: 'привет', payload: '{битый json' } },
        });
    });

    it('MAX: message_callback с битым payload', async () => {
        const bot = createBot();
        bot.use(new MaxAdapter('max-token'));
        await expectNot5xx(bot, {
            update_type: 'message_callback',
            timestamp: 1,
            callback: { callback_id: 'cb-1', payload: '{битый json', user: { user_id: 42 } },
        });
    });

    it('Alisa: запрос с битым request.payload', async () => {
        const bot = createBot();
        bot.use(new AlisaAdapter());
        await expectNot5xx(bot, {
            meta: { client_id: 'yandex.searchplugin' },
            request: { command: 'привет', original_utterance: 'привет', payload: '{битый json' },
            session: {
                message_id: 1,
                session_id: 's-1',
                skill_id: 'SKILL',
                application: { application_id: 'APP-ID' },
            },
            version: '1.0',
        });
    });

    it('Marusia: запрос с битым request.payload', async () => {
        const bot = createBot();
        bot.use(new MarusiaAdapter());
        await expectNot5xx(bot, {
            request: { command: 'привет', original_utterance: 'привет', payload: '{битый json' },
            session: {
                message_id: 1,
                session_id: 's-1',
                skill_id: 'skill',
                application: { application_id: 'app-id' },
            },
            version: '1.1',
        });
    });

    it('Viber: message с битым tracking_data', async () => {
        const bot = createBot();
        bot.use(new ViberAdapter('viber-token'));
        const body = JSON.stringify({
            event: 'message',
            timestamp: 1,
            message_token: 1,
            sender: { id: 'u-1' },
            message: { type: 'text', text: 'привет', tracking_data: '{битый json' },
        });
        const signature = createHmac('sha256', 'viber-token').update(body).digest('hex');
        const result = await bot.webhookEvent(body, {
            'x-viber-content-signature': signature,
        });
        expect(result.statusCode).toBe(200);
    });
});

describe('Неверные типы полей апдейта', () => {
    const expectNot5xx = async (
        bot: Bot,
        update: unknown,
        headers = {},
        expected = 200,
    ): Promise<void> => {
        const result = await bot.webhookEvent(JSON.stringify(update), headers);
        expect(result.statusCode).toBe(expected);
    };

    it('Telegram: text числом не роняет обработку', async () => {
        const bot = createBot();
        bot.use(new TelegramAdapter('tg-token'));
        await expectNot5xx(bot, {
            update_id: 1,
            message: {
                message_id: 1,
                date: 1,
                chat: { id: 42, type: 'private' },
                from: { id: 42 },
                text: 123,
            },
        });
    });

    it('VK: secret объектом при включённой проверке подписи → 401, обработка не запускается', async () => {
        const bot = createBot();
        bot.setAppConfig({ tokens: { vk: { secret_key: 'secret' } } });
        bot.use(new VkAdapter('vk-token'));
        const handler = jest.fn();
        bot.addCommand('привет', ['привет'], handler);
        const result = await bot.webhookEvent(
            JSON.stringify({
                type: 'message_new',
                group_id: 1,
                event_id: '1',
                secret: { toString: null },
                object: { message: { from_id: 42, text: 'привет' } },
            }),
            {},
        );
        expect(result.statusCode).toBe(401);
        expect(handler).not.toHaveBeenCalled();
    });

    it('Marusia: meta.client_id числом', async () => {
        const bot = createBot();
        bot.use(new MarusiaAdapter());
        await expectNot5xx(
            bot,
            {
                meta: { client_id: 123 },
                request: { command: 'привет', original_utterance: 'привет' },
                session: {
                    message_id: 1,
                    session_id: 's-1',
                    skill_id: 'SKILL',
                    application: { application_id: 'APP-ID' },
                },
                version: '1.0',
            },
            {},
            400,
        );
    });

    it('Alisa: meta.client_id числом', async () => {
        const bot = createBot();
        bot.use(new AlisaAdapter());
        await expectNot5xx(bot, {
            meta: { client_id: 123 },
            request: { command: 'привет', original_utterance: 'привет' },
            session: {
                message_id: 1,
                session_id: 's-1',
                skill_id: 'SKILL',
                application: { application_id: 'APP-ID' },
            },
            version: '1.0',
        });
    });

    it('Alisa: application_id числом', async () => {
        const bot = createBot();
        bot.use(new AlisaAdapter());
        await expectNot5xx(bot, {
            meta: {},
            request: { command: 'привет', original_utterance: 'привет' },
            session: {
                message_id: 1,
                session_id: 's-1',
                skill_id: 'SKILL',
                application: { application_id: 123 },
            },
            version: '1.0',
        });
    });

    it('Alisa: command числом', async () => {
        const bot = createBot();
        bot.use(new AlisaAdapter());
        await expectNot5xx(bot, {
            meta: { client_id: 'yandex.searchplugin' },
            request: { command: 123, original_utterance: 'привет' },
            session: {
                message_id: 1,
                session_id: 's-1',
                skill_id: 'SKILL',
                application: { application_id: 'APP-ID' },
            },
            version: '1.0',
        });
    });

    it('VK: text сообщения числом', async () => {
        const bot = createBot();
        bot.use(new VkAdapter('vk-token'));
        await expectNot5xx(bot, {
            type: 'message_new',
            group_id: 1,
            event_id: '1',
            object: { message: { from_id: 42, text: 123 } },
        });
    });

    it('VK: event_id объектом — ключа дедупликации нет, запрос подтверждается 200', async () => {
        const bot = createBot();
        const adapter = new VkAdapter('vk-token');
        bot.use(adapter);
        const update = {
            type: 'message_new',
            group_id: 1,
            event_id: { toString: null },
            object: { message: { from_id: 42, text: 'привет' } },
        };
        expect(adapter.getDeliveryId(update as never)).toBeNull();
        const result = await bot.webhookEvent(JSON.stringify(update), {});
        expect(result.statusCode).toBe(200);
    });

    it('VK: type объектом', async () => {
        const bot = createBot();
        bot.use(new VkAdapter('vk-token'));
        await expectNot5xx(bot, {
            type: { toString: null },
            group_id: 1,
            object: {},
        });
    });

    it('MAX: text сообщения числом', async () => {
        const bot = createBot();
        bot.use(new MaxAdapter('max-token'));
        await expectNot5xx(bot, {
            update_type: 'message_created',
            timestamp: 1,
            message: {
                sender: { user_id: 42 },
                recipient: { chat_id: 43 },
                body: { text: 123 },
            },
        });
    });

    it('MAX: message_created без message подтверждается 200 и пишет предупреждение', async () => {
        const warn = jest.fn();
        const bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn });
        bot.setAppConfig({ isLocalStorage: true });
        bot.initBotController(SilentController);
        bot.use(new MaxAdapter('max-token'));
        const handler = jest.fn();
        bot.addCommand('ping', ['ping'], handler);
        const result = await bot.webhookEvent(
            JSON.stringify({
                update_type: 'message_created',
                timestamp: 1,
                chat_id: 43,
                user: { user_id: 42 },
            }),
            {},
        );
        expect(result.statusCode).toBe(200);
        expect(handler).not.toHaveBeenCalled();
        expect(String(warn.mock.calls[0]?.[0])).toContain('message_created без message');
        await bot.close();
    });

    it('Viber: event объектом — ключа дедупликации нет, подписанный запрос подтверждается 200', async () => {
        const bot = createBot();
        const adapter = new ViberAdapter('viber-token');
        bot.use(adapter);
        const update = { event: { toString: null }, timestamp: 1, message_token: 5 };
        expect(adapter.getDeliveryId(update as never)).toBeNull();
        const body = JSON.stringify(update);
        const signature = createHmac('sha256', 'viber-token').update(body).digest('hex');
        const result = await bot.webhookEvent(body, {
            'x-viber-content-signature': signature,
        });
        expect(result.statusCode).toBe(200);
    });

    it('Telegram: update_id объектом с заголовком секрета', async () => {
        const bot = createBot();
        bot.use(new TelegramAdapter('tg-token'));
        await expectNot5xx(
            bot,
            { update_id: { toString: null } },
            { 'x-telegram-bot-api-secret-token': 'any' },
        );
    });

    it('SmartApp: payload без app_info', async () => {
        const bot = createBot();
        bot.use(new SmartAppAdapter());
        await expectNot5xx(
            bot,
            { uuid: { userId: 'u' }, payload: {}, messageName: 'x' },
            { 'x-sber-token': 'token' },
            400,
        );
    });
});

describe('Идентификаторы голосовых платформ до создания ключа сессии', () => {
    const alisa = (session: object): object => ({
        meta: { client_id: 'yandex.searchplugin' },
        request: { command: 'привет', original_utterance: 'привет', type: 'SimpleUtterance' },
        session: { message_id: 1, session_id: 's-1', skill_id: 'skill', ...session },
        version: '1.0',
    });
    const marusia = (id: unknown, ping = false): object => ({
        meta: { client_id: 'MailRu' },
        request: { command: ping ? '' : 'привет', original_utterance: ping ? 'ping' : 'привет' },
        session: { message_id: 1, session_id: 's-1', skill_id: 'skill', user_id: id },
        version: '1.1',
    });
    const smartApp = (id: unknown): object => ({
        messageName: 'MESSAGE_TO_SKILL',
        uuid: { userId: id },
        payload: {
            app_info: { applicationId: 'app' },
            character: { id: 'sber' },
            message: { normalized_text: 'привет' },
        },
    });

    const createVoiceBot = (): Bot => {
        const bot = createBot();
        bot.getAppContext().httpClient = async (): Promise<Response> => {
            throw new Error('В тесте запрещено обращение к реальному API.');
        };
        return bot;
    };

    it.each([
        {
            title: 'Alisa application_id',
            makeBot: (): Bot => createVoiceBot().use(new AlisaAdapter()),
            update: (id: unknown): object => alisa({ application: { application_id: id } }),
        },
        {
            title: 'Alisa session.user_id',
            makeBot: (): Bot => createVoiceBot().use(new AlisaAdapter()),
            update: (id: unknown): object => alisa({ user_id: id }),
        },
        {
            title: 'Alisa user.user_id',
            makeBot: (): Bot => {
                const bot = createVoiceBot().use(new AlisaAdapter());
                bot.setPlatformParams({ isAuthUser: true });
                return bot;
            },
            update: (id: unknown): object => alisa({ user: { user_id: id } }),
        },
        {
            title: 'Marusia',
            makeBot: (): Bot => createVoiceBot().use(new MarusiaAdapter()),
            update: (id: unknown): object => marusia(id),
        },
        {
            title: 'Marusia ping',
            makeBot: (): Bot => createVoiceBot().use(new MarusiaAdapter()),
            update: (id: unknown): object => marusia(id, true),
        },
        {
            title: 'SmartApp',
            makeBot: (): Bot => createVoiceBot().use(new SmartAppAdapter()),
            update: smartApp,
        },
    ])(
        '$title: отклоняет невалидный тип до turn, корректный запрос работает',
        async ({ makeBot, update }) => {
            const bot = makeBot();
            bot.setAppConfig({ isLocalStorage: false });
            const beforeTurn = jest.fn();
            bot.onTurn({ beforeTurn });
            try {
                for (const id of [{ toString: 1 }, ['a', { toString: 1 }], {}, true]) {
                    const result = await bot.webhookEvent(JSON.stringify(update(id)), {});
                    expect(result.statusCode).toBe(400);
                }
                // Валидный синтаксис JSON, но Number.isFinite должен отклонить результат переполнения.
                const marker = 'INFINITY_ID_FIXTURE';
                const oversized = JSON.stringify(update(marker)).replace(
                    JSON.stringify(marker),
                    '1e309',
                );
                expect((await bot.webhookEvent(oversized, {})).statusCode).toBe(400);
                expect(beforeTurn).not.toHaveBeenCalled();
                for (const id of ['user', 42, '', null, undefined]) {
                    const result = await bot.webhookEvent(JSON.stringify(update(id)), {});
                    expect(result.statusCode).toBe(200);
                }
            } finally {
                await bot.close();
            }
        },
    );
});

describe('Внешние значения в логах не подделывают строки', () => {
    it('Viber: перевод строки в имени события экранируется', async () => {
        const bot = createBot();
        const log = jest.fn();
        bot.setLogger({ log, error: () => {}, warn: () => {} });
        bot.use(new ViberAdapter(''));

        const result = await bot.webhookEvent(
            JSON.stringify({ event: 'x\n2026-01-01 FAKE [ERROR] injected', timestamp: 1 }),
            {},
        );

        expect(result.statusCode).toBeLessThan(500);
        const logged = log.mock.calls.flat().join(' ');
        expect(logged).not.toContain('\nFAKE');
        expect(logged).toContain('\\u000a');
    });

    it('Telegram: перевод строки в update_id экранируется', async () => {
        const bot = createBot();
        const log = jest.fn();
        bot.setLogger({ log, error: () => {}, warn: () => {} });
        bot.use(new TelegramAdapter('tg-token'));

        await bot.run(T_TELEGRAM, {
            update_id: '1\n2026-01-01 FAKE [ERROR] injected',
        });

        const logged = log.mock.calls.flat().join(' ');
        expect(logged).not.toContain('\nFAKE');
        expect(logged).toContain('\\u000a');
    });
});
