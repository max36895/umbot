global.fetch = jest.fn();

jest.mock('../../src/utils/standard/util', () => ({
    ...jest.requireActual('../../src/utils/standard/util'),
    isFile: jest.fn().mockReturnValue(true),
    fread: jest.fn().mockReturnValue({ success: true, data: new Uint8Array([1, 2, 3]) }),
}));
jest.mock('fs', () => ({
    ...jest.requireActual('fs'),
    readFileSync: jest.fn().mockReturnValue({ data: new Uint8Array([1, 2, 3]) }),
}));
jest.mock('fs/promises', () => ({
    ...jest.requireActual('fs/promises'),
    readFile: jest.fn().mockReturnValue({ data: new Uint8Array([1, 2, 3]) }),
}));

import { AppContext } from '../../src';
import { TelegramRequest } from '../../src/plugins';

const appContext = new AppContext();
appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });

describe('TelegramRequest', () => {
    let telegram: TelegramRequest;

    beforeEach(() => {
        appContext.appConfig.tokens.telegram = {
            token: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
        };
        telegram = new TelegramRequest(appContext);
        (global.fetch as jest.Mock).mockReset();
        appContext.logError = jest.fn(); // для проверки логирования
    });

    it('убирает разметку при обрезке подписи, исходные параметры остаются прежними', async () => {
        const params = { caption: '<b>' + 'a'.repeat(1100) + '</b>', parse_mode: 'HTML' as const };
        const url = 'https://example.com/media';
        const mock = global.fetch as jest.Mock;
        const sends: Array<() => Promise<unknown>> = [
            (): Promise<unknown> => telegram.sendPhoto(1, url, params.caption, params),
            (): Promise<unknown> => telegram.sendDocument(1, url, params),
            (): Promise<unknown> => telegram.sendVideo(1, url, params),
            (): Promise<unknown> => telegram.sendAudio(1, url, params),
        ];
        for (const send of sends) {
            mock.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
            await send();
            const body = JSON.parse(mock.mock.calls.at(-1)[1].body);
            expect(body.caption).toHaveLength(1024);
            expect(body.caption).not.toContain('<b>');
            expect(body.parse_mode).toBeUndefined();
        }
        expect(params.parse_mode).toBe('HTML');
    });

    it('отказ без токена не оставляет вложения, ok=false даёт ошибку API', async () => {
        telegram.token = null;
        await telegram.sendPhoto(1, 'https://example.com/p.jpg');
        telegram.initToken('test');
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: false, error_code: 403 }),
        });
        expect(await telegram.call('getMe')).toBeNull();
        expect((global.fetch as jest.Mock).mock.calls[0][1].body).toBeUndefined();
        expect(telegram.getPlatformError()?.platform).toBe('telegram');
    });

    it('повторяет HTTP 429 с одним Retry-After', async () => {
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce(
                new Response('busy', { status: 429, headers: { 'Retry-After': '0' } }),
            )
            .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
        expect(await telegram.call('getMe')).toEqual({ ok: true });
        expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('без плагина оставляет отказ 429, если Retry-After не помещается в срок вызова', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        try {
            (global.fetch as jest.Mock).mockImplementationOnce(
                () =>
                    new Promise<Response>((resolve) => {
                        setTimeout(
                            () =>
                                resolve(
                                    new Response('busy', {
                                        status: 429,
                                        headers: { 'Retry-After': '5' },
                                    }),
                                ),
                            1000,
                        );
                    }),
            );
            const pending = telegram.call('sendMessage', 42, { text: 'тест' });
            await jest.advanceTimersByTimeAsync(1000);
            const result = await Promise.race([pending, Promise.resolve('ещё выполняется')]);
            expect(result).toBeNull();
            expect(global.fetch).toHaveBeenCalledTimes(1);
            expect(telegram.getPlatformError()?.retryAfterMs).toBe(5000);
        } finally {
            jest.useRealTimers();
        }
    });

    // === Базовая отправка сообщения ===
    it('should send text message', async () => {
        const mockResponse = { ok: true, result: { message_id: 123 } };
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => mockResponse,
        });

        const result = await telegram.sendMessage(12345, 'Hello');

        expect(result).toEqual(mockResponse);
        expect(global.fetch).toHaveBeenCalledWith(
            expect.stringContaining('sendMessage'),
            expect.objectContaining({
                body: expect.stringContaining('"chat_id":12345,"text":"Hello"'),
            }),
        );
    });

    it('should send message with parse_mode', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: {} }),
        });

        await telegram.sendMessage(12345, '*bold*', { parse_mode: 'Markdown' });

        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(body).toContain('"parse_mode":"Markdown"');
    });

    it('should preserve valid HTML when HTML parse_mode is explicitly enabled', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: {} }),
        });

        await telegram.sendMessage(12345, '<b>Готово</b>', { parse_mode: 'HTML' });

        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(body).toContain('"text":"<b>Готово</b>"');
    });

    it('should reject an empty sendMessage payload before calling Telegram', async () => {
        const result = await telegram.sendMessage(12345, '   ');

        expect(result).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('should enforce the 4096 character sendMessage limit', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: {} }),
        });

        await telegram.sendMessage(12345, 'x'.repeat(4097));

        const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body as string) as {
            text: string;
        };
        expect(body.text).toHaveLength(4096);
    });

    // === Отправка файлов ===
    it('should send photo with FormData', async () => {
        const mockResponse = { ok: true, result: { message_id: 124 } };
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => mockResponse,
        });

        const result = await telegram.sendPhoto(12345, 'photo.jpg', 'My photo');

        expect(result).toEqual(mockResponse);
        expect(global.fetch).toHaveBeenCalledWith(
            expect.stringContaining('sendPhoto'),
            expect.objectContaining({
                body: expect.any(FormData),
            }),
        );
        const formData = (global.fetch as jest.Mock).mock.calls[0][1].body as FormData;
        expect(formData.get('chat_id')).toBe('12345');
        expect(formData.get('caption')).toBe('My photo');
    });

    it('should send document', async () => {
        const mockResponse = { ok: true, result: { message_id: 55 } };
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => mockResponse,
        });

        const result = await telegram.sendDocument(12345, 'doc.pdf');

        expect(result).toEqual(mockResponse);
        const [url, options] = (global.fetch as jest.Mock).mock.calls[0] as [string, RequestInit];
        expect(url).toContain('sendDocument');
        const formData = options.body as FormData;
        expect(formData).toBeInstanceOf(FormData);
        expect(formData.get('chat_id')).toBe('12345');
        const document = formData.get('document');
        expect(document).toBeInstanceOf(Blob);
        expect((document as File).name).toBe('doc.pdf');
    });

    it('should send audio', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: {} }),
        });

        await telegram.sendAudio(12345, 'audio.mp3', { title: 'Song', performer: 'Artist' });

        const formData = (global.fetch as jest.Mock).mock.calls[0][1].body as FormData;
        expect(formData.get('title')).toContain('Song');
        expect(formData.get('performer')).toContain('Artist');
    });

    // === Отправка опроса ===
    it('should send poll with options', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: {} }),
        });

        const result = await telegram.sendPoll(12345, 'Your favorite?', ['Red', 'Blue']);

        expect(result).not.toBeNull();
        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as string;
        expect(body).toContain('"question":"Your favorite?"');
        expect(body).toContain('"options":"[{\\"text\\":\\"Red\\"},{\\"text\\":\\"Blue\\"}]"');
    });

    it('should accept one poll option and normalize current Telegram text limits', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: {} }),
        });

        await telegram.sendPoll(12345, 'Q'.repeat(301), ['x'.repeat(101)]);

        const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body as string) as {
            question: string;
            options: string;
        };
        expect(body.question).toHaveLength(300);
        const options = JSON.parse(body.options);
        expect(options).toHaveLength(1);
        expect(options[0].text).toHaveLength(100);
    });

    it('should map the legacy quiz option id to correct_option_ids', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: {} }),
        });

        await telegram.sendPoll(12345, 'Q?', ['One'], {
            type: 'quiz',
            correct_option_id: 0,
        });

        const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body as string) as {
            correct_option_id?: number;
            correct_option_ids?: number[];
        };
        // Устаревшее singular-поле приводится к актуальному массивному формату,
        // а не удаляется: quiz-опрос обязан содержать правильный ответ.
        expect(body.correct_option_ids).toEqual([0]);
        expect(body.correct_option_id).toBeUndefined();
    });

    it('should send correct_option_ids as-is for quiz polls', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: {} }),
        });

        await telegram.sendPoll(12345, 'Q?', ['One', 'Two'], {
            type: 'quiz',
            correct_option_ids: [1],
        });

        const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body as string) as {
            correct_option_ids?: number[];
        };
        expect(body.correct_option_ids).toEqual([1]);
    });

    it('should send correct_option_ids sorted and without duplicates', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: {} }),
        });

        await telegram.sendPoll(12345, 'Q?', ['One', 'Two', 'Three'], {
            type: 'quiz',
            correct_option_ids: [2, 0, 2],
        });

        const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body as string) as {
            correct_option_ids?: number[];
        };
        // Bot API требует монотонно возрастающий список индексов.
        expect(body.correct_option_ids).toEqual([0, 2]);
    });

    it('should reject quiz polls with an out-of-range correct option index', async () => {
        const result = await telegram.sendPoll(12345, 'Q?', ['One'], {
            type: 'quiz',
            correct_option_ids: [5],
        });

        expect(result).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('should enforce callback notification and media group limits', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: {} }),
        });

        await telegram.answerCallbackQuery('callback-id', 'x'.repeat(201));

        const callbackBody = JSON.parse(
            (global.fetch as jest.Mock).mock.calls[0][1].body as string,
        ) as { text: string };
        expect(callbackBody.text).toHaveLength(200);

        await expect(
            telegram.sendMediaGroup(12345, [{ type: 'photo', media: 'file-id' }]),
        ).resolves.toBeNull();
        await expect(
            telegram.sendMediaGroup(
                12345,
                Array.from({ length: 11 }, (_, index) => ({
                    type: 'photo' as const,
                    media: `file-${index}`,
                })),
            ),
        ).resolves.toBeNull();
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('should preserve media when optional media group params are supplied', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: [] }),
        });

        await telegram.sendMediaGroup(
            12345,
            [
                { type: 'photo', media: 'file-1' },
                { type: 'photo', media: 'file-2' },
            ],
            { disable_notification: true },
        );

        const body = (global.fetch as jest.Mock).mock.calls[0][1].body as FormData;
        expect(JSON.parse(body.get('media') as string)).toEqual([
            { type: 'photo', media: 'file-1' },
            { type: 'photo', media: 'file-2' },
        ]);
        expect(body.get('disable_notification')).toBe('true');
        expect(body.get('chat_id')).toBe('12345');
    });

    // === Обработка ошибок ===
    it('should return null on Telegram API error', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: false, description: 'Bad Request' }),
        });

        const result = await telegram.sendMessage(12345, 'Hi');
        expect(result).toBeNull();
        expect(appContext.logError).toHaveBeenCalled();
    });

    it('should return null if no token provided', async () => {
        appContext.appConfig.tokens.telegram = {};
        const localTelegram = new TelegramRequest(appContext);
        const result = await localTelegram.sendMessage(12345, 'Hi');
        expect(result).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    // === Проверка URL ===
    it('строит URL метода с токеном из конфигурации', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
            ok: true,
            json: async () => ({ ok: true, result: { message_id: 1 } }),
        });

        await telegram.sendMessage(12345, 'Hi');

        expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(
            'https://api.telegram.org/bot123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11/sendMessage',
        );
    });
});
