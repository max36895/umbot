/**
 * Регрессионные тесты финальных исправлений платформенных адаптеров:
 * state Алисы/Маруси, битые payload SmartApp/Viber/Telegram, лимит Telegram.
 */
import { AppContext, BaseBotController, Bot, BotController } from '../../src';
import {
    AlisaAdapter,
    MarusiaAdapter,
    SmartAppAdapter,
    T_TELEGRAM,
    TelegramAdapter,
    ViberAdapter,
    VkAdapter,
} from '../../src/plugins';
import { getTextButtonTitle } from '../../src/plugins/platforms/Telegram/Button';
import {
    getBaseDataSoundProcessing,
    looksLikeSoundFilePath,
} from '../../src/plugins/platforms/Base/utils';
import type { IAlisaWebhookRequest } from '../../src/plugins/platforms/Alisa/interfaces/IAlisaPlatform';
import type { IMarusiaWebhookRequest } from '../../src/plugins/platforms/Marusia/interfaces/IMarusiaPlatform';
import type { ISberSmartAppWebhookRequest } from '../../src/plugins/platforms/SmartApp/interfaces/ISmartAppPlatform';
import type { IViberContent } from '../../src/plugins/platforms/Viber/interfaces/IViberPlatform';

const logger = { log: (): void => {}, error: (): void => {}, warn: (): void => {} };

function makeContext(): AppContext {
    const context = new AppContext();
    context.setLogger(logger);
    return context;
}

function makeController(context: AppContext): BotController {
    return new BaseBotController(context);
}

function alisaQuery(state: unknown): IAlisaWebhookRequest {
    return {
        meta: {
            locale: 'ru-RU',
            timezone: 'Europe/Moscow',
            client_id: 'yandex.searchplugin/1.0',
            interfaces: {},
        },
        session: {
            new: false,
            message_id: 1,
            session_id: 'session',
            skill_id: 'skill',
            user_id: 'user',
        },
        request: {
            command: 'привет',
            original_utterance: 'привет',
            type: 'SimpleUtterance',
            nlu: { tokens: ['привет'], entities: [], intents: {} },
        },
        version: '1.0',
        state,
    } as unknown as IAlisaWebhookRequest;
}

function marusiaQuery(state: unknown): IMarusiaWebhookRequest {
    return {
        meta: {
            locale: 'ru-RU',
            timezone: 'Europe/Moscow',
            client_id: 'MailRu_local',
            interfaces: {},
        },
        session: {
            new: false,
            message_id: 1,
            session_id: 'session',
            skill_id: 'skill',
            user_id: 'user',
        },
        request: {
            command: 'привет',
            original_utterance: 'привет',
            type: 'SimpleUtterance',
            nlu: { tokens: ['привет'], entities: [], intents: {} },
        },
        version: '1.0',
        state,
    } as unknown as IMarusiaWebhookRequest;
}

describe('Алиса и Маруся: выбор state и битые значения', () => {
    it('Алиса выбирает непустое session_state при пустых user/application', () => {
        const context = makeContext();
        const adapter = new AlisaAdapter();
        adapter.init(context);
        const controller = makeController(context);

        expect(
            adapter.setQueryData(
                alisaQuery({
                    user: {},
                    application: {},
                    session: { step: 'ask' },
                }),
                controller,
            ),
        ).toBe(true);
        expect(controller.state).toEqual({ step: 'ask' });
        expect(controller.platformOptions.stateName).toBe('session_state');
    });

    it('Алиса переживает state: null/массив без исключения', () => {
        const context = makeContext();
        const adapter = new AlisaAdapter();
        adapter.init(context);
        for (const state of [null, [], 'bad']) {
            const controller = makeController(context);
            expect(() => adapter.setQueryData(alisaQuery(state), controller)).not.toThrow();
            expect(adapter.setQueryData(alisaQuery(state), controller)).toBe(true);
        }
    });

    it('Маруся выбирает непустое session при пустом user и игнорирует state: null', () => {
        const context = makeContext();
        const adapter = new MarusiaAdapter();
        adapter.init(context);
        const controller = makeController(context);
        expect(
            adapter.setQueryData(marusiaQuery({ user: {}, session: { step: 'ask' } }), controller),
        ).toBe(true);
        expect(controller.state).toEqual({ step: 'ask' });
        expect(controller.platformOptions.stateName).toBe('session_state');

        const empty = makeController(context);
        expect(adapter.setQueryData(marusiaQuery(null), empty)).toBe(true);
        expect(empty.state).toBeNull();
    });
});

describe('Битые payload вебхуков не роняют адаптеры', () => {
    it('SmartApp: non-string normalized_text и битый payload отклоняются без TypeError', () => {
        const context = makeContext();
        const adapter = new SmartAppAdapter();
        adapter.init(context);

        const controller = makeController(context);
        const query = {
            messageName: 'MESSAGE_TO_SKILL',
            sessionId: 's',
            messageId: 1,
            uuid: { userId: 'u' },
            payload: {
                app_info: { applicationId: 'app' },
                message: { normalized_text: { a: 1 }, original_text: null },
            },
        } as unknown as ISberSmartAppWebhookRequest;
        expect(() => adapter.setQueryData(query, controller)).not.toThrow();
        expect(adapter.setQueryData(query, controller)).toBe(true);
        expect(controller.userCommand).toBe('');

        const badController = makeController(context);
        const badQuery = {
            messageName: 'MESSAGE_TO_SKILL',
            payload: [],
            uuid: {},
        } as unknown as ISberSmartAppWebhookRequest;
        expect(adapter.setQueryData(badQuery, badController)).toBe(false);
        expect(badController.platformOptions.error).toContain('payload');
    });

    it('Viber: отсутствующий sender отсекается, sender.name-объект не падает', () => {
        const context = makeContext();
        const adapter = new ViberAdapter();
        adapter.init(context);

        const missing = makeController(context);
        expect(
            adapter.setQueryData(
                { event: 'message', message: { type: 'text', text: 'привет' } } as IViberContent,
                missing,
            ),
        ).toBe(false);

        const weird = makeController(context);
        const query = {
            event: 'message',
            message_token: 'm1',
            sender: { id: 'u1', name: { broken: true }, api_version: {} },
            message: { type: 'text', text: { broken: true } },
        } as unknown as IViberContent;
        expect(() => adapter.setQueryData(query, weird)).not.toThrow();
        expect(adapter.setQueryData(query, weird)).toBe(true);
        expect(weird.userCommand).toBe('');
    });

    it('Telegram: getTextButtonTitle переживает битые клавиатуры и строку "null"', () => {
        expect(getTextButtonTitle('#t0', 'null')).toBeNull();
        expect(getTextButtonTitle('#t0', { inline_keyboard: {} })).toBeNull();
        const text = 'Длинная подпись кнопки '.repeat(5);
        expect(
            getTextButtonTitle('#t0', {
                inline_keyboard: [[null, { callback_data: '#t0', text }]],
            }),
        ).toBe(text);
        // Короткая обычная подпись не требует служебного токена: #t0 — payload.
        expect(
            getTextButtonTitle('#t0', {
                inline_keyboard: [[null, { callback_data: '#t0', text: 'Кнопка' }]],
            }),
        ).toBeNull();
        expect(getTextButtonTitle({ x: 1 }, null)).toBeNull();
    });

    it('Telegram: callback с битым reply_markup и inline_query.query-числом не падает', () => {
        const context = makeContext();
        const adapter = new TelegramAdapter('1:test');
        adapter.init(context);

        const callback = makeController(context);
        const callbackQuery = {
            update_id: 1,
            callback_query: {
                id: 'cb',
                from: { id: 42 },
                message: {
                    message_id: 10,
                    chat: { id: 42, type: 'private' },
                    reply_markup: 'null',
                },
                data: 'buy',
            },
        };
        expect(adapter.setQueryData(callbackQuery as never, callback)).toBe(true);
        expect(callback.userCommand).toBe('buy');

        const inline = makeController(context);
        const inlineQuery = {
            update_id: 2,
            inline_query: { id: 'in', from: { id: 42 }, query: 123 },
        };
        expect(adapter.setQueryData(inlineQuery as never, inline)).toBe(true);
        expect(inline.userCommand).toBe('');
    });
});

describe('Telegram: проактивная отправка резервирует слоты на все вызовы API', () => {
    it('текст и карточка занимают два слота sendLimit', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        const bot = new Bot();
        bot.setLogger(logger);
        const times: number[] = [];
        bot.getAppContext().httpClient = async (input): Promise<Response> => {
            const url = String(input);
            if (url.includes('/sendMessage') || url.includes('/sendPhoto')) {
                times.push(Date.now());
            }
            return Response.json({ ok: true, result: { message_id: 1 } });
        };
        bot.use(new TelegramAdapter('1:test', { send_rate_limit: 10 }));
        try {
            const first = new BaseBotController(bot.getAppContext());
            first.text = 'Текст';
            // Карточка без изображения отправляется отдельным текстовым сообщением.
            first.card.addImage('', 'Заголовок', 'Описание');
            await bot.send(1, first, T_TELEGRAM);
            expect(times).toHaveLength(2);

            const second = new BaseBotController(bot.getAppContext());
            second.text = 'Второе';
            const pending = bot.send(2, second, T_TELEGRAM);
            // 1 слот базовой отправки + 1 слот дополнительного вызова карточки
            // при лимите 10/с = 200 мс до следующего send().
            await jest.advanceTimersByTimeAsync(199);
            expect(times).toHaveLength(2);
            await jest.advanceTimersByTimeAsync(1);
            await expect(pending).resolves.toBe('ok');
            expect(times).toHaveLength(3);
            expect(times[times.length - 1]! - times[0]!).toBeGreaterThanOrEqual(200);
        } finally {
            jest.useRealTimers();
            await bot.close();
        }
    });
});

describe('VK: строковый payload кнопки нормализуется в действие', () => {
    it('payload-строка становится userCommand', () => {
        const context = makeContext();
        const adapter = new VkAdapter('t', { vk_load_user_info: false });
        adapter.init(context);
        const controller = makeController(context);
        const query = {
            type: 'message_new',
            group_id: 1,
            secret: 'x',
            object: {
                message: {
                    id: 1,
                    from_id: 7,
                    peer_id: 7,
                    text: 'click',
                    payload: 'buy',
                },
            },
        };
        expect(adapter.setQueryData(query as never, controller)).toBe(true);
        expect(controller.userCommand).toBe('buy');
    });
});

describe('Звуки: несуществующий локальный путь не уходит токеном', () => {
    it('пропускает отсутствующий файл и сохраняет готовый токен', async () => {
        const context = makeContext();
        const warn = jest.fn();
        context.setLogger({ ...logger, warn });
        const controller = makeController(context);
        const getSoundInDB = jest.fn(async () => 'tok');
        const data = await getBaseDataSoundProcessing(
            {
                text: '',
                sounds: [
                    { key: '#a#', sounds: ['./no-such-sound.mp3'] },
                    { key: '#b#', sounds: ['ready_token'] },
                ],
            } as never,
            controller,
            getSoundInDB,
        );
        expect(data).toEqual(['ready_token']);
        expect(getSoundInDB).not.toHaveBeenCalled();
        expect(warn.mock.calls.some((args) => String(args[0]).includes('не найден'))).toBe(true);
        expect(looksLikeSoundFilePath('./x.ogg')).toBe(true);
        expect(looksLikeSoundFilePath('doc123_456')).toBe(false);
    });
});
