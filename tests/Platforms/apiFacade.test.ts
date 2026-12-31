/**
 * Тесты API-фасада controller.api и webhook-reply Telegram.
 */
global.fetch = jest.fn();

// Файловая система замокана: upload-операции MAX/VK читают attach-файл с диска.
jest.mock('../../src/utils/standard/util', () => ({
    ...jest.requireActual('../../src/utils/standard/util'),
    isFile: jest.fn().mockResolvedValue(true),
    // fread возвращает конверт {success, data}: мок имитирует успешное чтение.
    fread: jest.fn().mockResolvedValue({
        success: true,
        data: new Uint8Array([1, 2, 3]),
    }),
}));
jest.mock('fs', () => ({
    ...jest.requireActual('fs'),
    readFileSync: jest.fn().mockReturnValue({ data: new Uint8Array([1, 2, 3]) }),
}));
jest.mock('fs/promises', () => ({
    ...jest.requireActual('fs/promises'),
    readFile: jest.fn().mockResolvedValue({ data: new Uint8Array([1, 2, 3]) }),
    stat: jest.fn().mockResolvedValue({ isFile: () => true, isDirectory: () => false }),
}));

import { AppContext, BotController, type IControllerApi } from '../../src';
import { BotTest } from '../../src/test';
import {
    T_TELEGRAM,
    T_MAX_APP,
    T_VK,
    AlisaAdapter,
    TelegramAdapter,
    MaxAdapter,
    VkAdapter,
    ViberAdapter,
    BasePlatformAdapter,
    MaxRequest,
} from '../../src/plugins';
import { makePlatformApi } from '../../src/plugins/platforms/Base/apiFacade';
import { makeViberApi } from '../../src/plugins/platforms/Viber/apiFacade';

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

describe('makePlatformApi: выбор фасада по платформе', () => {
    beforeEach(() => {
        (global.fetch as jest.Mock).mockClear();
    });

    it('возвращает фасад для чат-платформ и null для голосовых', () => {
        const context = createContext();

        const tg = new TestController(context);
        tg.appType = 'telegram';
        expect(makePlatformApi(tg)).not.toBeNull();

        const vk = new TestController(context);
        vk.appType = 'vk';
        expect(makePlatformApi(vk)).not.toBeNull();

        const max = new TestController(context);
        max.appType = 'max_app';
        expect(makePlatformApi(max)).not.toBeNull();

        const alisa = new TestController(context);
        alisa.appType = 'alisa';
        expect(makePlatformApi(alisa)).toBeNull();

        const unknown = new TestController(context);
        unknown.appType = null;
        expect(makePlatformApi(unknown)).toBeNull();
    });

    it('фасад Telegram отправляет фото через sendPhoto (chat_id из запроса)', async () => {
        const context = createContext();
        context.appConfig.tokens[T_TELEGRAM] = { token: 'tg-token' };
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: { message_id: 1 } }),
        });
        const controller = new TestController(context);
        controller.appType = 'telegram';
        controller.userId = 42;
        const api = makePlatformApi(controller) as IControllerApi;
        const result = await api.sendPhoto('photo.jpg', { caption: 'подпись' });
        expect(global.fetch).toHaveBeenCalledWith(
            expect.stringContaining('sendPhoto'),
            expect.objectContaining({ method: 'POST' }),
        );
        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as FormData;
        expect(body).toBeInstanceOf(FormData);
        expect(body.get('chat_id')).toBe('42');
        expect(body.get('photo')).toBeTruthy();
        expect(body.get('caption')).toBe('подпись');
        // TelegramRequest.call() возвращает конверт {ok, result} целиком.
        expect(result).toEqual({ ok: true, result: { message_id: 1 } });
    });

    it('фасад Telegram: answerCallback без нажатой кнопки возвращает null', async () => {
        const context = createContext();
        context.appConfig.tokens[T_TELEGRAM] = { token: 'tg-token' };
        const controller = new TestController(context);
        controller.appType = 'telegram';
        const api = makePlatformApi(controller) as IControllerApi;
        const result = await api.answerCallback('готово');
        expect(result).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('can() честно отражает поддержку платформы', () => {
        const context = createContext();
        const tg = new TestController(context);
        tg.appType = 'telegram';
        const tgApi = makePlatformApi(tg) as IControllerApi;
        expect(tgApi.can('sendPhoto')).toBe(true);
        expect(tgApi.can('answerCallback')).toBe(true);

        const viber = new TestController(context);
        viber.appType = 'viber';
        const viberApi = makeViberApi(viber);
        expect(viberApi.can('sendPhoto')).toBe(false);
    });
});

describe('BotController.api: ленивый геттер', () => {
    it('api создаётся фабрикой при первом обращении и кэшируется', () => {
        const context = createContext();
        const controller = new TestController(context);
        let calls = 0;
        controller.setApiFactory(() => {
            calls++;
            return null;
        });
        expect(controller.api).toBeNull();
        expect(controller.api).toBeNull();
        expect(calls).toBe(1);
    });

    it('без фабрики api === null (голосовые платформы)', () => {
        const controller = new TestController(createContext());
        expect(controller.api).toBeNull();
    });

    it('clearStoreData сбрасывает фасад — фабрика создаст новый', () => {
        const context = createContext();
        const controller = new TestController(context);
        let calls = 0;
        controller.setApiFactory(() => {
            calls++;
            return null;
        });
        controller.api;
        controller.clearStoreData();
        controller.api;
        expect(calls).toBe(2);
    });
});

describe('Telegram webhook-reply (opt-in)', () => {
    beforeEach(() => {
        (global.fetch as jest.Mock).mockReset();
    });

    function setup(options?: Record<string, unknown>): {
        context: AppContext;
        adapter: TelegramAdapter;
    } {
        const context = createContext();
        context.appConfig.tokens[T_TELEGRAM] = { token: 'tg-token' };
        const adapter = new TelegramAdapter('tg-token', options);
        adapter.init(context);
        return { context, adapter };
    }

    async function makeMessageUpdate(): Promise<Record<string, unknown>> {
        return {
            update_id: 1,
            message: {
                message_id: 1,
                from: { id: 42, is_bot: false, first_name: 'U' },
                chat: { id: 42, type: 'private' },
                text: 'привет',
            },
        };
    }

    it('выключен по умолчанию: getContent отправляет сообщение через API и возвращает ok', async () => {
        const { context, adapter } = setup();
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: { message_id: 1 } }),
        });
        const controller = new TestController(context);
        controller.userId = 42;
        await adapter.setQueryData((await makeMessageUpdate()) as never, controller);
        controller.text = 'ответ';
        const result = await adapter.getContent(controller);
        expect(result).toBe('ok');
        expect(global.fetch).toHaveBeenCalled();
    });

    it('включён: простой текстовый ответ уходит телом webhook-ответа без POST', async () => {
        const { adapter } = setup({ telegram_webhook_reply: true });
        const controller = new TestController(createContext());
        await adapter.setQueryData((await makeMessageUpdate()) as never, controller);
        controller.text = 'ответ';
        const result = await adapter.getContent(controller);
        // Ответ — конверт метода для тела webhook, сеть не трогаем.
        expect(typeof result).toBe('object');
        expect((result as Record<string, unknown>).method).toBe('sendMessage');
        expect((result as Record<string, unknown>).text).toBe('ответ');
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('включён, но ответ с карточкой уходит обычным POST-путём', async () => {
        const { context, adapter } = setup({ telegram_webhook_reply: true });
        (global.fetch as jest.Mock).mockResolvedValue({
            ok: true,
            json: async () => ({ ok: true, result: { message_id: 1 } }),
        });
        const controller = new TestController(context);
        await adapter.setQueryData((await makeMessageUpdate()) as never, controller);
        controller.text = 'ответ';
        controller.card.addImage('http://localhost/x.jpg', 'заголовок');
        const result = await adapter.getContent(controller);
        expect(result).toBe('ok');
        // Карточка не помещается в webhook-ответ: изображение уходит POST'ом.
        const urls = (global.fetch as jest.Mock).mock.calls.map((call) => String(call[0]));
        expect(urls.some((url) => url.includes('/sendPhoto'))).toBe(true);
    });

    it('включён, но callback-запрос уходит обычным путём (нужен answerCallbackQuery)', async () => {
        const { context, adapter } = setup({ telegram_webhook_reply: true });
        (global.fetch as jest.Mock).mockResolvedValue({
            ok: true,
            json: async () => ({ ok: true, result: true }),
        });
        const controller = new TestController(context);
        await adapter.setQueryData(
            {
                update_id: 2,
                callback_query: {
                    id: 'cb-1',
                    from: { id: 42, is_bot: false, first_name: 'U' },
                    message: { message_id: 9, chat: { id: 42, type: 'private' } },
                    data: 'buy',
                },
            } as never,
            controller,
        );
        controller.text = 'заказ оформлен';
        const result = await adapter.getContent(controller);
        expect(result).toBe('ok');
        // В webhook-reply режиме callback-ответ не помещается в тело вебхука —
        // текст уходит обычным POST sendMessage.
        const urls = (global.fetch as jest.Mock).mock.calls.map((call) => String(call[0]));
        expect(urls.some((url) => url.includes('/sendMessage'))).toBe(true);
    });

    it('включён: текст длиннее 4096 обрезается, сеть не трогаем (Telegram отклонил бы молча)', async () => {
        const { adapter } = setup({ telegram_webhook_reply: true });
        const controller = new TestController(createContext());
        await adapter.setQueryData((await makeMessageUpdate()) as never, controller);
        controller.text = 'a'.repeat(5000);
        const result = (await adapter.getContent(controller)) as Record<string, unknown>;
        expect(typeof result).toBe('object');
        expect(result.method).toBe('sendMessage');
        expect((result.text as string).length).toBeLessThanOrEqual(4096);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('включён + telegram_parse_mode: у обрезанного текста parse_mode снимается', async () => {
        const { adapter } = setup({ telegram_webhook_reply: true, telegram_parse_mode: 'HTML' });
        const controller = new TestController(createContext());
        await adapter.setQueryData((await makeMessageUpdate()) as never, controller);
        // Чистый текст длиной >4096: обрезка обязана снять parse_mode, иначе
        // Telegram отклонит webhook-ответ молча (нет ответа API в этом режиме).
        controller.text = `${'жирный текст без тегов. '.repeat(250)}хвост`;
        const result = (await adapter.getContent(controller)) as Record<string, unknown>;
        expect(result.method).toBe('sendMessage');
        expect(result.parse_mode).toBeUndefined();
        expect((result.text as string).length).toBeLessThanOrEqual(4096);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('включён + telegram_parse_mode: короткий корректный HTML сохраняет parse_mode', async () => {
        const { adapter } = setup({ telegram_webhook_reply: true, telegram_parse_mode: 'HTML' });
        const controller = new TestController(createContext());
        await adapter.setQueryData((await makeMessageUpdate()) as never, controller);
        controller.text = '<b>жирный</b> без обрезки';
        const result = (await adapter.getContent(controller)) as Record<string, unknown>;
        expect(result.method).toBe('sendMessage');
        expect(result.parse_mode).toBe('HTML');
        expect(result.text).toBe('<b>жирный</b> без обрезки');
        expect(global.fetch).not.toHaveBeenCalled();
    });
});

describe('MAX-фасад: вложения и answerCallback', () => {
    beforeEach(() => {
        (global.fetch as jest.Mock).mockReset();
    });

    function setupMax(): { context: AppContext; controller: TestController } {
        const context = createContext();
        context.appConfig.tokens[T_MAX_APP] = { token: 'max-token' };
        const controller = new TestController(context);
        controller.appType = 'max_app';
        controller.userId = 100;
        return { context, controller };
    }

    it.each([
        ['sendVideo', 'video'],
        ['sendDocument', 'file'],
        ['sendAudio', 'audio'],
        ['sendPhoto', 'image'],
    ] as const)(
        '%s отправляет вложение с корректным типом %s (не audio)',
        async (method, expectedType) => {
            const { controller } = setupMax();
            // Три шага: POST /uploads -> {url}; POST <url> -> {token};
            // POST /messages -> отправка с вложением.
            (global.fetch as jest.Mock)
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ url: 'http://localhost/upload' }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    // Ответ сервера загрузки читается текстом (у audio/video — не JSON).
                    text: async () => JSON.stringify({ token: 'tok-1' }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ body: {} }),
                });
            const api = makePlatformApi(controller) as IControllerApi;
            await api[method]('file.bin', { caption: 'подпись' });
            const calls = (global.fetch as jest.Mock).mock.calls;
            expect(calls.length).toBe(3);
            // Последний вызов — POST messages с вложением и подписью
            // (текст и attachments на верхнем уровне тела).
            const last = calls[calls.length - 1] as [string, RequestInit];
            expect(String(last[0])).toContain('/messages');
            const body = JSON.parse(String(last[1].body)) as {
                attachments: { type: string; payload: { token: string } }[];
                text: string;
            };
            expect(body.attachments[0]!.type).toBe(expectedType);
            expect(body.attachments[0]!.payload.token).toBe('tok-1');
            expect(body.text).toBe('подпись');
        },
    );

    it('answerCallback отправляет callback_id и текст ответа в /answers', async () => {
        const { context, controller } = setupMax();
        // Callback-запрос MAX: callback_id внутри query.callback, чат — в
        // query.message.recipient.chat_id (адаптер кладёт их в requestData).
        const adapter = new MaxAdapter('max-token');
        adapter.init(context);
        await adapter.setQueryData(
            {
                update_type: 'message_callback',
                callback: { callback_id: 'cb-77', user: { user_id: 100 }, payload: 'buy' },
                message: { recipient: { chat_id: 777 }, sender: { user_id: 100 } },
            } as never,
            controller,
        );
        (global.fetch as jest.Mock).mockResolvedValue({
            ok: true,
            json: async () => ({}),
        });
        const api = makePlatformApi(controller) as IControllerApi;
        const result = await api.answerCallback('готово');
        expect(result).not.toBeNull();
        const [url, options] = (global.fetch as jest.Mock).mock.calls[0] as [string, RequestInit];
        expect(String(url)).toContain('/answers');
        expect(String(url)).toContain(`callback_id=${encodeURIComponent('cb-77')}`);
        const body = JSON.parse(String(options.body)) as { message?: { text?: string } };
        expect(body.message?.text).toBe('готово');
    });
});

describe('VK-фасад: caption у sendDocument', () => {
    beforeEach(() => {
        (global.fetch as jest.Mock).mockReset();
    });

    it('sendDocument отправляет подпись текстом сообщения вместе с вложением', async () => {
        const context = createContext();
        context.appConfig.tokens[T_VK] = { token: 'vk-token', v: '5.199' };
        const controller = new TestController(context);
        controller.appType = 'vk';
        controller.userId = 42;
        // Четыре шага VK: getUploadServer -> upload -> docs.save -> messages.send.
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ response: { upload_url: 'http://localhost/u' } }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ file: 'file-key' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                // Документированный ответ docs.save: обёртка {type, doc: {...}}.
                json: async () => ({ response: { type: 'doc', doc: { id: 10, owner_id: 5 } } }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ response: 123 }),
            });
        const api = makePlatformApi(controller) as IControllerApi;
        await api.sendDocument('doc.pdf', { caption: 'ваш отчёт' });
        const calls = (global.fetch as jest.Mock).mock.calls;
        expect(calls.length).toBe(4);
        const messagesCall = calls[calls.length - 1] as [string, RequestInit];
        expect(String(messagesCall[0])).toContain('messages.send');
        const body = new URLSearchParams(String(messagesCall[1].body));
        // Пробел кодируется как '+', URLSearchParams декодирует обратно.
        expect(body.get('message')).toBe('ваш отчёт');
        expect(body.get('attachment')).toBe('doc5_10');
    });
});

describe('IPlatformAdapter.createApi: контракт фасада', () => {
    beforeEach(() => {
        (global.fetch as jest.Mock).mockReset();
    });

    /** Кастомная платформа без своего фасада — базовая реализация BasePlatform. */
    class PlainPlatform extends BasePlatformAdapter {
        platformName = 'plain_platform';

        isPlatformOnQuery(): boolean {
            return true;
        }

        setQueryData(): boolean {
            return true;
        }

        getContent(): string {
            return 'ok';
        }
    }

    /**
     * Кастомная платформа со своим фасадом — сценарий «своя платформа + свой cb».
     * can() читает this адаптера: если ядро передаст createApi как
     * detached-метод, platformName внутри будет undefined и can() вернёт false.
     */
    class CustomApiPlatform extends BasePlatformAdapter {
        platformName = 'custom_api_platform';

        isPlatformOnQuery(): boolean {
            return true;
        }

        setQueryData(): boolean {
            return true;
        }

        getContent(): string {
            return 'ok';
        }

        createApi(controller: BotController): IControllerApi | null {
            void controller;
            return {
                async sendPhoto(): Promise<Record<string, unknown> | null> {
                    return null;
                },
                async sendDocument(): Promise<Record<string, unknown> | null> {
                    return null;
                },
                async sendAudio(): Promise<Record<string, unknown> | null> {
                    return null;
                },
                async sendVideo(): Promise<Record<string, unknown> | null> {
                    return null;
                },
                async answerCallback(): Promise<Record<string, unknown> | null> {
                    return null;
                },
                can: (method) =>
                    method === 'sendPhoto' && this.platformName === 'custom_api_platform',
            };
        }
    }

    it('кастомная платформа с createApi получает рабочий фасад через ядро (регрессия core→plugins)', async () => {
        // Регрессия бага: ядро резолвило apiFacade из plugins ленивым require
        // с жёстким switch по appType — у любой кастомной платформы
        // controller.api навсегда оставался null.
        const bot = new BotTest();
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        bot.use(new CustomApiPlatform());
        bot.addCommand('фото', ['фото'], (_, ctx) => {
            ctx.text = 'ok';
        });

        await bot.simulate('фото', { platform: 'custom_api_platform' });
        const controller = bot.getBotController();
        expect(controller).not.toBeNull();
        // Ядро подключило фабрику адаптера к контроллеру через контракт;
        // can() подтверждает и работу фасада, и сохранение this адаптера.
        const api = controller?.api as IControllerApi | null;
        expect(api).not.toBeNull();
        expect(api?.can('sendPhoto')).toBe(true);
        expect(api?.can('answerCallback')).toBe(false);
    });

    it('адаптер без переопределения createApi оставляет api === null', async () => {
        const bot = new BotTest();
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        bot.use(new PlainPlatform());
        bot.addCommand('ping', ['ping'], (_, ctx) => {
            ctx.text = 'pong';
        });

        await bot.simulate('ping', { platform: 'plain_platform' });
        expect(bot.getBotController()?.api).toBeNull();
    });

    it('встроенные адаптеры отдают свои фабрики через createApi', () => {
        const context = createContext();
        const controller = new TestController(context);
        controller.appType = 'telegram';

        expect(new TelegramAdapter('tg-token').createApi(controller)?.can('sendPhoto')).toBe(true);
        expect(new VkAdapter('vk-token').createApi(controller)?.can('sendPhoto')).toBe(true);
        expect(new MaxAdapter('max-token').createApi(controller)?.can('sendVideo')).toBe(true);
        expect(new ViberAdapter('viber-token').createApi(controller)?.can('sendPhoto')).toBe(false);
        // Голосовые платформы не переопределяют createApi — фасад недоступен.
        expect(new AlisaAdapter().createApi(controller)).toBeNull();
    });
});

describe('Контракты загрузки: VK photo-поле, MAX dialogId в личке', () => {
    beforeEach(() => {
        (global.fetch as jest.Mock).mockReset();
    });

    it('VK sendPhoto загружает фото в multipart-поле photo (иначе VK вернёт photo: "[]")', async () => {
        const context = createContext();
        context.appConfig.tokens[T_VK] = { token: 'vk-token', v: '5.199' };
        const controller = new TestController(context);
        controller.appType = 'vk';
        controller.userId = 42;
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ response: { upload_url: 'http://localhost/u' } }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ server: 1, photo: '[{"photo":"x"}]', hash: 'h' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ response: [{ id: 7, owner_id: 3 }] }),
            })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ response: 1 }) });
        const api = makePlatformApi(controller) as IControllerApi;
        await api.sendPhoto(__filename);
        const calls = (global.fetch as jest.Mock).mock.calls;
        const uploadBody = calls[1]?.[1]?.body as FormData;
        expect(uploadBody).toBeInstanceOf(FormData);
        expect(uploadBody.has('photo')).toBe(true);
        expect(uploadBody.has('file')).toBe(false);
        expect(String(calls[3]?.[1]?.body)).toContain(
            `attachment=${encodeURIComponent('photo3_7')}`,
        );
    });

    it('VK sendPhoto поддерживает v2/bulk_upload и сохраняет фото из files.file1', async () => {
        const context = createContext();
        context.appConfig.tokens[T_VK] = { token: 'vk-token', v: '5.199' };
        const controller = new TestController(context);
        controller.appType = 'vk';
        controller.userId = 42;
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({
                    response: {
                        upload_url: 'https://pu.vk.com/gu/photo/v2/bulk_upload?token=x',
                    },
                }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({
                    files: { file1: { sha: '7e3f', secret: '-179' } },
                    hash: 'bd59',
                    server: 999,
                }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ response: [{ id: 7, owner_id: 3 }] }),
            })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ response: 1 }) });
        const api = makePlatformApi(controller) as IControllerApi;
        await api.sendPhoto(__filename);
        const calls = (global.fetch as jest.Mock).mock.calls;
        const uploadBody = calls[1]?.[1]?.body as FormData;
        expect(uploadBody.has('file1')).toBe(true);
        expect(uploadBody.has('photo')).toBe(false);
        const saveBody = new URLSearchParams(String(calls[2]?.[1]?.body));
        expect(saveBody.get('photo')).toBe('7e3f_-179');
        expect(saveBody.get('server')).toBe('999');
        expect(saveBody.get('hash')).toBe('bd59');
    });

    it('MAX answerCallback в личке использует userId как ключ диалога', async () => {
        const context = createContext();
        context.appConfig.tokens[T_MAX_APP] = { token: 'max-token' };
        const controller = new TestController(context);
        controller.appType = 'max_app';
        controller.userId = 100;
        const adapter = new MaxAdapter('max-token');
        adapter.init(context);
        // Личный диалог: recipient без chat_id.
        await adapter.setQueryData(
            {
                update_type: 'message_callback',
                callback: { callback_id: 'cb-dm', user: { user_id: 100 }, payload: 'buy' },
                message: { recipient: { user_id: 1 }, sender: { user_id: 100 } },
            } as never,
            controller,
        );
        const spy = jest.spyOn(MaxRequest.prototype, 'answerCallback');
        (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({}) });
        const api = makePlatformApi(controller) as IControllerApi;
        await api.answerCallback('ок');
        expect(spy).toHaveBeenCalledWith('cb-dm', 'ок', null, 100);
        spy.mockRestore();
    });
});

describe('API-фасад: URL в sendPhoto и sendDocument', () => {
    beforeEach(() => {
        (global.fetch as jest.Mock).mockReset();
    });

    it('VK sendPhoto скачивает URL и загружает фото в multipart-поле photo', async () => {
        const context = createContext();
        context.appConfig.tokens[T_VK] = { token: 'vk-token', v: '5.199' };
        const download = jest
            .fn()
            .mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
        context.attachmentHttpClient = download;
        const controller = new TestController(context);
        controller.appType = 'vk';
        controller.userId = 42;
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ response: { upload_url: 'http://localhost/u' } }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ server: 1, photo: '[{"photo":"x"}]', hash: 'h' }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ response: [{ id: 7, owner_id: 3 }] }),
            })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ response: 1 }) });

        const api = makePlatformApi(controller) as IControllerApi;
        const result = await api.sendPhoto('https://cdn.example/photo.jpg', { caption: 'фото' });

        expect(result).not.toBeNull();
        expect(download).toHaveBeenCalledWith('https://cdn.example/photo.jpg', expect.anything());
        const calls = (global.fetch as jest.Mock).mock.calls;
        expect(calls).toHaveLength(4);
        const uploadBody = calls[1]?.[1]?.body as FormData;
        const uploaded = uploadBody.get('photo');
        expect(uploaded).toBeInstanceOf(File);
        expect((uploaded as File).name).toBe('photo.jpg');
        expect(String(calls[3]?.[1]?.body)).toContain(
            `attachment=${encodeURIComponent('photo3_7')}`,
        );
    });

    it('VK sendDocument скачивает URL и загружает документ', async () => {
        const context = createContext();
        context.appConfig.tokens[T_VK] = { token: 'vk-token', v: '5.199' };
        const download = jest
            .fn()
            .mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
        context.attachmentHttpClient = download;
        const controller = new TestController(context);
        controller.appType = 'vk';
        controller.userId = 42;
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ response: { upload_url: 'http://localhost/u' } }),
            })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ file: 'file-key' }) })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ response: { type: 'doc', doc: { id: 10, owner_id: 5 } } }),
            })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ response: 123 }) });

        const api = makePlatformApi(controller) as IControllerApi;
        const result = await api.sendDocument('https://cdn.example/report.pdf', {
            caption: 'отчёт',
        });

        expect(result).not.toBeNull();
        expect(download).toHaveBeenCalledTimes(1);
        const calls = (global.fetch as jest.Mock).mock.calls;
        expect(calls).toHaveLength(4);
        const uploadBody = calls[1]?.[1]?.body as FormData;
        const uploaded = uploadBody.get('file');
        expect(uploaded).toBeInstanceOf(File);
        expect((uploaded as File).name).toBe('report.pdf');
        expect(String(calls[3]?.[1]?.body)).toContain(
            `attachment=${encodeURIComponent('doc5_10')}`,
        );
    });

    it('MAX sendPhoto отправляет URL изображения вложением без загрузки', async () => {
        const context = createContext();
        context.appConfig.tokens[T_MAX_APP] = { token: 'max-token' };
        const controller = new TestController(context);
        controller.appType = 'max_app';
        controller.userId = 100;
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ message: { body: { mid: 'm1' } } }),
        });

        const api = makePlatformApi(controller) as IControllerApi;
        const result = await api.sendPhoto('https://cdn.example/cat.png', { caption: 'кот' });

        expect(result).not.toBeNull();
        const calls = (global.fetch as jest.Mock).mock.calls;
        expect(calls).toHaveLength(1);
        const [url, init] = calls[0] as [string, RequestInit];
        expect(String(url)).toContain('/messages');
        const body = JSON.parse(String(init.body)) as {
            text?: string;
            attachments?: { type: string; payload: { url?: string } }[];
        };
        expect(body.text).toBe('кот');
        expect(body.attachments).toEqual([
            { type: 'image', payload: { url: 'https://cdn.example/cat.png' } },
        ]);
    });

    it('MAX sendDocument скачивает URL и загружает файл через /uploads', async () => {
        const context = createContext();
        context.appConfig.tokens[T_MAX_APP] = { token: 'max-token' };
        const download = jest
            .fn()
            .mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
        context.attachmentHttpClient = download;
        const controller = new TestController(context);
        controller.appType = 'max_app';
        controller.userId = 100;
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ url: 'http://localhost/upload', token: 'tok-doc' }),
            })
            .mockResolvedValueOnce({ ok: true, text: async () => '{}' })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ message: { body: {} } }) });

        const api = makePlatformApi(controller) as IControllerApi;
        const result = await api.sendDocument('https://cdn.example/doc.pdf', { caption: 'док' });

        expect(result).not.toBeNull();
        expect(download).toHaveBeenCalledTimes(1);
        const calls = (global.fetch as jest.Mock).mock.calls;
        expect(calls).toHaveLength(3);
        const uploadBody = calls[1]?.[1]?.body as FormData;
        const uploaded = uploadBody.get('data');
        expect(uploaded).toBeInstanceOf(File);
        expect((uploaded as File).name).toBe('doc.pdf');
        const messageBody = JSON.parse(String(calls[2]?.[1]?.body)) as {
            text?: string;
            attachments?: { type: string; payload: { token?: string } }[];
        };
        expect(messageBody.text).toBe('док');
        expect(messageBody.attachments).toEqual([{ type: 'file', payload: { token: 'tok-doc' } }]);
    });
});
