/**
 * Нормализованные входящие вложения getAttachments — распознавание
 * photo/voice/document по payload платформ, ленивая загрузка с пределом
 * размера и тайм-аутом, отказ загрузки без токена или без прямой ссылки.
 */
import { AppContext, BaseBotController, Bot, BotController, type IAppConfig } from '../../src';
import {
    AlisaAdapter,
    asNumber,
    asString,
    BasePlatformAdapter,
    downloadAttachmentFile,
    getAttachments,
    makeAttachment,
    MaxAdapter,
    TelegramAdapter,
    ViberAdapter,
    VkAdapter,
} from '../../src/plugins';
import type { IAttachment } from '../../src/plugins';

/** Бот с мок-HTTP-клиентом и токеном Telegram. */
function makeController(
    platform: string,
    query: object,
): { controller: BotController; ctx: AppContext } {
    const bot = new Bot();
    bot.setLogger({ error: jest.fn(), warn: jest.fn() });
    const Adapter = {
        alisa: AlisaAdapter,
        telegram: TelegramAdapter,
        vk: VkAdapter,
        viber: ViberAdapter,
        max_app: MaxAdapter,
    }[platform];
    if (Adapter) {
        bot.use(new Adapter());
    }
    const ctx = bot.getAppContext();
    ctx.setAppConfig({ tokens: { telegram: { token: 'test-token' } } });
    const controller = new BaseBotController(ctx);
    controller.appType = platform;
    controller.requestObject = query;
    return { controller, ctx };
}

/** Ответ с бинарным телом заданного размера. */
function binaryResponse(bytes: number): Response {
    return new Response(new Uint8Array(bytes).fill(1), { status: 200 });
}

describe('getAttachments: Telegram', () => {
    it('прерывает getFile по общему тайм-ауту загрузки', async () => {
        const { controller, ctx } = makeController('telegram', {
            message: { document: { file_id: 'doc-1' } },
        });
        const getFile = jest.fn(
            (_url, init: RequestInit | undefined) =>
                new Promise<Response>((_resolve, reject) => {
                    const signal = init?.signal;
                    if (signal?.aborted) {
                        reject(signal.reason);
                        return;
                    }
                    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
                }),
        );
        ctx.httpClient = getFile;
        const downloadFile = jest.fn().mockResolvedValue(binaryResponse(3));
        ctx.attachmentHttpClient = downloadFile;

        await expect(
            getAttachments(controller)[0]?.download({ timeoutMs: 150 }),
        ).resolves.toBeNull();
        expect(getFile).toHaveBeenCalledTimes(1);
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it('отменяет повтор getFile, если дедлайн истёк во время retry_after', async () => {
        const { controller, ctx } = makeController('telegram', {
            message: { document: { file_id: 'doc-1' } },
        });
        const getFile = jest
            .fn()
            .mockResolvedValueOnce(
                Response.json(
                    { ok: false, error_code: 429, parameters: { retry_after: 1 } },
                    { status: 429 },
                ),
            );
        ctx.httpClient = getFile;
        const downloadFile = jest.fn();
        ctx.attachmentHttpClient = downloadFile;

        const started = Date.now();
        await expect(
            getAttachments(controller)[0]?.download({ timeoutMs: 150 }),
        ).resolves.toBeNull();
        // Не ждём retry_after в 1 с: бюджет исчерпан, повтор не планируется.
        expect(Date.now() - started).toBeLessThan(900);
        expect(getFile).toHaveBeenCalledTimes(1);
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it('фото — kind, native и mimeType', () => {
        const { controller } = makeController('telegram', {
            message: {
                photo: [
                    { file_id: 'small-id', width: 90, height: 90 },
                    { file_id: 'large-id', width: 1280, height: 960 },
                ],
            },
        });
        const [photo] = getAttachments(controller);
        expect(photo).toBeDefined();
        expect(photo?.kind).toBe('photo');
        expect(photo?.platform).toBe('telegram');
        expect(photo?.mimeType).toBe('image/jpeg');
        expect(photo?.url).toBeNull();
        // native — исходный массив размеров из payload платформы.
        expect(photo?.native).toEqual([
            { file_id: 'small-id', width: 90, height: 90 },
            { file_id: 'large-id', width: 1280, height: 960 },
        ]);
    });

    it('channel_post — документ поста виден как вложение', () => {
        const { controller } = makeController('telegram', {
            channel_post: {
                message_id: 5,
                chat: { id: -1001, type: 'channel' },
                document: {
                    file_id: 'doc-1',
                    file_name: 'report.pdf',
                    mime_type: 'application/pdf',
                    file_size: 10,
                },
            },
        });
        const [document] = getAttachments(controller);
        expect(document).toMatchObject({
            kind: 'document',
            fileName: 'report.pdf',
            mimeType: 'application/pdf',
            fileSize: 10,
        });
    });

    it('edited_message — вложение отредактированного сообщения видно', () => {
        const { controller } = makeController('telegram', {
            edited_message: {
                message_id: 6,
                chat: { id: 42, type: 'private' },
                photo: [{ file_id: 'edited-photo', width: 20, height: 20 }],
            },
        });
        const [photo] = getAttachments(controller);
        expect(photo).toMatchObject({ kind: 'photo', platform: 'telegram' });
    });

    it('документ — имя, MIME и размер из payload', () => {
        const { controller } = makeController('telegram', {
            message: {
                document: {
                    file_id: 'doc-id',
                    file_name: 'report.pdf',
                    mime_type: 'application/pdf',
                    file_size: 12345,
                },
            },
        });
        const [document] = getAttachments(controller);
        expect(document?.kind).toBe('document');
        expect(document?.fileName).toBe('report.pdf');
        expect(document?.mimeType).toBe('application/pdf');
        expect(document?.fileSize).toBe(12345);
    });

    it('голосовое и видео-кружок распознаются по своим полям', () => {
        const voiceController = makeController('telegram', {
            message: { voice: { file_id: 'voice-id', mime_type: 'audio/ogg', file_size: 100 } },
        }).controller;
        expect(getAttachments(voiceController)[0]?.kind).toBe('voice');

        const noteController = makeController('telegram', {
            message: { video_note: { file_id: 'note-id', length: 240, file_size: 200 } },
        }).controller;
        expect(getAttachments(noteController)[0]?.kind).toBe('video');
    });

    it('текстовое сообщение без файлов — пустой список', () => {
        const { controller } = makeController('telegram', { message: { text: 'привет' } });
        expect(getAttachments(controller)).toEqual([]);
    });

    it('загрузка: getFile → файл; в getFile уходит file_id, файл читается по file_path', async () => {
        // Первый вызов идёт через HTTP-клиент API, второй — через транспорт вложений.
        const getFileResponse = new Response(
            JSON.stringify({ ok: true, result: { file_path: 'documents/a.txt' } }),
            { status: 200 },
        );
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(getFileResponse)
            .mockResolvedValueOnce(binaryResponse(8));
        const { controller, ctx } = makeController('telegram', {
            message: { document: { file_id: 'doc-id', file_name: 'a.txt' } },
        });
        ctx.httpClient = httpClient as unknown as typeof fetch;
        ctx.attachmentHttpClient = ctx.httpClient;

        const [document] = getAttachments(controller);
        const file = await (document as NonNullable<typeof document>).download();

        expect(file).toBeInstanceOf(Buffer);
        expect(file?.byteLength).toBe(8);
        expect(httpClient).toHaveBeenCalledTimes(2);
        expect(String(httpClient.mock.calls[0][0])).toContain('/bot');
        expect(String(httpClient.mock.calls[0][0])).toContain('getFile');
        expect(String(httpClient.mock.calls[1][0])).toContain('file/bot');
        expect(String(httpClient.mock.calls[1][0])).toContain('documents/a.txt');
    });

    it('Telegram не следует даже разрешённому редиректу файла с токеном', async () => {
        const { controller, ctx } = makeController('telegram', {
            message: { document: { file_id: 'doc-id' } },
        });
        const client = jest
            .fn()
            .mockResolvedValueOnce(
                new Response(
                    JSON.stringify({ ok: true, result: { file_path: 'documents/a.txt' } }),
                ),
            )
            .mockResolvedValueOnce(
                new Response(null, { status: 302, headers: { location: '/another-file' } }),
            );
        ctx.httpClient = client;
        ctx.attachmentHttpClient = ctx.httpClient;
        const [file] = getAttachments(controller);
        await expect(
            file!.download({ allowRedirectHosts: ['api.telegram.org'] }),
        ).resolves.toBeNull();
        expect(client).toHaveBeenCalledTimes(2);
        expect(client.mock.calls[1]?.[1].redirect).toBe('error');
    });

    it('загрузка не идёт без токена платформы', async () => {
        const httpClient = jest.fn();
        const { controller, ctx } = makeController('telegram', {
            message: { document: { file_id: 'doc-id' } },
        });
        // setAppConfig мержит токены по платформам — перезаписываем на undefined.
        ctx.setAppConfig({
            tokens: { telegram: { token: undefined } },
        } as unknown as Partial<IAppConfig>);
        ctx.httpClient = httpClient as unknown as typeof fetch;
        ctx.attachmentHttpClient = ctx.httpClient;

        const [document] = getAttachments(controller);
        const file = await (document as NonNullable<typeof document>).download();

        expect(file).toBeNull();
        expect(httpClient).not.toHaveBeenCalled();
    });

    it('файл больше maxBytes — null и предупреждение, тело обрывается', async () => {
        const getFileResponse = new Response(
            JSON.stringify({ ok: true, result: { file_path: 'docs/big.bin' } }),
            { status: 200 },
        );
        let pulls = 0;
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller): void {
                pulls++;
                if (pulls > 20) {
                    controller.close();
                    return;
                }
                controller.enqueue(new Uint8Array(60).fill(1));
            },
            cancel(): void {
                cancelled = true;
            },
        });
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(getFileResponse)
            .mockResolvedValueOnce(new Response(stream, { status: 200 }));
        const { controller, ctx } = makeController('telegram', {
            message: { document: { file_id: 'doc-id' } },
        });
        ctx.httpClient = httpClient as unknown as typeof fetch;
        ctx.attachmentHttpClient = ctx.httpClient;
        const warns = jest.fn();
        ctx.setLogger({ error: jest.fn(), warn: warns });

        const [document] = getAttachments(controller);
        const file = await (document as NonNullable<typeof document>).download({
            maxBytes: 100,
        });

        expect(file).toBeNull();
        expect(warns.mock.calls.some((call) => String(call[0]).includes('больше предела'))).toBe(
            true,
        );
        // Поток остановлен на лимите: лишние чанки не вычитываются, чтение отменено.
        expect(pulls).toBeLessThanOrEqual(3);
        expect(cancelled).toBe(true);
    });

    it('некорректный maxBytes — файл не читается, только getFile', async () => {
        const getFileResponse = new Response(
            JSON.stringify({ ok: true, result: { file_path: 'docs/a.bin' } }),
            { status: 200 },
        );
        const httpClient = jest.fn().mockResolvedValue(getFileResponse);
        const { controller, ctx } = makeController('telegram', {
            message: { document: { file_id: 'doc-id' } },
        });
        ctx.httpClient = httpClient as unknown as typeof fetch;
        ctx.attachmentHttpClient = ctx.httpClient;

        const [document] = getAttachments(controller);
        const file = await (document as NonNullable<typeof document>).download({ maxBytes: 0 });

        expect(file).toBeNull();
        // getFile прошёл, но тело файла не читалось — вызов один.
        expect(httpClient).toHaveBeenCalledTimes(1);
    });

    it('getFile отклонён — null и предупреждение', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValue(new Response('{"ok":false}', { status: 400 }));
        const { controller, ctx } = makeController('telegram', {
            message: { document: { file_id: 'doc-id' } },
        });
        ctx.httpClient = httpClient as unknown as typeof fetch;
        ctx.attachmentHttpClient = ctx.httpClient;
        const warns = jest.fn();
        ctx.setLogger({ error: jest.fn(), warn: warns });

        const [document] = getAttachments(controller);
        const file = await (document as NonNullable<typeof document>).download();

        expect(file).toBeNull();
        expect(warns.mock.calls.some((call) => String(call[0]).includes('getFile'))).toBe(true);
    });
});

describe('getAttachments: VK', () => {
    it('фото — самый крупный размер из sizes, загрузка по прямой ссылке', async () => {
        const httpClient = jest.fn().mockResolvedValueOnce(binaryResponse(5));
        const { controller, ctx } = makeController('vk', {
            object: {
                message: {
                    attachments: [
                        {
                            type: 'photo',
                            photo: {
                                sizes: [
                                    { url: 'https://vk-cdn.example/small.jpg', width: 130 },
                                    { url: 'https://vk-cdn.example/large.jpg', width: 2560 },
                                ],
                            },
                        },
                    ],
                },
            },
        });
        ctx.attachmentHttpClient = httpClient as unknown as typeof fetch;

        const [photo] = getAttachments(controller);
        expect(photo?.url).toBe('https://vk-cdn.example/large.jpg');
        const file = await (photo as NonNullable<typeof photo>).download();
        expect(file?.byteLength).toBe(5);
        expect(String(httpClient.mock.calls[0][0])).toContain('large.jpg');
    });

    it('некорректный timeoutMs — загрузка отменена с предупреждением, запроса нет', async () => {
        const httpClient = jest.fn();
        const { controller, ctx } = makeController('vk', {
            object: {
                message: {
                    attachments: [
                        {
                            type: 'photo',
                            photo: { sizes: [{ url: 'https://vk-cdn.example/a.jpg', width: 10 }] },
                        },
                    ],
                },
            },
        });
        ctx.attachmentHttpClient = httpClient as unknown as typeof fetch;
        const warns = jest.fn();
        ctx.setLogger({ error: jest.fn(), warn: warns });

        const [photo] = getAttachments(controller);
        // Отрицательный timeoutMs AbortSignal.timeout отклоняет RangeError —
        // download() обязан вернуть null, а не исключение.
        const file = await (photo as NonNullable<typeof photo>).download({ timeoutMs: -1 });

        expect(file).toBeNull();
        expect(httpClient).not.toHaveBeenCalled();
        expect(warns.mock.calls.some((call) => String(call[0]).includes('timeoutMs'))).toBe(true);
    });

    it('голосовое VK — kind voice, загрузка null (URL даёт messages.getById)', async () => {
        const { controller } = makeController('vk', {
            object: {
                message: {
                    attachments: [{ type: 'audio_message', audio_message: { duration: 4 } }],
                },
            },
        });
        const [voice] = getAttachments(controller);
        expect(voice?.kind).toBe('voice');
        const file = await (voice as NonNullable<typeof voice>).download();
        expect(file).toBeNull();
    });

    it('документ VK — имя и размер, ext не выдаётся за MIME, загрузка null', async () => {
        const { controller } = makeController('vk', {
            object: {
                message: {
                    attachments: [
                        { type: 'doc', doc: { title: 'file.zip', ext: 'zip', size: 2048 } },
                    ],
                },
            },
        });
        const [document] = getAttachments(controller);
        expect(document?.kind).toBe('document');
        expect(document?.fileName).toBe('file.zip');
        // VK передаёт расширение, а не MIME: 'zip' в mimeType ломало бы
        // сравнения вида mimeType === 'application/pdf'.
        expect(document?.mimeType).toBeNull();
        expect(document?.fileSize).toBe(2048);
        const file = await (document as NonNullable<typeof document>).download();
        expect(file).toBeNull();
    });

    it('неизвестный тип вложения VK — unknown без загрузки, остальные не теряются', () => {
        const { controller } = makeController('vk', {
            object: {
                message: {
                    attachments: [
                        { type: 'story', story: {} },
                        {
                            type: 'photo',
                            photo: { sizes: [{ url: 'https://x.example/a.jpg', width: 10 }] },
                        },
                    ],
                },
            },
        });
        const attachments = getAttachments(controller);
        expect(attachments.map((attachment) => attachment.kind)).toEqual(['unknown', 'photo']);
    });
});

describe('getAttachments: Viber', () => {
    it('picture — прямая ссылка в media, загрузка по ней', async () => {
        const httpClient = jest.fn().mockResolvedValueOnce(binaryResponse(7));
        const { controller, ctx } = makeController('viber', {
            message: { type: 'picture', media: 'https://viber-cdn.example/cat.jpg' },
        });
        ctx.attachmentHttpClient = httpClient as unknown as typeof fetch;

        const [photo] = getAttachments(controller);
        expect(photo?.kind).toBe('photo');
        expect(photo?.url).toBe('https://viber-cdn.example/cat.jpg');
        const file = await (photo as NonNullable<typeof photo>).download();
        expect(file?.byteLength).toBe(7);
    });

    it('file — имя и размер из payload (file_name, file_size)', () => {
        const { controller } = makeController('viber', {
            message: {
                type: 'file',
                media: 'https://viber-cdn.example/doc.pdf',
                file_name: 'doc.pdf',
                file_size: 2048,
            },
        });
        const [document] = getAttachments(controller);
        expect(document?.kind).toBe('document');
        expect(document?.fileName).toBe('doc.pdf');
        expect(document?.fileSize).toBe(2048);
    });

    it('video — размер в callback не документирован: fileSize null, size игнорируется', () => {
        const { controller } = makeController('viber', {
            message: {
                type: 'video',
                media: 'https://viber-cdn.example/clip.mp4',
                duration: 12_000,
                size: 999,
            },
        });
        const [video] = getAttachments(controller);
        expect(video?.kind).toBe('video');
        expect(video?.fileSize).toBeNull();
    });

    it('текстовое сообщение Viber — пустой список', () => {
        const { controller } = makeController('viber', { message: { type: 'text', text: 'hi' } });
        expect(getAttachments(controller)).toEqual([]);
    });
});

describe('getAttachments: MAX и остальные', () => {
    it('изображение MAX с прямой ссылкой в payload — загрузка по ней', async () => {
        const httpClient = jest.fn().mockResolvedValueOnce(binaryResponse(4));
        const { controller, ctx } = makeController('max_app', {
            update_type: 'message_created',
            message: {
                body: {
                    attachments: [
                        {
                            type: 'image',
                            payload: { token: 'tok', url: 'https://max-cdn.example/i.jpg' },
                        },
                    ],
                },
            },
        });
        ctx.attachmentHttpClient = httpClient as unknown as typeof fetch;

        const adapter = ctx.platforms.max_app!;
        expect(adapter.setQueryData(controller.requestObject, controller)).toBe(true);
        const [photo] = getAttachments(controller);
        expect(photo).toMatchObject({
            kind: 'photo',
            platform: 'max_app',
            url: 'https://max-cdn.example/i.jpg',
        });
        const file = await photo?.download();
        expect(file?.byteLength).toBe(4);
    });

    it('изображение MAX без прямой ссылки — загрузка null', async () => {
        const { controller } = makeController('max_app', {
            message: { body: { attachments: [{ type: 'image', payload: { token: 'tok' } }] } },
        });
        const [photo] = getAttachments(controller);
        expect(photo?.kind).toBe('photo');
        expect(await (photo as NonNullable<typeof photo>).download()).toBeNull();
    });

    it('файл MAX — имя и размер переносятся из вложения', () => {
        const { controller } = makeController('max_app', {
            message: {
                body: {
                    attachments: [
                        {
                            type: 'file',
                            filename: 'report.pdf',
                            size: 4096,
                            payload: { url: 'https://max-cdn.example/r.pdf', token: 'tok' },
                        },
                    ],
                },
            },
        });
        const [document] = getAttachments(controller);
        expect(document).toMatchObject({
            kind: 'document',
            fileName: 'report.pdf',
            fileSize: 4096,
            url: 'https://max-cdn.example/r.pdf',
        });
    });

    it('одиночное вложение MAX (не массив) не теряется', () => {
        const { controller } = makeController('max_app', {
            message: {
                body: {
                    attachments: {
                        type: 'image',
                        payload: { url: 'https://max-cdn.example/i.jpg' },
                    },
                },
            },
        });
        const [photo] = getAttachments(controller);
        expect(photo).toMatchObject({ kind: 'photo', url: 'https://max-cdn.example/i.jpg' });
    });

    it('голосовые платформы и неизвестные платформы — пустой список', () => {
        const alisa = makeController('alisa', { request: { type: 'SimpleUtterance' } }).controller;
        expect(getAttachments(alisa)).toEqual([]);
        const unknown = makeController('my-custom-platform', { message: {} }).controller;
        expect(getAttachments(unknown)).toEqual([]);
    });

    it('запрос без requestObject и без платформы — пустой список', () => {
        const bot = new Bot();
        bot.setLogger({ error: jest.fn(), warn: jest.fn() });
        const controller = new BaseBotController(bot.getAppContext());
        controller.appType = 'telegram';
        expect(getAttachments(controller)).toEqual([]);
        controller.requestObject = { message: { photo: [] } };
        controller.appType = '';
        expect(getAttachments(controller)).toEqual([]);
    });

    it('служебные события без message — пустой список', () => {
        const { controller } = makeController('telegram', { callback_query: { data: 'x' } });
        expect(getAttachments(controller)).toEqual([]);
        const vkService = makeController('vk', { object: { message_id: 1 } }).controller;
        expect(getAttachments(vkService)).toEqual([]);
    });
});

it('делегирует зарегистрированному стороннему адаптеру даже без API-фасада', () => {
    const { controller, ctx } = makeController('custom', {});
    const expected: IAttachment[] = [
        {
            kind: 'document',
            platform: 'custom',
            fileName: 'report.pdf',
            mimeType: 'application/pdf',
            fileSize: null,
            url: null,
            native: controller.requestObject,
            download: jest.fn(),
        },
    ];
    const getCustomAttachments = jest.fn().mockReturnValue(expected);
    class CustomAdapter extends BasePlatformAdapter {
        platformName = 'custom';
        isVoice = false;
        isPlatformOnQuery = (): boolean => true;
        setQueryData = (): boolean => true;
        getContent = (): string => '';
        getAttachments = getCustomAttachments;
    }
    new CustomAdapter().init(ctx);

    expect(controller.api).toBeNull();
    expect(getAttachments(controller)).toBe(expected);
    expect(getCustomAttachments).toHaveBeenCalledWith(controller);
});

describe('downloadAttachmentFile', () => {
    it.each([{ maxBytes: Infinity }, { timeoutMs: 1.5 }, { timeoutMs: 2 ** 31 }])(
        'отклоняет недопустимые ограничения %j без HTTP-запроса',
        async (options) => {
            const { ctx } = makeController('custom', {});
            const httpClient = jest.fn();
            ctx.attachmentHttpClient = httpClient;

            await expect(
                downloadAttachmentFile(ctx, 'https://cdn.example/file', options),
            ).resolves.toBeNull();
            expect(httpClient).not.toHaveBeenCalled();
        },
    );

    it('не передаёт URL из ошибки HTTP-клиента в логгер', async () => {
        const { ctx } = makeController('custom', {});
        const url = 'https://cdn.example/file?signature=private-value';
        const warn = jest.fn();
        ctx.setLogger({ warn });
        ctx.attachmentHttpClient = jest.fn().mockRejectedValue(new Error(`Cannot fetch ${url}`));

        await expect(downloadAttachmentFile(ctx, url)).resolves.toBeNull();
        expect(warn).toHaveBeenCalled();
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private-value');
    });
});

describe('downloadAttachmentFile: приватные хосты (SSRF)', () => {
    it.each([
        'http://169.254.169.254/latest/meta-data/',
        'http://10.1.2.3/file',
        'http://127.0.0.1/file',
        'http://192.168.1.1/file',
        'http://172.16.0.9/file',
        'http://100.64.0.1/file',
        'http://192.0.0.170/file',
        'http://0177.0.0.1/file',
        'http://localhost/file',
        'http://service.internal/file',
        'http://[::1]/file',
        'http://[fd00::1]/file',
        'http://[::ffff:169.254.169.254]/file',
        'http://[64:ff9b::a9fe:a9fe]/file',
        'http://[64:ff9b::7f00:1]/file',
        'http://[::7f00:1]/file',
        'http://[::ffff:0:7f00:1]/file',
        'http://[ff02::1]/file',
        'http://[2001:db8::1]/file',
        'http://[2002:a9fe:a9fe::1]/file',
        'http://[64:ff9b:1::1]/file',
    ])('запрещает загрузку с приватного адреса %s без HTTP-запроса', async (url) => {
        const { ctx } = makeController('custom', {});
        const warn = jest.fn();
        ctx.setLogger({ warn });
        const httpClient = jest.fn();
        ctx.attachmentHttpClient = httpClient;

        await expect(downloadAttachmentFile(ctx, url)).resolves.toBeNull();
        expect(httpClient).not.toHaveBeenCalled();
        expect(JSON.stringify(warn.mock.calls)).toContain('allowPrivateHosts');
    });

    it.each([
        'http://8.8.8.8/file',
        'https://cdn.example/file',
        'http://[2606:4700::1111]/file',
        'http://[64:ff9b::808:808]/file',
    ])('публичный хост %s загружается как раньше', async (url) => {
        const { ctx } = makeController('custom', {});
        const httpClient = jest.fn().mockResolvedValue(binaryResponse(4));
        ctx.attachmentHttpClient = httpClient;

        const downloaded = await downloadAttachmentFile(ctx, url);
        expect(downloaded).toBeInstanceOf(Buffer);
        expect(downloaded?.byteLength).toBe(4);
        expect(httpClient).toHaveBeenCalledTimes(1);
    });

    it('allowPrivateHosts: true разрешает внутренний сервис', async () => {
        const { ctx } = makeController('custom', {});
        const httpClient = jest.fn().mockResolvedValue(binaryResponse(4));
        ctx.httpClient = httpClient;

        const downloaded = await downloadAttachmentFile(ctx, 'http://127.0.0.1:9300/file', {
            allowPrivateHosts: true,
        });
        expect(downloaded).toBeInstanceOf(Buffer);
        expect(downloaded?.byteLength).toBe(4);
        expect(httpClient).toHaveBeenCalledTimes(1);
    });
});

describe('публичный makeAttachment и парсеры полей payload', () => {
    it('makeAttachment собирает дескриптор и не зовёт loader заранее', async () => {
        const loader = jest.fn().mockResolvedValue(Buffer.from('file'));
        const attachment = makeAttachment(
            'custom',
            {
                kind: 'document',
                mimeType: 'application/pdf',
                fileName: 'report.pdf',
                fileSize: 4,
                url: 'https://cdn.example/report.pdf',
                native: { id: 1 },
            },
            loader,
        );

        expect(attachment).toMatchObject({
            kind: 'document',
            platform: 'custom',
            mimeType: 'application/pdf',
            fileName: 'report.pdf',
            fileSize: 4,
            url: 'https://cdn.example/report.pdf',
            native: { id: 1 },
        });
        expect(loader).not.toHaveBeenCalled();
        await expect(attachment.download({ maxBytes: 10 })).resolves.toEqual(Buffer.from('file'));
        expect(loader).toHaveBeenCalledWith({ maxBytes: 10 });
    });

    it('без loader download() возвращает null', async () => {
        const attachment = makeAttachment('custom', { kind: 'video', native: null }, null);
        await expect(attachment.download()).resolves.toBeNull();
    });

    it('asString/asNumber отсекают пустые и нечисловые значения', () => {
        expect(asString('id')).toBe('id');
        expect(asString('')).toBeNull();
        expect(asString(1)).toBeNull();
        expect(asNumber(4)).toBe(4);
        expect(asNumber(Number.NaN)).toBeNull();
        expect(asNumber(Number.POSITIVE_INFINITY)).toBeNull();
        expect(asNumber('4')).toBeNull();
    });
});
