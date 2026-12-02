import { AppContext, BotController } from '../../src';
import {
    AlisaAdapter,
    MaxAdapter,
    MaxButton,
    MaxRequest,
    MarusiaAdapter,
    SmartAppAdapter,
    TelegramAdapter,
    TelegramButton,
    TelegramRequest,
    T_ALISA,
    T_MAX_APP,
    T_MARUSIA,
    T_TELEGRAM,
    T_VIBER,
    T_VK,
    ViberAdapter,
    ViberButton,
    ViberRequest,
    VkAdapter,
    VkButton,
    VkRequest,
} from '../../src/plugins';

class TestController extends BotController {
    action(): void {
        return;
    }
}

function createContext(): AppContext {
    const context = new AppContext();
    context.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
    return context;
}

describe('Контракты платформ', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('ограничивает state Алисы одним килобайтом', async () => {
        const context = createContext();
        context.appConfig.tokens[T_ALISA] = {};
        const adapter = new AlisaAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        controller.text = 'Ответ';
        controller.platformOptions.stateName = 'session_state';

        const content = await adapter.getContent(controller, { value: 'x'.repeat(1_100) });

        expect(content).not.toHaveProperty('session_state');
    });

    it('не падает и не очищает state Алисы при циклических данных', async () => {
        const context = createContext();
        context.appConfig.tokens[T_ALISA] = {};
        const adapter = new AlisaAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        controller.text = 'Ответ';
        controller.platformOptions.stateName = 'session_state';
        const state: Record<string, unknown> = {};
        state.self = state;

        const content = await adapter.getContent(controller, state);

        expect(content).not.toHaveProperty('session_state');
    });

    it('сохраняет намеренно пустой ответ Алисы без подстановки и исключения', async () => {
        const context = createContext();
        context.appConfig.tokens[T_ALISA] = {};
        const adapter = new AlisaAdapter();
        adapter.init(context);
        const logWarn = jest.spyOn(context, 'logWarn').mockImplementation(() => {});

        await expect(adapter.getContent(new TestController(context))).resolves.toEqual(
            expect.objectContaining({
                response: expect.objectContaining({ text: '', tts: '' }),
            }),
        );
        expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('text и tts'));
    });

    it('разрешает пустой text Алисы, когда разработчик явно задал tts', async () => {
        const context = createContext();
        context.appConfig.tokens[T_ALISA] = {};
        const adapter = new AlisaAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        controller.tts = 'Явный голосовой ответ';

        const content = await adapter.getContent(controller);

        expect(content.response).toEqual(
            expect.objectContaining({ text: '', tts: 'Явный голосовой ответ' }),
        );
    });

    it('сохраняет пустой ответ Маруси без подстановки и исключения', async () => {
        const context = createContext();
        context.appConfig.tokens[T_MARUSIA] = {};
        const adapter = new MarusiaAdapter();
        adapter.init(context);
        const logWarn = jest.spyOn(context, 'logWarn').mockImplementation(() => {});

        await expect(adapter.getContent(new TestController(context))).resolves.toEqual(
            expect.objectContaining({
                response: expect.objectContaining({ text: '', tts: '' }),
            }),
        );
        expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('text и tts пусты'));
    });

    it('не путает явный client_id Маруси с Алисой', () => {
        const context = createContext();
        const adapter = new AlisaAdapter();
        adapter.init(context);

        expect(
            adapter.isPlatformOnQuery({
                version: '1.0',
                meta: { client_id: 'MailRu-VoiceAssistant' },
                session: { application: { application_id: 'MixedCaseId' } },
                request: {},
            } as never),
        ).toBe(false);
    });

    it('отклоняет повреждённые запросы Алисы и Маруси без исключения', async () => {
        const context = createContext();
        const alisa = new AlisaAdapter();
        const marusia = new MarusiaAdapter();
        alisa.init(context);
        marusia.init(context);

        expect(
            alisa.setQueryData(
                { version: '1.0', request: {} } as never,
                new TestController(context),
            ),
        ).toBe(false);
        expect(
            marusia.setQueryData(
                { version: '1.0', session: {} } as never,
                new TestController(context),
            ),
        ).toBe(false);
    });

    it('сравнивает webhook-secret MAX как значение заголовка, а не HMAC', () => {
        const context = createContext();
        const adapter = new MaxAdapter('bot-token', { secret: 'webhook-secret' });
        adapter.init(context);

        expect(
            adapter.isCorrectQuery(
                { update_type: 'message_created', message: { body: {}, sender: {} } } as never,
                { 'x-max-bot-api-secret': 'webhook-secret' },
            ),
        ).toBe(true);
        expect(
            adapter.isCorrectQuery(
                { update_type: 'message_created', message: { body: {}, sender: {} } } as never,
                { 'x-max-bot-api-secret': 'other-secret' },
            ),
        ).toBe(false);
    });

    it('проверяет MAX webhook-secret, заданный в конфигурации приложения', () => {
        const context = createContext();
        context.appConfig.tokens[T_MAX_APP] = { webhookSecret: 'configured-secret' };
        const adapter = new MaxAdapter('bot-token');
        adapter.init(context);

        expect(
            adapter.isCorrectQuery(
                { update_type: 'message_created', message: { body: {}, sender: {} } } as never,
                { 'x-max-bot-api-secret': 'configured-secret' },
            ),
        ).toBe(true);
    });

    it('не определяет произвольный запрос как MAX только по постороннему заголовку', () => {
        const context = createContext();
        const adapter = new MaxAdapter('bot-token');
        adapter.init(context);

        expect(
            adapter.isPlatformOnQuery({ update_type: 'unknown' } as never, {
                'x-max-signature': 'untrusted',
            }),
        ).toBe(false);
    });

    it('формирует MAX-клавиатуру как массив строк', () => {
        expect(
            MaxButton.buttonProcessing([
                { title: 'Первая', type: null, payload: null, hide: false, options: {} },
                { title: 'Вторая', type: null, payload: null, hide: false, options: {} },
            ]),
        ).toEqual({
            buttons: [[{ type: 'message', text: 'Первая' }], [{ type: 'message', text: 'Вторая' }]],
        });
    });

    it('маппит MAX request_contact без недопустимых полей Telegram', () => {
        expect(
            MaxButton.buttonProcessing([
                {
                    title: 'Поделиться контактом',
                    type: null,
                    payload: 'contact',
                    hide: false,
                    options: { request_contact: true, color: 'primary' },
                },
            ]),
        ).toEqual({
            buttons: [[{ type: 'request_contact', text: 'Поделиться контактом' }]],
        });
    });

    it('отправляет MAX-сообщение с user_id в query-параметре', async () => {
        const context = createContext();
        context.appConfig.tokens[T_MAX_APP] = { token: 'max-token' };
        const request = new MaxRequest(context);
        const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
        context.httpClient = fetchMock;

        await request.messagesSend(42, 'Привет');

        expect(fetchMock).toHaveBeenCalledWith(
            'https://platform-api2.max.ru/messages?user_id=42',
            expect.objectContaining({
                body: JSON.stringify({ text: 'Привет' }),
                headers: { Authorization: 'max-token', 'Content-Type': 'application/json' },
            }),
        );
    });

    it('не пытается отправить Viber-сообщение для delivered event', async () => {
        const context = createContext();
        context.appConfig.tokens[T_VIBER] = { token: 'viber-token', sender: 'Bot' };
        const adapter = new ViberAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        const sendMessage = jest
            .spyOn(ViberRequest.prototype, 'sendMessage')
            .mockResolvedValue(null);

        await adapter.setQueryData({ event: 'delivered', timestamp: Date.now() }, controller);
        await adapter.getContent(controller);

        expect(sendMessage).not.toHaveBeenCalled();
    });

    it('не отправляет пустое текстовое сообщение Viber перед Rich Media карточкой', async () => {
        const context = createContext();
        context.appConfig.tokens[T_VIBER] = { token: 'viber-token', sender: 'Bot' };
        const adapter = new ViberAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        controller.userId = 'user-1';
        controller.card.addImage('https://example.com/card.jpg', 'Карточка');
        const sendMessage = jest
            .spyOn(ViberRequest.prototype, 'sendMessage')
            .mockResolvedValue(null);
        const richMedia = jest.spyOn(ViberRequest.prototype, 'richMedia').mockResolvedValue(null);

        await adapter.getContent(controller);

        expect(sendMessage).not.toHaveBeenCalled();
        expect(richMedia).toHaveBeenCalled();
    });

    it('не включает Telegram HTML parse_mode без явной настройки', async () => {
        const context = createContext();
        context.appConfig.tokens[T_TELEGRAM] = { token: 'telegram-token' };
        const adapter = new TelegramAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        controller.userId = 42;
        controller.text = 'Цена < 100';
        const sendMessage = jest.spyOn(TelegramRequest.prototype, 'sendMessage').mockResolvedValue({
            ok: true,
            result: null,
        });

        await adapter.getContent(controller);

        expect(sendMessage).toHaveBeenCalledWith(
            42,
            'Цена < 100',
            expect.not.objectContaining({ parse_mode: 'HTML' }),
        );
    });

    it('отвечает на Telegram inline-запрос методом answerInlineQuery', async () => {
        const context = createContext();
        context.appConfig.tokens[T_TELEGRAM] = { token: 'telegram-token' };
        const adapter = new TelegramAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        controller.text = 'Результат поиска';
        const answerInlineQuery = jest
            .spyOn(TelegramRequest.prototype, 'answerInlineQuery')
            .mockResolvedValue({ ok: true, result: null });

        await adapter.setQueryData(
            {
                update_id: 1,
                inline_query: { id: 'inline-query-id', from: { id: 42 }, query: 'поиск' },
            } as never,
            controller,
        );
        await adapter.getContent(controller);

        expect(answerInlineQuery).toHaveBeenCalledWith(
            'inline-query-id',
            expect.arrayContaining([
                expect.objectContaining({
                    type: 'article',
                    input_message_content: { message_text: 'Результат поиска' },
                }),
            ]),
        );
    });

    describe('callback-кнопка MAX', () => {
        const callbackQuery = {
            update_type: 'message_callback',
            callback: { callback_id: 'callback-id', payload: 'confirm', user: { user_id: 42 } },
        } as never;

        function setup(options?: Record<string, unknown>): {
            adapter: MaxAdapter;
            controller: TestController;
            answerCallback: jest.SpyInstance;
            messagesSend: jest.SpyInstance;
        } {
            const context = createContext();
            context.appConfig.tokens[T_MAX_APP] = { token: 'max-token' };
            const adapter = new MaxAdapter(undefined, options);
            adapter.init(context);
            const controller = new TestController(context);
            controller.text = 'Подтверждено';
            const answerCallback = jest
                .spyOn(MaxRequest.prototype, 'answerCallback')
                .mockResolvedValue({});
            const messagesSend = jest
                .spyOn(MaxRequest.prototype, 'messagesSend')
                .mockResolvedValue({} as never);
            return { adapter, controller, answerCallback, messagesSend };
        }

        it('отправляет ответ новым сообщением без вызова /answers', async () => {
            const { adapter, controller, answerCallback, messagesSend } = setup();
            await adapter.setQueryData(callbackQuery, controller);
            await adapter.getContent(controller);

            expect(answerCallback).not.toHaveBeenCalled();
            expect(messagesSend).toHaveBeenCalledWith(42, 'Подтверждено', {}, 'user');
        });

        it('не получает proto.payload при ответе на callback с заполненным текстом', async () => {
            const context = createContext();
            context.appConfig.tokens[T_MAX_APP] = { token: 'max-token' };
            const errorLog = jest.spyOn(context, 'logError');
            const fetch = jest.fn(async (input: string) => {
                const isAnswer = String(input).includes('/answers');
                return new Response(
                    JSON.stringify(
                        isAnswer
                            ? {
                                  code: 'proto.payload',
                                  message: 'Invalid request. `message` or `notification` required',
                              }
                            : { message: { body: { mid: 'reply-id' } } },
                    ),
                    { status: isAnswer ? 400 : 200 },
                );
            });
            context.httpClient = fetch;
            const adapter = new MaxAdapter();
            adapter.init(context);
            const controller = new TestController(context);
            controller.text = 'Подтверждено';
            await adapter.setQueryData(callbackQuery, controller);

            expect(await adapter.getContent(controller)).toBe('ok');

            expect(errorLog).not.toHaveBeenCalled();
            expect(fetch).toHaveBeenCalledTimes(1);
            expect(fetch).toHaveBeenCalledWith(
                'https://platform-api2.max.ru/messages?user_id=42',
                expect.objectContaining({ body: JSON.stringify({ text: 'Подтверждено' }) }),
            );
        });

        it('max_callback_edit_message: ответ заменяет сообщение с кнопкой', async () => {
            const { adapter, controller, answerCallback, messagesSend } = setup({
                max_callback_edit_message: true,
            });
            await adapter.setQueryData(callbackQuery, controller);
            await adapter.getContent(controller);

            expect(answerCallback).toHaveBeenCalledWith('callback-id', 'Подтверждено', {}, 42);
            expect(messagesSend).not.toHaveBeenCalled();
        });

        it('протактивная отправка переиспользуемым контроллером идёт через messagesSend, а не /answers', async () => {
            // Регресс: bot.send(target, callbackController) с включённым edit-режимом
            // отвечал на callbackId исходного нажатия, а POST /answers редактирует
            // сообщение в чате нажатия — адресат send() не получал ничего,
            // хотя send() отчитывался успехом.
            const { adapter, controller, answerCallback, messagesSend } = setup({
                max_callback_edit_message: true,
            });
            await adapter.setQueryData(callbackQuery, controller);

            const result = await adapter.send('other-user', controller);

            expect(answerCallback).not.toHaveBeenCalled();
            expect(messagesSend).toHaveBeenCalledWith('other-user', 'Подтверждено', {}, 'user');
            expect(result).not.toBe(false);
        });

        it('не подтверждает повторно, если обработчик уже вызвал api.answerCallback()', async () => {
            const { adapter, controller, answerCallback, messagesSend } = setup();
            await adapter.setQueryData(callbackQuery, controller);
            controller.setApiFactory((ctrl) => adapter.createApi(ctrl));
            await controller.api?.answerCallback?.('Принято');
            await adapter.getContent(controller);

            expect(answerCallback).toHaveBeenCalledTimes(1);
            expect(answerCallback).toHaveBeenCalledWith('callback-id', 'Принято', null, 42);
            expect(messagesSend).toHaveBeenCalledTimes(1);
        });
    });

    // С 10.12.2026 MAX не передаёт user в bot_added/bot_removed: обработка обязана обходиться без него.
    it.each(['bot_added', 'bot_removed'] as const)(
        'безопасно подтверждает служебное MAX-событие %s без объекта user',
        async (updateType) => {
            const context = createContext();
            context.appConfig.tokens[T_MAX_APP] = { token: 'max-token' };
            const adapter = new MaxAdapter();
            adapter.init(context);
            const controller = new TestController(context);
            const timestamp = Date.now();
            const event = { update_type: updateType, timestamp, chat_id: 42 };
            const sendMessage = jest.spyOn(MaxRequest.prototype, 'messagesSend');

            expect(adapter.isPlatformOnQuery(event)).toBe(true);
            expect(adapter.getDeliveryId(event)).toBe(`${updateType}:${timestamp}:42`);
            expect(await adapter.setQueryData(event, controller)).toBe(true);
            await adapter.getContent(controller);

            expect(controller.skipAutoReply).toBe(true);
            expect(controller.userId).toBeNull();
            expect(sendMessage).not.toHaveBeenCalled();
        },
    );

    it('не падает на MAX-сообщении без body и sender', async () => {
        const context = createContext();
        context.appConfig.tokens[T_MAX_APP] = { token: 'max-token' };
        const adapter = new MaxAdapter();
        adapter.init(context);
        const controller = new TestController(context);

        expect(
            await adapter.setQueryData(
                {
                    update_type: 'message_created',
                    message: { body: null, recipient: { chat_id: 42, chat_type: 'chat' } },
                } as never,
                controller,
            ),
        ).toBe(true);
        expect(controller.userCommand).toBe('');
        expect(controller.messageId).toBeNull();
        expect(controller.userId).toBe(0);
    });

    it('отвечает в VK-беседу по peer_id, а не в личные сообщения автора', async () => {
        const context = createContext();
        context.appConfig.tokens[T_VK] = { token: 'vk-token' };
        const adapter = new VkAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        const sendMessage = jest.spyOn(VkRequest.prototype, 'messagesSend').mockResolvedValue({});

        await adapter.setQueryData(
            {
                type: 'message_new',
                group_id: '1',
                object: {
                    message: { from_id: 42, peer_id: 2_000_000_001, id: 10, text: 'привет' },
                    payload: {},
                    peer_id: 2_000_000_001,
                },
            },
            controller,
        );
        await adapter.getContent(controller);

        expect(sendMessage).toHaveBeenCalledWith(
            2_000_000_001,
            expect.any(String),
            expect.any(Object),
        );
    });

    it('не отправляет в MAX пустую inline-клавиатуру', async () => {
        const context = createContext();
        context.appConfig.tokens[T_MAX_APP] = { token: 'max-token' };
        const adapter = new MaxAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        controller.userId = 42;
        controller.text = 'Привет';
        // Достаточно обратиться к геттеру, чтобы isButtonsInit() стал true.
        controller.buttons.clear();
        const sendMessage = jest.spyOn(MaxRequest.prototype, 'messagesSend').mockResolvedValue({});

        await adapter.getContent(controller);

        // MAX отклоняет вложение inline_keyboard с пустым списком кнопок.
        expect(sendMessage).toHaveBeenCalledWith(42, 'Привет', {}, 'user');
    });

    it('помечает ответ SmartApp как SSML только при наличии разметки', () => {
        const context = createContext();
        const adapter = new SmartAppAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        controller.platformOptions.session = {
            device: {},
            projectName: 'p',
            sessionId: 's',
            messageId: 1,
            uuid: {},
        };

        controller.text = 'Привет & пока';
        controller.tts = 'Привет & пока';
        expect(adapter.getContent(controller).payload?.pronounceTextType).toBe('application/text');

        controller.tts = 'Привет <speaker audio="sound.opus">';
        expect(adapter.getContent(controller).payload?.pronounceTextType).toBe('application/ssml');
    });

    it('не отправляет в SmartApp intent: null', () => {
        const context = createContext();
        const adapter = new SmartAppAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        controller.platformOptions.session = {
            device: {},
            projectName: 'p',
            sessionId: 's',
            messageId: 1,
            uuid: {},
        };
        controller.text = 'Привет';

        expect(adapter.getContent(controller).payload?.intent).toBe('');
    });

    it('оставляет элементы карточки Алисы без image_id', async () => {
        const context = createContext();
        context.appConfig.tokens[T_ALISA] = {};
        const adapter = new AlisaAdapter();
        adapter.init(context);
        const controller = new TestController(context);
        controller.isScreen = true;
        controller.text = 'Список';
        // Карточка с одним текстом — рабочий сценарий: документация Алисы
        // не помечает image_id обязательным полем элемента.
        controller.card.addImage(null, 'Только текст', 'Описание');

        const content = await adapter.getContent(controller);
        const card = content.response?.card as { type: string; items: { title: string }[] };

        expect(card.type).toBe('ItemsList');
        expect(card.items).toEqual([{ title: 'Только текст', description: 'Описание' }]);
    });

    it('снимает клавиатуру Telegram и VK только по явному buttons.remove()', async () => {
        const context = createContext();
        context.appConfig.tokens[T_TELEGRAM] = { token: 'tg-token' };
        context.appConfig.tokens[T_VK] = { token: 'vk-token' };
        const telegram = new TelegramAdapter();
        const vk = new VkAdapter();
        telegram.init(context);
        vk.init(context);
        const sendMessage = jest
            .spyOn(TelegramRequest.prototype, 'sendMessage')
            .mockResolvedValue({ ok: true, result: null });
        const vkSend = jest.spyOn(VkRequest.prototype, 'messagesSend').mockResolvedValue({});

        // Пустой список кнопок клавиатуру не трогает — иначе любое обращение
        // к ctx.buttons снимало бы уже показанную пользователю клавиатуру.
        const untouched = new TestController(context);
        untouched.userId = 1;
        untouched.text = 'Привет';
        untouched.buttons.clear();
        await telegram.getContent(untouched);
        expect(sendMessage.mock.calls[0][2]).not.toHaveProperty('reply_markup');

        // Явный remove() снимает клавиатуру
        const removed = new TestController(context);
        removed.userId = 1;
        removed.text = 'Готово';
        removed.buttons.remove();
        await telegram.getContent(removed);
        expect(sendMessage.mock.calls[1][2]?.reply_markup).toBe('{"remove_keyboard":true}');

        await vk.getContent(removed);
        expect(vkSend.mock.calls[0][2]?.keyboard).toBe('{"one_time":false,"buttons":[]}');
    });

    it('отправляет tts как текст, если text пуст, на чат-платформах', async () => {
        const context = createContext();
        context.appConfig.tokens[T_TELEGRAM] = { token: 'tg-token' };
        const adapter = new TelegramAdapter();
        adapter.init(context);
        const sendMessage = jest
            .spyOn(TelegramRequest.prototype, 'sendMessage')
            .mockResolvedValue({ ok: true, result: null });
        const controller = new TestController(context);
        controller.userId = 1;
        controller.text = '';
        controller.tts = 'Привет <speaker audio="a.opus"> мир';

        await adapter.getContent(controller);

        // Раньше в этом сценарии не отправлялось вообще ничего: общая с голосовой
        // платформой логика оставляла чат-платформы без ответа.
        expect(sendMessage).toHaveBeenCalledWith(1, 'Привет  мир', expect.any(Object));
    });

    it('не отправляет кнопки без подписи в VK и Viber', () => {
        const context = createContext();
        const empty = [{ title: '  ', type: null, payload: null, hide: false, options: {} }];

        expect(VkButton.buttonProcessing(empty, context)).toBeNull();
        expect(ViberButton.buttonProcessing(empty, context)).toBeNull();
    });

    it('Telegram показывает обычные кнопки inline рядом с inline, а не отбрасывает их', () => {
        const context = createContext();
        const logWarn = jest.spyOn(context, 'logWarn').mockImplementation(() => {});

        const keyboard = TelegramButton.buttonProcessing(
            [
                { title: 'Обычная', type: null, payload: null, hide: false, options: {} },
                { title: 'Инлайн', type: null, payload: { a: 1 }, hide: false, options: {} },
            ],
            context,
        );

        expect(keyboard).toEqual({
            inline_keyboard: [
                [{ text: 'Обычная', callback_data: 'Обычная' }],
                [{ text: 'Инлайн', callback_data: '{"a":1}' }],
            ],
        });
        expect(logWarn).not.toHaveBeenCalled();
    });

    it('предупреждает, что Telegram отбросит кнопку запроса контакта рядом с inline', () => {
        const context = createContext();
        const logWarn = jest.spyOn(context, 'logWarn').mockImplementation(() => {});

        const keyboard = TelegramButton.buttonProcessing(
            [
                {
                    title: 'Номер',
                    type: null,
                    payload: null,
                    hide: false,
                    options: { request_contact: true },
                },
                { title: 'Инлайн', type: null, payload: { a: 1 }, hide: false, options: {} },
            ],
            context,
        );

        expect(keyboard).toEqual({
            inline_keyboard: [[{ text: 'Инлайн', callback_data: '{"a":1}' }]],
        });
        expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('только один тип клавиатуры'));
    });

    it('использует токен, заданный через TelegramRequest.initToken', async () => {
        const context = createContext();
        context.appConfig.tokens[T_TELEGRAM] = { token: 'config-token' };
        const fetchMock = jest
            .fn()
            .mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
        context.httpClient = fetchMock as never;

        const request = new TelegramRequest(context);
        request.initToken('explicit-token');
        await request.sendMessage(1, 'привет');

        expect(fetchMock).toHaveBeenCalledWith(
            'https://api.telegram.org/botexplicit-token/sendMessage',
            expect.any(Object),
        );
    });

    it('удаляет template из тела запроса VK, а не подставляет строку undefined', async () => {
        const context = createContext();
        context.appConfig.tokens[T_VK] = { token: 'vk-token' };
        const fetchMock = jest
            .fn()
            .mockResolvedValue({ ok: true, status: 200, json: async () => ({ response: 1 }) });
        context.httpClient = fetchMock as never;

        await new VkRequest(context).messagesSend(1, 'привет', {
            template: { type: 'carousel', elements: [] },
            keyboard: { buttons: [] },
        } as never);

        const body = fetchMock.mock.calls[0][1].body as string;
        expect(body).not.toContain('template=undefined');
        expect(body).not.toContain('template=');
    });
});
