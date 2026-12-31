/**
 * Исходящие документы через общий API — `sendDocument(ctx, file)`.
 *
 * Проверяются критерии готовности: один и тот же вызов работает на Telegram,
 * VK и MAX, повторная отправка берёт токен из кэша `DocumentTokens` вместо
 * новой загрузки, Viber принимает только публичный URL с размером, голосовые
 * платформы и фасады без возможности получают явный `BotUnsupportedError`.
 */
global.fetch = jest.fn();

import { BaseBotController, Bot, BotController, BotUnsupportedError } from '../../src';
import type { IControllerApi, ITokenPlatform } from '../../src';
import type { TOutgoingDocument } from '../../src/plugins';
import { FileAdapter, makePlatformApi, sendDocument } from '../../src/plugins';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const noopLogger = {
    log: (): void => {},
    error: (): void => {},
    warn: (): void => {},
};

/** Содержимое «отчёта» — размер ниже предела загрузки. */
const PDF = Buffer.from('%PDF-1.4 test report');

/** JSON-ответ платформы для мок-клиента. */
const jsonResponse = (data: unknown): Response =>
    new Response(JSON.stringify(data), { status: 200 });

/** Тело мок-запроса как JSON-объект. */
function bodyAsJson(init: RequestInit | undefined): Record<string, unknown> {
    return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

/** Ответ Telegram `sendDocument` с file_id загруженного файла. */
function telegramDocument(fileId: string): Response {
    return jsonResponse({ ok: true, result: { message_id: 1, document: { file_id: fileId } } });
}

/** Telegram отклонил ранее выданный file_id. */
function invalidTelegramDocument(): Response {
    return new Response(
        '{"ok":false,"error_code":400,"description":"Bad Request: wrong file identifier/HTTP URL specified"}',
        { status: 400 },
    );
}

/** Ответ VK `messages.send`. */
function vkMessage(id: number): Response {
    return jsonResponse({ response: id });
}

describe('sendDocument: исходящие документы', () => {
    let bot: Bot | null = null;
    let dir = '';

    afterEach(async () => {
        await bot?.close();
        bot = null;
        if (dir) {
            await removeTestDir(dir);
            dir = '';
        }
        (global.fetch as jest.Mock).mockReset();
    });

    /** Бот с FileAdapter: кэш токенов документов работает как в проде. */
    function makeController(
        platform: string,
        tokens: ITokenPlatform,
        userId: string | number | null = 42,
    ): BotController {
        dir = createTestDir('senddoc');
        bot = new Bot();
        bot.setLogger(noopLogger);
        bot.setAppConfig({ json: dir });
        bot.use(new FileAdapter());
        const appContext = bot.getAppContext();
        appContext.setAppConfig({ tokens });
        const controller = new BaseBotController(appContext);
        controller.appType = platform;
        controller.userId = userId;
        controller.setApiFactory(makePlatformApi);
        return controller;
    }

    describe('Telegram', () => {
        const tokens: ITokenPlatform = { telegram: { token: 'tg-token' } };

        it('buffer уходит multipart-загрузкой с подписью и chat_id', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(telegramDocument('file-id-1'));
            const controller = makeController('telegram', tokens);

            await expect(
                sendDocument(controller, { buffer: PDF, filename: 'report.pdf', caption: 'отчёт' }),
            ).resolves.toBe(true);

            const [url, init] = (global.fetch as jest.Mock).mock.calls[0] as [string, RequestInit];
            expect(String(url)).toContain('/sendDocument');
            const body = init.body as FormData;
            expect(body).toBeInstanceOf(FormData);
            expect(body.get('caption')).toBe('отчёт');
            expect(body.get('chat_id')).toBe('42');
            const uploaded = body.get('document');
            expect(uploaded).toBeInstanceOf(File);
            expect((uploaded as File).name).toBe('report.pdf');
        });

        it('повторная отправка берёт file_id из кэша — файл не загружается', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(telegramDocument('file-id-1'));
            const controller = makeController('telegram', tokens);
            await sendDocument(controller, { buffer: PDF, filename: 'report.pdf' });
            expect(global.fetch).toHaveBeenCalledTimes(1);

            (global.fetch as jest.Mock).mockResolvedValueOnce(telegramDocument('file-id-2'));
            await sendDocument(controller, { buffer: PDF, filename: 'report.pdf' });

            const calls = (global.fetch as jest.Mock).mock.calls as [string, RequestInit][];
            expect(calls).toHaveLength(2);
            // Вложение уже на сервере Telegram: второй запрос — JSON с file_id.
            expect(calls[1]?.[1]?.body).not.toBeInstanceOf(FormData);
            expect(bodyAsJson(calls[1]?.[1]).document).toBe('file-id-1');
        });

        it('просроченный токен кэша не используется — файл загружается заново', async () => {
            jest.useFakeTimers();
            try {
                jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
                (global.fetch as jest.Mock).mockResolvedValueOnce(telegramDocument('file-id-old'));
                const controller = makeController('telegram', tokens);
                await sendDocument(controller, { buffer: PDF, filename: 'report.pdf' });

                jest.setSystemTime(Date.now() + 30 * 24 * 60 * 60 * 1000 + 1000);
                (global.fetch as jest.Mock).mockResolvedValueOnce(telegramDocument('file-id-new'));
                await expect(
                    sendDocument(controller, { buffer: PDF, filename: 'report.pdf' }),
                ).resolves.toBe(true);

                const calls = (global.fetch as jest.Mock).mock.calls as [string, RequestInit][];
                expect(calls).toHaveLength(2);
                expect(calls[1]?.[1]?.body).toBeInstanceOf(FormData);
            } finally {
                jest.useRealTimers();
            }
        });

        it.each([
            [
                '429',
                (): Promise<Response> =>
                    Promise.resolve(
                        new Response('{"ok":false,"error_code":429}', {
                            status: 429,
                            headers: { 'Retry-After': '60' },
                        }),
                    ),
            ],
            [
                'ECONNRESET',
                (): Promise<Response> =>
                    Promise.reject(
                        new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
                    ),
            ],
            [
                '5xx',
                (): Promise<Response> =>
                    Promise.resolve(new Response('Bad Gateway', { status: 502 })),
            ],
            [
                '400 с ошибкой получателя',
                (): Promise<Response> =>
                    Promise.resolve(
                        new Response('{"ok":false,"description":"Bad Request: chat not found"}', {
                            status: 400,
                        }),
                    ),
            ],
        ])('сохраняет file_id и не загружает документ повторно при %s', async (_error, fail) => {
            const controller = makeController('telegram', tokens);
            const source = { buffer: PDF, filename: 'report.pdf' };
            const fetchMock = global.fetch as jest.Mock;
            fetchMock.mockResolvedValueOnce(telegramDocument('file-id-1'));
            await expect(sendDocument(controller, source)).resolves.toBe(true);

            fetchMock.mockImplementationOnce(fail);
            await expect(sendDocument(controller, source)).resolves.toBe(false);
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(bodyAsJson(fetchMock.mock.calls[1]?.[1]).document).toBe('file-id-1');

            fetchMock.mockResolvedValueOnce(telegramDocument('file-id-1'));
            await expect(sendDocument(controller, source)).resolves.toBe(true);
            expect(fetchMock).toHaveBeenCalledTimes(3);
            expect(bodyAsJson(fetchMock.mock.calls[2]?.[1]).document).toBe('file-id-1');
        });

        it('отклонённый сохранённый токен удаляется, файл загружается заново', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(telegramDocument('file-id-old'));
            const controller = makeController('telegram', tokens);
            await sendDocument(controller, { buffer: PDF, filename: 'report.pdf' });

            (global.fetch as jest.Mock)
                .mockResolvedValueOnce(invalidTelegramDocument())
                .mockResolvedValueOnce(telegramDocument('file-id-new'));
            await expect(
                sendDocument(controller, { buffer: PDF, filename: 'report.pdf' }),
            ).resolves.toBe(true);

            const calls = (global.fetch as jest.Mock).mock.calls as [string, RequestInit][];
            expect(calls).toHaveLength(3);
            // Вторая попытка — мёртвый file_id из кэша.
            expect(bodyAsJson(calls[1]?.[1]).document).toBe('file-id-old');
            // Платформа отклонила токен: запись удалена, файл загружен заново.
            expect(calls[2]?.[1]?.body).toBeInstanceOf(FormData);

            // Новый токен сохранён: следующая отправка снова идёт без загрузки.
            (global.fetch as jest.Mock).mockResolvedValueOnce(telegramDocument('file-id-new'));
            await sendDocument(controller, { buffer: PDF, filename: 'report.pdf' });
            const last = (global.fetch as jest.Mock).mock.calls.at(-1) as [string, RequestInit];
            expect(bodyAsJson(last[1]).document).toBe('file-id-new');
        });

        it.each([
            ['новый file_id', 'file-id-new'],
            ['прежний file_id с обновлённым сроком', 'file-id-old'],
        ])('поздний отказ сохраняет %s после параллельной загрузки', async (_case, refreshedId) => {
            const controller = makeController('telegram', tokens);
            const source = { buffer: PDF, filename: 'report.pdf' };
            const fetchMock = global.fetch as jest.Mock;
            const now = Date.now();
            const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
            try {
                fetchMock.mockResolvedValueOnce(telegramDocument('file-id-old'));
                await expect(sendDocument(controller, source)).resolves.toBe(true);

                let reportStart!: () => void;
                let releaseRejectedSend!: () => void;
                const cachedSendStarted = new Promise<void>((resolve) => {
                    reportStart = resolve;
                });
                const responseGate = new Promise<void>((resolve) => {
                    releaseRejectedSend = resolve;
                });
                fetchMock.mockImplementationOnce(async (): Promise<Response> => {
                    reportStart();
                    await responseGate;
                    return invalidTelegramDocument();
                });
                const delayed = sendDocument(controller, source);
                try {
                    await Promise.race([cachedSendStarted, delayed]);
                    expect(bodyAsJson(fetchMock.mock.calls[1]?.[1]).document).toBe('file-id-old');
                    clock.mockReturnValue(now + 1000);
                    fetchMock
                        .mockResolvedValueOnce(invalidTelegramDocument())
                        .mockResolvedValueOnce(telegramDocument(refreshedId));
                    await expect(sendDocument(controller, source)).resolves.toBe(true);

                    fetchMock.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));
                    releaseRejectedSend();
                    await expect(delayed).resolves.toBe(false);

                    fetchMock.mockResolvedValueOnce(telegramDocument(refreshedId));
                    await expect(sendDocument(controller, source)).resolves.toBe(true);
                    const calls = fetchMock.mock.calls as [string, RequestInit][];
                    expect(calls).toHaveLength(6);
                    expect(calls[3]?.[1].body).toBeInstanceOf(FormData);
                    expect(calls[4]?.[1].body).toBeInstanceOf(FormData);
                    expect(calls[5]?.[1].body).not.toBeInstanceOf(FormData);
                    expect(bodyAsJson(calls[5]?.[1]).document).toBe(refreshedId);
                } finally {
                    releaseRejectedSend();
                    await delayed;
                }
            } finally {
                clock.mockRestore();
            }
        });

        it('cache: false отключает кэш и загружает файл заново', async () => {
            (global.fetch as jest.Mock).mockImplementation(async () =>
                telegramDocument('file-id-x'),
            );
            const controller = makeController('telegram', tokens);

            await sendDocument(controller, { buffer: PDF, filename: 'report.pdf', cache: false });
            await sendDocument(controller, { buffer: PDF, filename: 'report.pdf', cache: false });

            const calls = (global.fetch as jest.Mock).mock.calls as [string, RequestInit][];
            expect(calls).toHaveLength(2);
            for (const [, init] of calls) {
                expect(init.body).toBeInstanceOf(FormData);
            }
        });

        it('локальный путь читается с диска, имя по умолчанию — basename', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(telegramDocument('file-id-path'));
            const controller = makeController('telegram', tokens);

            await expect(sendDocument(controller, { path: __filename })).resolves.toBe(true);

            const [, init] = (global.fetch as jest.Mock).mock.calls[0] as [string, RequestInit];
            const uploaded = (init.body as FormData).get('document');
            expect((uploaded as File).name).toBe('sendDocument.test.ts');
        });

        it('URL скачивается один раз, размер проверяется по size', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(telegramDocument('file-id-url'));
            const download = jest
                .fn()
                .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
            const controller = makeController('telegram', tokens);
            controller.appContext.attachmentHttpClient = download;

            await expect(
                sendDocument(controller, { url: 'https://cdn.example/report.pdf', size: 3 }),
            ).resolves.toBe(true);

            expect(download).toHaveBeenCalledTimes(1);
            expect(download).toHaveBeenCalledWith(
                'https://cdn.example/report.pdf',
                expect.objectContaining({ redirect: 'error' }),
            );
            const calls = (global.fetch as jest.Mock).mock.calls as [string, RequestInit][];
            expect(calls).toHaveLength(1);
            const uploaded = (calls[0]?.[1]?.body as FormData).get('document');
            expect((uploaded as File).name).toBe('report.pdf');
            expect((uploaded as File).size).toBe(3);
        });

        it('URL с размером больше заявленного — false без отправки', async () => {
            const download = jest
                .fn()
                .mockResolvedValueOnce(
                    new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200 }),
                );
            const controller = makeController('telegram', tokens);
            controller.appContext.attachmentHttpClient = download;

            await expect(
                sendDocument(controller, { url: 'https://cdn.example/report.pdf', size: 3 }),
            ).resolves.toBe(false);

            expect(download).toHaveBeenCalledTimes(1);
            expect(global.fetch).not.toHaveBeenCalled();
        });

        it('URL с приватного хоста по умолчанию не скачивается', async () => {
            const controller = makeController('telegram', tokens);
            const warn = jest.fn();
            bot?.getAppContext().setLogger({ warn });

            await expect(
                sendDocument(controller, { url: 'http://127.0.0.1/report.pdf', size: 3 }),
            ).resolves.toBe(false);

            expect(global.fetch).not.toHaveBeenCalled();
            expect(JSON.stringify(warn.mock.calls)).toContain('allowPrivateHosts');
        });

        it('allowPrivateHosts: true разрешает файл с внутреннего сервера', async () => {
            (global.fetch as jest.Mock)
                .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
                .mockResolvedValueOnce(telegramDocument('file-id-private'));
            const controller = makeController('telegram', tokens);

            await expect(
                sendDocument(controller, {
                    url: 'http://127.0.0.1/report.pdf',
                    size: 3,
                    allowPrivateHosts: true,
                }),
            ).resolves.toBe(true);

            expect(global.fetch).toHaveBeenCalledTimes(2);
        });

        it.each<[string, TOutgoingDocument]>([
            ['пустой buffer', { buffer: Buffer.alloc(0), filename: 'a.pdf' }],
            ['путь с разделителем в имени', { buffer: PDF, filename: '../a.pdf' }],
            ['URL без фактического размера', { url: 'https://cdn.example/a.pdf', size: 0 }],
            ['каталог вместо файла', { path: __dirname }],
        ])('%s — false и предупреждение без запроса', async (_name, file) => {
            const controller = makeController('telegram', tokens);
            const warn = jest.fn();
            bot?.getAppContext().setLogger({ warn });

            await expect(sendDocument(controller, file)).resolves.toBe(false);

            expect(global.fetch).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalled();
        });

        it('без токена платформы — false без запроса', async () => {
            const controller = makeController('telegram', { telegram: {} });
            await expect(
                sendDocument(controller, { buffer: PDF, filename: 'report.pdf' }),
            ).resolves.toBe(false);
            expect(global.fetch).not.toHaveBeenCalled();
        });

        it('без получателя — false и предупреждение', async () => {
            const controller = makeController('telegram', tokens, null);
            const warn = jest.fn();
            bot?.getAppContext().setLogger({ warn });

            await expect(
                sendDocument(controller, { buffer: PDF, filename: 'report.pdf' }),
            ).resolves.toBe(false);

            expect(global.fetch).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalled();
        });
    });

    describe('VK', () => {
        const tokens: ITokenPlatform = { vk: { token: 'vk-token' } };

        /** Четыре шага VK: upload server → upload → docs.save → messages.send. */
        function mockVkUpload(): void {
            (global.fetch as jest.Mock)
                .mockResolvedValueOnce(
                    jsonResponse({ response: { upload_url: 'https://vk-upload.example/u' } }),
                )
                .mockResolvedValueOnce(jsonResponse({ file: 'file-key' }))
                .mockResolvedValueOnce(
                    jsonResponse({ response: { type: 'doc', doc: { id: 10, owner_id: 5 } } }),
                )
                .mockResolvedValueOnce(vkMessage(123));
        }

        it('buffer загружается через docs и уходит вложением doc5_10', async () => {
            mockVkUpload();
            const controller = makeController('vk', tokens);

            await expect(
                sendDocument(controller, { buffer: PDF, filename: 'report.pdf', caption: 'отчёт' }),
            ).resolves.toBe(true);

            const calls = (global.fetch as jest.Mock).mock.calls as [string, RequestInit][];
            expect(calls).toHaveLength(4);
            const upload = calls[1]?.[1]?.body as FormData;
            expect(upload).toBeInstanceOf(FormData);
            expect(upload.get('file')).toBeInstanceOf(File);
            const message = String(calls[3]?.[1]?.body);
            expect(message).toContain('attachment=doc5_10');
            expect(message).toContain(encodeURIComponent('отчёт').slice(0, 6));
        });

        it('повторная отправка использует кэшированное вложение без загрузки', async () => {
            mockVkUpload();
            const controller = makeController('vk', tokens);
            await sendDocument(controller, { buffer: PDF, filename: 'report.pdf' });
            expect(global.fetch).toHaveBeenCalledTimes(4);

            (global.fetch as jest.Mock).mockResolvedValueOnce(vkMessage(124));
            await sendDocument(controller, { buffer: PDF, filename: 'report.pdf' });

            const calls = (global.fetch as jest.Mock).mock.calls as [string, RequestInit][];
            expect(calls).toHaveLength(5);
            const last = String(calls[4]?.[1]?.body);
            expect(last).toContain('attachment=doc5_10');
        });

        it.each([
            ['HTTP 502', (): Response => new Response('Bad Gateway', { status: 502 })],
            ['HTTP 408', (): Response => new Response('Request Timeout', { status: 408 })],
            ['HTTP 409', (): Response => new Response('Conflict', { status: 409 })],
            [
                'VK 10',
                (): Response =>
                    jsonResponse({ error: { error_code: 10, error_msg: 'Internal server error' } }),
            ],
            [
                'VK 32',
                (): Response => jsonResponse({ error: { error_code: 32, error_msg: 'Need wait' } }),
            ],
            [
                'VK 36',
                (): Response =>
                    jsonResponse({
                        error: {
                            error_code: 36,
                            error_msg: 'Method execution was interrupted due to timeout',
                        },
                    }),
            ],
            [
                'VK 100 с ошибкой получателя',
                (): Response =>
                    jsonResponse({
                        error: { error_code: 100, error_msg: 'Invalid peer_id' },
                    }),
            ],
        ])('оставляет вложение в кэше при %s', async (_error, fail) => {
            mockVkUpload();
            const controller = makeController('vk', tokens);
            const source = { buffer: PDF, filename: 'report.pdf' };
            const fetchMock = global.fetch as jest.Mock;
            await expect(sendDocument(controller, source)).resolves.toBe(true);

            fetchMock.mockResolvedValueOnce(fail());
            await expect(sendDocument(controller, source)).resolves.toBe(false);
            expect(fetchMock).toHaveBeenCalledTimes(5);

            fetchMock.mockResolvedValueOnce(vkMessage(124));
            await expect(sendDocument(controller, source)).resolves.toBe(true);
            expect(fetchMock).toHaveBeenCalledTimes(6);
            expect(String(fetchMock.mock.calls[5]?.[1]?.body)).toContain('attachment=doc5_10');
        });

        it('перезагружает файл при явном отказе API по кэшированному вложению', async () => {
            mockVkUpload();
            const controller = makeController('vk', tokens);
            const source = { buffer: PDF, filename: 'report.pdf' };
            const fetchMock = global.fetch as jest.Mock;
            await expect(sendDocument(controller, source)).resolves.toBe(true);
            expect(fetchMock).toHaveBeenCalledTimes(4);

            fetchMock.mockResolvedValueOnce(
                jsonResponse({
                    error: {
                        error_code: 100,
                        error_msg:
                            'One of the parameters specified was missing or invalid: attachment not found',
                    },
                }),
            );
            fetchMock
                .mockResolvedValueOnce(
                    jsonResponse({ response: { upload_url: 'https://vk-upload.example/u' } }),
                )
                .mockResolvedValueOnce(jsonResponse({ file: 'file-key-new' }))
                .mockResolvedValueOnce(
                    jsonResponse({ response: { type: 'doc', doc: { id: 11, owner_id: 5 } } }),
                )
                .mockResolvedValueOnce(vkMessage(125));

            await expect(sendDocument(controller, source)).resolves.toBe(true);
            expect(fetchMock).toHaveBeenCalledTimes(9);
            expect(String(fetchMock.mock.calls[8]?.[1]?.body)).toContain('attachment=doc5_11');

            fetchMock.mockResolvedValueOnce(vkMessage(126));
            await expect(sendDocument(controller, source)).resolves.toBe(true);
            expect(String(fetchMock.mock.calls[9]?.[1]?.body)).toContain('attachment=doc5_11');
        });
    });

    describe('MAX', () => {
        const tokens: ITokenPlatform = { max_app: { token: 'max-token' } };

        /** Три шага MAX: POST /uploads → upload → messages. */
        function mockMaxUpload(): void {
            (global.fetch as jest.Mock)
                .mockResolvedValueOnce(jsonResponse({ url: 'https://max-upload.example/u' }))
                .mockResolvedValueOnce(
                    new Response(JSON.stringify({ token: 'max-file-token' }), { status: 200 }),
                )
                .mockResolvedValueOnce(jsonResponse({ body: {} }));
        }

        it.each([
            ['HTTP 502', (): Response => new Response('Bad Gateway', { status: 502 })],
            ['HTTP 429', (): Response => new Response('Too Many Requests', { status: 429 })],
            ['HTTP 408', (): Response => new Response('Request Timeout', { status: 408 })],
            ['HTTP 409', (): Response => new Response('Conflict', { status: 409 })],
            ['HTTP 415', (): Response => new Response('Unsupported Media Type', { status: 415 })],
            [
                'HTTP 400 без признаков ошибки токена',
                (): Response => new Response('Bad Request', { status: 400 }),
            ],
        ])('оставляет токен в кэше при %s', async (_error, fail) => {
            mockMaxUpload();
            const controller = makeController('max_app', tokens, 4301);
            const source = { buffer: PDF, filename: 'report.pdf' };
            const fetchMock = global.fetch as jest.Mock;
            await expect(sendDocument(controller, source)).resolves.toBe(true);

            fetchMock.mockResolvedValueOnce(fail());
            await expect(sendDocument(controller, source)).resolves.toBe(false);
            expect(fetchMock).toHaveBeenCalledTimes(4);

            fetchMock.mockResolvedValueOnce(jsonResponse({ body: {} }));
            await expect(sendDocument(controller, source)).resolves.toBe(true);
            expect(fetchMock).toHaveBeenCalledTimes(5);
            expect(bodyAsJson(fetchMock.mock.calls[4]?.[1]).attachments).toEqual([
                { type: 'file', payload: { token: 'max-file-token' } },
            ]);
        });

        it('перезагружает файл при явном отказе API по кэшированному токену', async () => {
            mockMaxUpload();
            const controller = makeController('max_app', tokens, 4303);
            const source = { buffer: PDF, filename: 'report.pdf' };
            const fetchMock = global.fetch as jest.Mock;
            await expect(sendDocument(controller, source)).resolves.toBe(true);
            expect(fetchMock).toHaveBeenCalledTimes(3);

            fetchMock.mockResolvedValueOnce(
                new Response('{"code":"attachment.not.found","message":"Attachment not found"}', {
                    status: 400,
                }),
            );
            fetchMock
                .mockResolvedValueOnce(jsonResponse({ url: 'https://max-upload.example/u' }))
                .mockResolvedValueOnce(
                    new Response(JSON.stringify({ token: 'max-file-token-new' }), { status: 200 }),
                )
                .mockResolvedValueOnce(jsonResponse({ body: {} }));

            await expect(sendDocument(controller, source)).resolves.toBe(true);
            expect(fetchMock).toHaveBeenCalledTimes(7);
            const calls = fetchMock.mock.calls as [string, RequestInit][];
            const message = bodyAsJson(calls[6]?.[1]) as {
                attachments: { payload: { token: string } }[];
            };
            expect(message.attachments[0]?.payload.token).toBe('max-file-token-new');

            fetchMock.mockResolvedValueOnce(jsonResponse({ body: {} }));
            await expect(sendDocument(controller, source)).resolves.toBe(true);
            const cachedMessage = bodyAsJson(fetchMock.mock.calls[7]?.[1]) as {
                attachments: { payload: { token: string } }[];
            };
            expect(cachedMessage.attachments[0]?.payload.token).toBe('max-file-token-new');
        });

        it('buffer уходит файловым вложением с подписью', async () => {
            mockMaxUpload();
            const controller = makeController('max_app', tokens, 4301);

            await expect(
                sendDocument(controller, { buffer: PDF, filename: 'report.pdf', caption: 'отчёт' }),
            ).resolves.toBe(true);

            const calls = (global.fetch as jest.Mock).mock.calls as [string, RequestInit][];
            expect(calls).toHaveLength(3);
            expect((calls[1]?.[1]?.body as FormData).get('data')).toBeInstanceOf(File);
            const message = bodyAsJson(calls[2]?.[1]) as {
                attachments: { type: string; payload: { token: string } }[];
                text: string;
            };
            expect(message.attachments[0]?.type).toBe('file');
            expect(message.attachments[0]?.payload.token).toBe('max-file-token');
            expect(message.text).toBe('отчёт');
        });

        it('повторная отправка использует кэшированный token', async () => {
            mockMaxUpload();
            const controller = makeController('max_app', tokens, 4302);
            await sendDocument(controller, { buffer: PDF, filename: 'report.pdf' });
            expect(global.fetch).toHaveBeenCalledTimes(3);

            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({ body: {} }));
            await sendDocument(controller, { buffer: PDF, filename: 'report.pdf' });

            const calls = (global.fetch as jest.Mock).mock.calls as [string, RequestInit][];
            expect(calls).toHaveLength(4);
            const message = bodyAsJson(calls[3]?.[1]) as {
                attachments: { payload: { token: string } }[];
            };
            expect(message.attachments[0]?.payload.token).toBe('max-file-token');
        });
    });

    describe('Viber', () => {
        const tokens: ITokenPlatform = {
            viber: { token: 'viber-token', sender: 'Test Bot' },
        };

        it('отправляет публичный URL с размером, именем и подписью', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({ status: 0 }));
            const controller = makeController('viber', tokens);

            await expect(
                sendDocument(controller, {
                    url: 'https://cdn.example/report.pdf',
                    size: 2048,
                    filename: 'report.pdf',
                    caption: 'отчёт',
                }),
            ).resolves.toBe(true);

            const [, init] = (global.fetch as jest.Mock).mock.calls[0] as [string, RequestInit];
            const body = bodyAsJson(init);
            expect(body).toMatchObject({
                receiver: '42',
                type: 'file',
                media: 'https://cdn.example/report.pdf',
                size: 2048,
                file_name: 'report.pdf',
                text: 'отчёт',
            });
        });

        it('локальный путь и buffer — явный BotUnsupportedError', async () => {
            const controller = makeController('viber', tokens);

            await expect(
                sendDocument(controller, { buffer: PDF, filename: 'report.pdf' }),
            ).rejects.toBeInstanceOf(BotUnsupportedError);
            await expect(sendDocument(controller, { path: __filename })).rejects.toBeInstanceOf(
                BotUnsupportedError,
            );
            expect(global.fetch).not.toHaveBeenCalled();
        });

        it('URL с недопустимым размером — false и предупреждение', async () => {
            const controller = makeController('viber', tokens);
            const warn = jest.fn();
            bot?.getAppContext().setLogger({ warn });

            await expect(
                sendDocument(controller, { url: 'https://cdn.example/a.pdf', size: 0 }),
            ).resolves.toBe(false);

            expect(global.fetch).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalled();
        });
    });

    describe('неподдерживающие платформы', () => {
        it.each(['alisa', 'marusia', 'smart_app', 'my_custom_platform'] as const)(
            '%s — BotUnsupportedError',
            async (platform) => {
                const controller = makeController(platform, {});

                await expect(
                    sendDocument(controller, { buffer: PDF, filename: 'report.pdf' }),
                ).rejects.toBeInstanceOf(BotUnsupportedError);
                expect(global.fetch).not.toHaveBeenCalled();
            },
        );

        it('фасад без sendOutgoingDocument — BotUnsupportedError', async () => {
            const facade: IControllerApi = {
                sendPhoto: async (): Promise<Record<string, unknown> | null> => null,
                sendDocument: async (): Promise<Record<string, unknown> | null> => null,
                sendAudio: async (): Promise<Record<string, unknown> | null> => null,
                sendVideo: async (): Promise<Record<string, unknown> | null> => null,
                answerCallback: async (): Promise<Record<string, unknown> | null> => null,
                can: (): boolean => false,
            };
            const controller = makeController('telegram', { telegram: { token: 'tg-token' } });
            controller.setApiFactory(() => facade);

            await expect(
                sendDocument(controller, { buffer: PDF, filename: 'report.pdf' }),
            ).rejects.toBeInstanceOf(BotUnsupportedError);
            expect(global.fetch).not.toHaveBeenCalled();
        });
    });
});
