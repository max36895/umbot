/**
 * Регрессии аудита 24.12.2026 по платформенным адаптерам и API-фасадам.
 */
import { createHmac } from 'node:crypto';
import { dirname, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { AppContext, BotController, Request, type IImageType } from '../../src';
import {
    MarusiaAdapter,
    MaxCard,
    MaxButton,
    SmartAppAdapter,
    T_MAX_APP,
    T_SMART_APP,
    T_VK,
    ViberCard,
    VkButton,
    VkRequest,
    YandexSpeechKit,
} from '../../src/plugins';
import { makePlatformApi } from '../../src/plugins/platforms/Base/apiFacade';

const image = (partial: Partial<IImageType>): IImageType => partial as IImageType;

class TestController extends BotController {
    action(): void {
        return;
    }
}

function createContext(): { ctx: AppContext; warn: jest.Mock; error: jest.Mock } {
    const ctx = new AppContext();
    const warn = jest.fn();
    const error = jest.fn();
    ctx.setLogger({ log: () => {}, warn, error });
    return { ctx, warn, error };
}

describe('ViberCard: кнопка без заголовка сохраняет свой текст', () => {
    it('не затирает Text кнопки HTML-заглушкой', () => {
        const { ctx } = createContext();
        const controller = new TestController(ctx);
        controller.buttons.addBtn('Открыть');
        const result = ViberCard.cardProcessing(
            {
                usedGallery: false,
                showOne: false,
                images: [image({ imageDir: 'https://example.com/a.jpg' })],
                buttons: controller.buttons,
                title: null,
                description: null,
            },
            controller,
        );
        expect((result as { Text?: string }).Text).toBe('Открыть');
    });
});

describe('MAX: пробельная кнопка и лимит карточки', () => {
    it('пропускает кнопку из одних пробелов', () => {
        const { ctx, warn } = createContext();
        const result = MaxButton.buttonProcessing(
            [{ title: '   ', type: 'message', options: {} } as never],
            ctx,
        );
        expect(result.buttons).toEqual([]);
        expect(String(warn.mock.calls[0]?.[0])).toContain('не задан текст');
    });

    it('cardProcessing учитывает переданный лимит при клавиатуре', async () => {
        const { ctx } = createContext();
        ctx.appConfig.tokens[T_MAX_APP] = { token: 'max-token' };
        const controller = new TestController(ctx);
        const images = Array.from({ length: 13 }, (_, i) =>
            image({ imageToken: `https://example.com/${i}.jpg` }),
        );
        const result = await MaxCard.cardProcessing(
            {
                usedGallery: true,
                images,
                buttons: controller.buttons,
                title: null,
                description: null,
            },
            controller,
            11,
        );
        expect(result).toHaveLength(11);
    });
});

describe('VK: open_link без ссылки и фасад', () => {
    it('кнопка open_link без url становится текстовой', () => {
        const { ctx } = createContext();
        const result = VkButton.buttonProcessing(
            [{ title: 'Ссылка', type: 'open_link', options: {} } as never],
            ctx,
        ) as unknown as { buttons: Array<Array<{ action: { type: string } }>> };
        expect(result.buttons[0]![0]!.action.type).toBe('text');
    });

    it('answerCallback режет текст снекбара до 90 символов', async () => {
        const { ctx } = createContext();
        ctx.appConfig.tokens[T_VK] = { token: 'vk-token' };
        const controller = new TestController(ctx);
        controller.appType = 'vk';
        controller.userId = 42;
        (controller.platformOptions as Record<string, unknown>).requestData = {
            vk: { eventId: 'ev1', peerId: 42 },
        };
        const send = jest
            .spyOn(VkRequest.prototype, 'sendMessageEvent')
            .mockResolvedValue({ response: 1 });
        try {
            const api = makePlatformApi(controller)!;
            await api.answerCallback('x'.repeat(120));
            const call = send.mock.calls[0] as [
                number,
                string,
                { type: string; text: string },
                number,
            ];
            expect(call[0]).toBe(42);
            expect(call[1]).toBe('ev1');
            expect(call[2].type).toBe('show_snackbar');
            expect(call[2].text).toHaveLength(90);
            expect(call[2].text.startsWith('x')).toBe(true);
            expect(call[3]).toBe(42);
        } finally {
            send.mockRestore();
        }
    });

    it('sendPhoto не вызывает photosSaveMessagesPhoto при неполном upload', async () => {
        const { ctx } = createContext();
        ctx.appConfig.tokens[T_VK] = { token: 'vk-token', v: '5.199' };
        const controller = new TestController(ctx);
        controller.appType = 'vk';
        controller.userId = 42;
        const server = jest
            .spyOn(VkRequest.prototype, 'photosGetMessagesUploadServer')
            .mockResolvedValue({ upload_url: 'https://upload.example/photo' } as never);
        const upload = jest.spyOn(VkRequest.prototype, 'upload').mockResolvedValue({} as never);
        const save = jest.spyOn(VkRequest.prototype, 'photosSaveMessagesPhoto');
        try {
            const api = makePlatformApi(controller)!;
            await expect(api.sendPhoto(__filename)).resolves.toBeNull();
            expect(save).not.toHaveBeenCalled();
        } finally {
            server.mockRestore();
            upload.mockRestore();
            save.mockRestore();
        }
    });
});

describe('SmartApp: 404 определяется по httpStatus', () => {
    it('404 не пишет ошибку, 500 пишет', async () => {
        const { ctx, error } = createContext();
        ctx.appConfig.tokens[T_SMART_APP] = { storage_url: 'https://storage.example.com' };
        const adapter = new SmartAppAdapter();
        adapter.init(ctx);
        const controller = new TestController(ctx);
        controller.userId = 'u1';
        const send = jest
            .spyOn(Request.prototype, 'send')
            .mockResolvedValueOnce({
                status: false,
                data: null,
                httpStatus: 404,
                err: 'HTTP 404',
            })
            .mockResolvedValueOnce({
                status: false,
                data: null,
                httpStatus: 500,
                err: 'Статус: 404 в теле ошибки',
            });
        try {
            const getUserData = (
                adapter as unknown as {
                    _getUserData: (ctrl: BotController) => Promise<unknown>;
                }
            )._getUserData.bind(adapter);
            await getUserData(controller);
            expect(error).not.toHaveBeenCalled();
            await getUserData(controller);
            expect(error).toHaveBeenCalledTimes(1);
        } finally {
            send.mockRestore();
        }
    });
});

describe('Marusia: проверка подписи по объекту предупреждает', () => {
    it('подпись от JSON.stringify проверяется, но пишется предупреждение', () => {
        const { ctx, warn } = createContext();
        ctx.appConfig.tokens.marusia = { webhookSecret: 'secret-key' };
        const adapter = new MarusiaAdapter(undefined, { marusia_verify_signature: true });
        adapter.init(ctx);
        const body = { version: '1.0', session: {} };
        const signature = createHmac('sha256', 'secret-key')
            .update(JSON.stringify(body))
            .digest('hex');
        expect(adapter.isCorrectQuery(body as never, { 'x-marusia-signature': signature })).toBe(
            true,
        );
        expect(String(warn.mock.calls[0]?.[0])).toContain('JSON.stringify');
    });

    it('подпись по Buffer проверяется по исходным байтам без предупреждения', () => {
        const { ctx, warn } = createContext();
        ctx.appConfig.tokens.marusia = { webhookSecret: 'secret-key' };
        const adapter = new MarusiaAdapter(undefined, { marusia_verify_signature: true });
        adapter.init(ctx);
        const body = Buffer.from(JSON.stringify({ version: '1.0', session: {} }), 'utf8');
        const signature = createHmac('sha256', 'secret-key').update(body).digest('hex');
        expect(adapter.isCorrectQuery(body, { 'x-marusia-signature': signature })).toBe(true);
        expect(warn).not.toHaveBeenCalled();
    });
});

describe('YandexSpeechKit: временное аудио в tmpdir', () => {
    const fetchMock = jest.fn();
    const originalFetch = global.fetch;
    beforeEach(() => {
        global.fetch = fetchMock as unknown as typeof fetch;
        fetchMock.mockReset();
    });
    afterEach(() => {
        global.fetch = originalFetch;
    });

    it('пишет файл в tmpdir, даже если задан error_log', async () => {
        const { ctx } = createContext();
        const dir = mkdtempSync(join(tmpdir(), 'umbot-errorlog-'));
        ctx.appConfig.error_log = dir;
        fetchMock.mockResolvedValueOnce({
            ok: true,
            arrayBuffer: async () => new ArrayBuffer(3),
        });
        try {
            const tts = new YandexSpeechKit('tts-token', ctx);
            const result = await tts.getTts('Привет');
            expect(result).not.toBeNull();
            expect(dirname(result!.fileName)).toBe(tmpdir());
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
