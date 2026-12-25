/**
 * Регрессионные тесты исправлений аудита 3.2.0 (платформы, звуки, карточки).
 */
import { AppContext, Bot, BotController } from '../../src';
import {
    AlisaAdapter,
    AlisaSound,
    MarusiaAdapter,
    MarusiaRequest,
    MarusiaSound,
    SmartAppCard,
    SmartAppSound,
    T_ALISA,
    T_MARUSIA,
    T_TELEGRAM,
    T_VIBER,
    T_VK,
    TelegramAdapter,
    TelegramRequest,
    ViberCard,
    VkCard,
    ViberRequest,
    VkRequest,
    YandexSoundRequest,
} from '../../src/plugins';
import { getApiErrorLogMeta } from '../../src/plugins/platforms/API/constants';
import {
    getChatText,
    getPlatformRequestData,
    getSpeechText,
    prepareVoiceSoundInfo,
    stripSoundMarkup,
} from '../../src/plugins/platforms/Base/utils';
import { resolveUploadFile } from '../../src/plugins/platforms/Base/uploadFile';

class TestController extends BotController {
    action(): void {
        return;
    }
}

function makeContext(): AppContext {
    const ctx = new AppContext();
    ctx.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
    return ctx;
}

describe('Account linking события Алисы и Маруси', () => {
    it('Алиса без фильтра навыка принимает событие привязки аккаунта без session/request', () => {
        const ctx = makeContext();
        const adapter = new AlisaAdapter('token');
        adapter.init(ctx);
        const event = {
            account_linking_complete_event: true,
            version: '1.0',
            meta: { client_id: 'yandex.searchplugin/1.0' },
        };
        expect(adapter.isPlatformOnQuery(event as never)).toBe(true);
        expect(adapter.isCorrectQuery(event as never, {}, event)).toBe(true);
    });

    it('Алиса с alisa_skill_id отклоняет непроверяемое событие привязки аккаунта', () => {
        const ctx = makeContext();
        const adapter = new AlisaAdapter('token', { alisa_skill_id: 'skill-1' });
        adapter.init(ctx);
        const event = {
            account_linking_complete_event: true,
            version: '1.0',
            meta: { client_id: 'yandex.searchplugin/1.0' },
        };
        expect(adapter.isPlatformOnQuery(event as never)).toBe(true);
        // В событии нет session.skill_id: при включённом фильтре проверить его нельзя.
        expect(adapter.isCorrectQuery(event as never, {}, event)).toBe(false);
    });

    it('webhookEvent отклоняет account linking при alisa_skill_id и принимает без него', async () => {
        const body = JSON.stringify({
            account_linking_complete_event: true,
            version: '1.0',
            meta: { client_id: 'yandex.searchplugin/1.0' },
        });
        const strictBot = new Bot();
        strictBot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
        strictBot.setAppConfig({ isLocalStorage: false });
        strictBot.use(new AlisaAdapter('token', { alisa_skill_id: 'skill-1' }));
        try {
            const rejected = await strictBot.webhookEvent(body, {});
            expect(rejected.statusCode).toBe(401);
        } finally {
            await strictBot.close();
        }

        const openBot = new Bot();
        openBot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
        openBot.setAppConfig({ isLocalStorage: false });
        openBot.use(new AlisaAdapter('token'));
        try {
            const accepted = await openBot.webhookEvent(body, {});
            expect(accepted.statusCode).toBe(200);
        } finally {
            await openBot.close();
        }
    });

    it('Маруся распознаёт событие привязки аккаунта только со своим client_id', () => {
        const ctx = makeContext();
        const adapter = new MarusiaAdapter();
        adapter.init(ctx);
        const marusiaEvent = {
            account_linking_complete_event: true,
            version: '1.0',
            meta: { client_id: 'MailRu_local' },
        };
        const alisaEvent = {
            account_linking_complete_event: true,
            version: '1.0',
            meta: { client_id: 'yandex.searchplugin/1.0' },
        };
        const noClientEvent = {
            account_linking_complete_event: true,
            version: '1.0',
        };
        expect(adapter.isPlatformOnQuery(marusiaEvent as never)).toBe(true);
        expect(adapter.isPlatformOnQuery(alisaEvent as never)).toBe(false);
        expect(adapter.isPlatformOnQuery(noClientEvent as never)).toBe(false);
    });
});

describe('Telegram: битые апдейты не роняют обработку', () => {
    let adapter: TelegramAdapter;
    let controller: TestController;

    beforeEach(() => {
        const ctx = makeContext();
        ctx.appConfig.tokens[T_TELEGRAM] = { token: '123:token' };
        controller = new TestController(ctx);
        adapter = new TelegramAdapter();
        adapter.init(ctx);
    });

    it('channel_post без chat подтверждается без исключения', async () => {
        const res = await adapter.setQueryData(
            { update_id: 1, channel_post: { message_id: 1, text: 'пост' } } as never,
            controller,
        );
        expect(res).toBe(true);
        expect(controller.skipAutoReply).toBe(true);
        expect(controller.platformOptions.sendInInit).toBe('ok');
    });

    it('channel_post с нестроковым text подтверждается без исключения', async () => {
        const res = await adapter.setQueryData(
            { update_id: 1, channel_post: { message_id: 1, chat: { id: -1 }, text: 42 } } as never,
            controller,
        );
        expect(res).toBe(true);
        expect(controller.skipAutoReply).toBe(true);
        expect(controller.platformOptions.sendInInit).toBe('ok');
    });

    it('chosen_inline_result без from не падает', async () => {
        const res = await adapter.setQueryData(
            { update_id: 2, chosen_inline_result: { result_id: 'r1', query: 'q' } } as never,
            controller,
        );
        expect(res).toBe(true);
        expect(controller.skipAutoReply).toBe(true);
    });
});

describe('Очистка звуковой разметки', () => {
    it('stripSoundMarkup удаляет кастомные ключи без # и оставляет обычный текст', () => {
        const result = stripSoundMarkup('Привет $s_1 мир #game_win# <speaker audio="x"> конец', [
            '$s_1',
        ]);
        expect(result).not.toContain('$s_1');
        expect(result).not.toContain('#game_win#');
        expect(result).not.toContain('<speaker');
        expect(result).toContain('Привет');
        expect(result).toContain('конец');
    });

    it('SmartApp вычищает стандартные и пользовательские маркеры из TTS', () => {
        expect(
            SmartAppSound.soundProcessing({
                text: 'Начало #game_win# #bell# конец',
                usedStandardSound: true,
                sounds: [{ key: '#bell#', sounds: ['<speaker audio="bell">'] }],
            }),
        ).toBe('Начало конец');
    });

    it('удаление звуковых маркеров не склеивает соседние слова', () => {
        expect(getSpeechText('Привет#game_win#мир')).toBe('Привет мир');
        expect(stripSoundMarkup('Привет#game_win#мир')).toBe('Привет мир');
        expect(getChatText('', 'Привет#game_win#мир')).toBe('Привет мир');
    });

    it('prepareVoiceSoundInfo загружает путь через getSoundInDB и оборачивает в speaker', async () => {
        const ctx = makeContext();
        const controller = new TestController(ctx);
        const calls: string[] = [];
        const prepared = await prepareVoiceSoundInfo(
            {
                text: 'Звонок #bell#',
                usedStandardSound: false,
                sounds: [{ key: '#bell#', sounds: ['./bell.mp3'] }],
            },
            controller,
            async (_controller, soundPath) => {
                calls.push(soundPath);
                return 'token-1';
            },
        );
        expect(calls).toEqual(['./bell.mp3']);
        expect(prepared.sounds).toEqual([{ key: '#bell#', sounds: ['<speaker audio="token-1">'] }]);
    });

    it('prepareVoiceSoundInfo убирает ключ, если файл не загрузился', async () => {
        const ctx = makeContext();
        const warns: string[] = [];
        ctx.setLogger({ log: () => {}, error: () => {}, warn: (m) => warns.push(String(m)) });
        const controller = new TestController(ctx);
        const prepared = await prepareVoiceSoundInfo(
            {
                text: 'Звонок #bell#!',
                usedStandardSound: false,
                sounds: [{ key: '#bell#', sounds: ['./missing.mp3'] }],
            },
            controller,
            async () => null,
        );
        expect(prepared.text).toBe('Звонок !');
        expect(prepared.sounds).toEqual([]);
        expect(warns.some((msg) => msg.includes('#bell#'))).toBe(true);
    });

    it('getChatText убирает ключи пользовательских и стандартных звуков из tts', () => {
        const ctx = makeContext();
        const controller = new TestController(ctx);
        controller.sound.sounds = [{ key: '#bell#', sounds: ['<speaker audio="bell">'] }];
        expect(
            getChatText(
                '',
                'Звонок #bell# #game_win# <speaker audio="x">sil <[100]>',
                controller,
            ).trim(),
        ).toBe('Звонок');
    });

    it('getSpeechText убирает пользовательские ключи без #', () => {
        expect(getSpeechText('Привет $bell #game_win# мир', ['$bell'])).toBe('Привет мир');
    });

    it('prepareVoiceSoundInfo переживает исключение загрузчика и убирает ключ', async () => {
        const ctx = makeContext();
        const warns: string[] = [];
        ctx.setLogger({ log: () => {}, error: () => {}, warn: (m) => warns.push(String(m)) });
        const controller = new TestController(ctx);
        const prepared = await prepareVoiceSoundInfo(
            {
                text: 'Звонок #bell#',
                usedStandardSound: false,
                sounds: [{ key: '#bell#', sounds: ['./broken.mp3'] }],
            },
            controller,
            async () => {
                throw new Error('db down');
            },
        );
        expect(prepared.text).toBe('Звонок');
        expect(prepared.sounds).toEqual([]);
        expect(warns.some((msg) => msg.includes('#bell#'))).toBe(true);
    });

    it('AlisaSound и MarusiaSound загружают звук по URL через File', async () => {
        const makeFile = (): Response =>
            new Response(Buffer.from('audio-bytes'), {
                status: 200,
                headers: { 'content-type': 'audio/mpeg' },
            });
        const alisaCtx = makeContext();
        alisaCtx.appConfig.tokens[T_ALISA] = { token: 'alisa-token' };
        alisaCtx.attachmentHttpClient = async (): Promise<Response> => makeFile();
        const alisaController = new TestController(alisaCtx);
        alisaController.platformOptions.appId = 'skill-1';
        const alisaDownload = jest
            .spyOn(YandexSoundRequest.prototype, 'downloadSoundFile')
            .mockImplementation(async (file) => {
                expect(file).toBeInstanceOf(File);
                expect((file as File).name).toBe('bell.mp3');
                return { id: 'alisa-sound' } as never;
            });
        try {
            expect(
                await AlisaSound.getSoundInDB(alisaController, 'https://cdn.example/bell.mp3'),
            ).toBe('alisa-sound');
        } finally {
            alisaDownload.mockRestore();
        }

        const marusiaCtx = makeContext();
        marusiaCtx.appConfig.tokens[T_MARUSIA] = { token: 'marusia-token' };
        marusiaCtx.attachmentHttpClient = async (): Promise<Response> => makeFile();
        const marusiaController = new TestController(marusiaCtx);
        const getUploadLink = jest
            .spyOn(MarusiaRequest.prototype, 'marusiaGetAudioUploadLink')
            .mockResolvedValue({ audio_upload_link: 'https://upload.example/audio' } as never);
        const upload = jest
            .spyOn(VkRequest.prototype, 'upload')
            .mockImplementation(async (url, file) => {
                expect(url).toBe('https://upload.example/audio');
                expect(file).toBeInstanceOf(File);
                expect((file as File).name).toBe('bell.mp3');
                return { file: 'uploaded-file' } as never;
            });
        const createAudio = jest
            .spyOn(MarusiaRequest.prototype, 'marusiaCreateAudio')
            .mockResolvedValue({ id: 'marusia-sound' } as never);
        try {
            expect(
                await MarusiaSound.getSoundInDB(marusiaController, 'https://cdn.example/bell.mp3'),
            ).toBe('marusia-sound');
        } finally {
            getUploadLink.mockRestore();
            upload.mockRestore();
            createAudio.mockRestore();
        }
    });

    it('prepareVoiceSoundInfo предупреждает о частично недоступных звуках ключа', async () => {
        const ctx = makeContext();
        const warns: string[] = [];
        ctx.setLogger({ log: () => {}, error: () => {}, warn: (m) => warns.push(String(m)) });
        const controller = new TestController(ctx);
        const prepared = await prepareVoiceSoundInfo(
            {
                text: 'Звонок #bell#',
                usedStandardSound: false,
                sounds: [{ key: '#bell#', sounds: ['./ok.mp3', './missing.mp3'] }],
            },
            controller,
            async (_controller, soundPath) => (soundPath === './ok.mp3' ? 'token-1' : null),
        );
        expect(prepared.sounds).toEqual([{ key: '#bell#', sounds: ['<speaker audio="token-1">'] }]);
        expect(warns.some((msg) => msg.includes('часть звуков') && msg.includes('#bell#'))).toBe(
            true,
        );
    });

    it('prepareVoiceSoundInfo не загружает готовые SSML-теги и стандартные ключи', async () => {
        const ctx = makeContext();
        const controller = new TestController(ctx);
        let calls = 0;
        const prepared = await prepareVoiceSoundInfo(
            {
                text: '#game_win#',
                usedStandardSound: true,
                sounds: [
                    {
                        key: '#x#',
                        sounds: ['<speaker audio="ready">', '#game_win#'],
                    },
                ],
            },
            controller,
            async () => {
                calls += 1;
                return 'no';
            },
        );
        expect(calls).toBe(0);
        expect(prepared.sounds[0]?.sounds).toEqual(['<speaker audio="ready">', '#game_win#']);
    });
});

describe('VK Card', () => {
    it('одиночная карточка с общей кнопкой становится каруселью из одного элемента', async () => {
        const ctx = makeContext();
        const controller = new TestController(ctx);
        controller.buttons.addBtn('Купить', null, { command: 'buy' });
        const result = await VkCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: [{ imageToken: 'photo1_1' } as never],
                buttons: controller.buttons,
                title: 'Каталог',
                description: 'Описание',
            },
            controller,
        );
        expect(Array.isArray(result)).toBe(false);
        const carousel = result as unknown as {
            type: string;
            elements: Array<Record<string, unknown>>;
        };
        expect(carousel.type).toBe('carousel');
        expect(carousel.elements).toHaveLength(1);
        expect(carousel.elements[0]?.title).toBe('Каталог');
        expect(carousel.elements[0]?.description).toBe('Описание');
        expect(carousel.elements[0]?.buttons).toHaveLength(1);
    });

    it('общая кнопка карточки и заголовок используются как fallback для элементов карусели', async () => {
        const ctx = makeContext();
        const controller = new TestController(ctx);
        controller.buttons.addBtn('Купить', null, { command: 'buy' });
        const result = await VkCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: [{ imageToken: 'photo1_1' } as never, { imageToken: 'photo1_2' } as never],
                buttons: controller.buttons,
                title: 'Каталог',
                description: 'Описание',
            },
            controller,
        );
        const carousel = result as unknown as {
            type: string;
            elements: Array<Record<string, unknown>>;
        };
        expect(carousel.type).toBe('carousel');
        expect(carousel.elements).toHaveLength(2);
        for (const element of carousel.elements) {
            expect(element.title).toBe('Каталог');
            expect(element.description).toBe('Описание');
            expect(element.buttons).toHaveLength(1);
        }
    });

    it('общая кнопка карточки не смешивается с собственными кнопками элементов карусели', async () => {
        const ctx = makeContext();
        const controller = new TestController(ctx);
        controller.buttons.addBtn('Купить', null, { command: 'buy' });
        controller.card.addImage('photo1_1', 'Товар 1', 'Описание', 'Кнопка 1');
        controller.card.images[0]?.button?.addBtn('Кнопка 2', null, { command: 'b2' });
        controller.card.addImage('photo1_2', 'Товар 2', 'Описание');
        controller.card.addImage('photo1_3', 'Товар 3', 'Описание');
        const result = await VkCard.cardProcessing(
            {
                usedGallery: true,
                showOne: false,
                images: controller.card.images,
                buttons: controller.buttons,
                title: 'Каталог',
                description: 'Описание',
            },
            controller,
        );
        const carousel = result as unknown as {
            type: string;
            elements: Array<{ title?: string; buttons?: unknown[] }>;
        };
        expect(carousel.type).toBe('carousel');
        // Элемент без собственной кнопки пропущен, а явные две кнопки первого
        // не обрезаны до размера общей кнопки карточки.
        expect(carousel.elements).toHaveLength(1);
        expect(carousel.elements[0]?.buttons).toHaveLength(2);
    });

    it('проактивная загрузка фото адресуется chatId из send(), а не peerId входящего запроса', async () => {
        const ctx = makeContext();
        ctx.appConfig.tokens[T_VK] = { token: 'vk-token' };
        const controller = new TestController(ctx);
        controller.userId = 99;
        controller.platformOptions.isProactive = true;
        controller.platformOptions.chatId = 555;
        getPlatformRequestData<{ peerId?: number }>(controller, T_VK).peerId = 4242;
        const uploadServer = jest
            .spyOn(VkRequest.prototype, 'photosGetMessagesUploadServer')
            .mockResolvedValue(null);
        await VkCard.getImageInDB(controller, '/tmp/photo.jpg');
        expect(uploadServer).toHaveBeenCalledWith(555);
        uploadServer.mockRestore();
    });
});

describe('Viber и SmartApp Card: fallback полей карточки', () => {
    it('Viber одиночная карточка берёт заголовок и описание карточки', () => {
        const ctx = makeContext();
        const controller = new TestController(ctx);
        controller.buttons.addBtn('Купить', null, { command: 'buy' });
        const result = ViberCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: [{ imageDir: 'https://example.com/i.jpg' } as never],
                buttons: controller.buttons,
                title: 'Заголовок',
                description: 'Описание',
            },
            controller,
        );
        const card = result as { Text?: string; Columns?: number; Rows?: number };
        expect(card.Text).toContain('Заголовок');
        expect(card.Text).toContain('Описание');
        expect(card.Columns).toBeDefined();
        expect(card.Rows).toBeDefined();
        expect(result).toHaveProperty('ActionBody');
    });

    it('SmartApp одиночная карточка берёт заголовок, описание и кнопку карточки', () => {
        const ctx = makeContext();
        const controller = new TestController(ctx);
        controller.buttons.addBtn('Купить', null, { command: 'buy' });
        controller.card.addImage('https://example.com/i.jpg');
        const result = SmartAppCard.cardProcessing(
            {
                usedGallery: false,
                showOne: true,
                images: controller.card.images,
                buttons: controller.buttons,
                title: 'Заголовок',
                description: 'Описание',
            },
            controller,
        );
        const cells =
            (result as { card?: { cells?: Array<{ content?: { text?: string } }> } })?.card
                ?.cells ?? [];
        const texts = cells.map((cell) => cell.content?.text);
        expect(texts).toContain('Заголовок');
        expect(texts).toContain('Описание');
        expect(
            cells.some((cell) => Array.isArray((cell.content as { actions?: unknown })?.actions)),
        ).toBe(true);
    });

    it('SmartApp список не дублирует заголовок/описание и общую кнопку в каждом элементе', () => {
        const ctx = makeContext();
        const controller = new TestController(ctx);
        controller.buttons.addBtn('Купить', null, { command: 'buy' });
        const result = SmartAppCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: [
                    { imageDir: 'https://example.com/1.jpg' },
                    { imageDir: 'https://example.com/2.jpg' },
                ] as never,
                buttons: controller.buttons,
                title: 'Каталог',
                description: 'Список',
            },
            controller,
        );
        const cells =
            (result as { card?: { cells?: Array<{ content?: { text?: string } }> } })?.card
                ?.cells ?? [];
        const texts = cells
            .map((cell) => cell.content?.text)
            .filter((text): text is string => typeof text === 'string');
        expect(texts.filter((text) => text === 'Каталог')).toHaveLength(1);
        expect(texts.filter((text) => text === 'Список')).toHaveLength(1);
        expect(texts).not.toContain('Купить');
    });
});

describe('TelegramRequest/ViberRequest: HTTP-ошибка сохраняется в errorBody', () => {
    it('TelegramRequest.call логирует errorBody HTTP-ошибки, а не пустые метаданные', async () => {
        const ctx = makeContext();
        ctx.appConfig.tokens[T_TELEGRAM] = { token: '123:abc' };
        const logged: string[] = [];
        ctx.setLogger({
            log: () => {},
            warn: () => {},
            error: (_message, meta) => {
                if (meta && typeof meta.errorBody === 'string') {
                    logged.push(meta.errorBody);
                }
            },
        });
        ctx.httpClient = async (): Promise<Response> =>
            new Response(
                JSON.stringify({ ok: false, error_code: 400, description: 'bad request' }),
                {
                    status: 400,
                    headers: { 'content-type': 'application/json' },
                },
            );
        await new TelegramRequest(ctx).call('sendMessage', 1, { text: 'x' });
        expect(logged.join(' ')).toContain('bad request');
    });

    it('ViberRequest.call логирует errorBody HTTP-ошибки', async () => {
        const ctx = makeContext();
        ctx.appConfig.tokens[T_VIBER] = {
            token: 'viber-token',
            sender: 'Bot',
            api_version: 8,
        };
        const logged: string[] = [];
        ctx.setLogger({
            log: () => {},
            warn: () => {},
            error: (_message, meta) => {
                if (meta && typeof meta.errorBody === 'string') {
                    logged.push(meta.errorBody);
                }
            },
        });
        ctx.httpClient = async (): Promise<Response> =>
            new Response(JSON.stringify({ status: 0, status_message: 'viber failed' }), {
                status: 500,
                headers: { 'content-type': 'application/json' },
            });
        await new ViberRequest(ctx).call('send_message');
        expect(logged.join(' ')).toContain('viber failed');
    });
});

describe('getApiErrorLogMeta: обёртка ошибки VK { data: { error } }', () => {
    it('извлекает error_code/error_msg и маскирует секретные URL', () => {
        const meta = getApiErrorLogMeta({
            httpStatus: 400,
            data: {
                error: {
                    error_code: 100,
                    error_msg: 'bad request to https://api.example/?access_token=secret',
                },
            },
        });
        expect(meta.httpStatus).toBe(400);
        expect(String(meta.errorBody)).toContain('error_code');
        expect(String(meta.errorBody)).not.toContain('access_token=secret');
    });

    it('Viber failed_list попадает в безопасное описание ошибки', () => {
        const meta = getApiErrorLogMeta({
            httpStatus: 200,
            data: {
                status: 0,
                status_message: 'ok',
                failed_list: [{ receiver: 'u1', status: 5, status_message: 'failed' }],
            },
        });
        expect(String(meta.errorBody)).toContain('failed_list');
        expect(String(meta.errorBody)).toContain('failed');
    });

    it('VK request_params с токеном не попадает в метаданные ошибки', () => {
        const meta = getApiErrorLogMeta({
            httpStatus: 400,
            data: {
                error: {
                    error_code: 5,
                    error_msg: 'auth failed',
                    request_params: [{ key: 'access_token', value: 'super-secret-token' }],
                },
            },
        });
        expect(String(meta.errorBody)).toContain('error_msg');
        expect(String(meta.errorBody)).not.toContain('super-secret-token');
        expect(String(meta.errorBody)).not.toContain('request_params');
    });
});

describe('resolveUploadFile: URL и локальный путь', () => {
    it('локальный путь возвращается как есть', async () => {
        const ctx = makeContext();
        const controller = new TestController(ctx);
        expect(await resolveUploadFile(controller, './photo.jpg')).toBe('./photo.jpg');
    });

    it('URL скачивается и оборачивается в File с расширением из fallbackName', async () => {
        const ctx = makeContext();
        ctx.attachmentHttpClient = async (): Promise<Response> =>
            new Response(Buffer.from('image-bytes'), {
                status: 200,
                headers: { 'content-type': 'image/jpeg' },
            });
        const controller = new TestController(ctx);
        const file = await resolveUploadFile(controller, 'https://cdn.example/path/photo', {
            fallbackName: 'image.jpg',
        });
        expect(file).toBeInstanceOf(File);
        expect((file as File).name).toBe('photo.jpg');
        expect(await (file as File).text()).toBe('image-bytes');
    });
});
