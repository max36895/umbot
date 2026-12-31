/**
 * TelegramRequest повторяет запрос после 429, если Telegram просит подождать недолго.
 * Долгое ожидание задержало бы ответ на вебхук — такой запрос не повторяется.
 */
import { AppContext, BaseBotController, Bot, IPlatformOperationOutcome } from '../../../src';
import { TelegramAdapter, TelegramRequest, T_TELEGRAM } from '../../../src/plugins';

function tooManyRequests(retryAfter: number): Response {
    return new Response(
        JSON.stringify({
            ok: false,
            error_code: 429,
            description: `Too Many Requests: retry after ${retryAfter}`,
            parameters: { retry_after: retryAfter },
        }),
        { status: 429 },
    );
}

const SUCCESS = {
    ok: true,
    status: 200,
    json: async (): Promise<Record<string, unknown>> => ({ ok: true, result: { message_id: 1 } }),
};

function makeApi(httpClient: jest.Mock): TelegramRequest {
    const ctx = new AppContext();
    ctx.setLogger({ error: jest.fn(), warn: jest.fn() });
    (ctx as unknown as { httpClient: typeof httpClient }).httpClient = httpClient;
    const api = new TelegramRequest(ctx);
    api.initToken('123:token');
    return api;
}

describe('TelegramRequest: 429 и retry_after', () => {
    it('короткий retry_after — запрос повторяется с тем же телом', async () => {
        const httpClient = jest
            .fn()
            .mockResolvedValueOnce(tooManyRequests(0))
            .mockResolvedValueOnce(SUCCESS);
        const api = makeApi(httpClient);

        const result = await api.sendMessage(42, 'привет');

        expect(httpClient).toHaveBeenCalledTimes(2);
        const firstBody = (httpClient.mock.calls[0] as [string, RequestInit])[1].body;
        const secondBody = (httpClient.mock.calls[1] as [string, RequestInit])[1].body;
        expect(secondBody).toBe(firstBody);
        expect(String(secondBody)).toContain('привет');
        expect(result).toEqual({ ok: true, result: { message_id: 1 } });
    });

    it('долгий retry_after — без повтора, результат null', async () => {
        const httpClient = jest.fn().mockResolvedValue(tooManyRequests(60));
        const api = makeApi(httpClient);

        const result = await api.sendMessage(42, 'привет');

        expect(httpClient).toHaveBeenCalledTimes(1);
        expect(result).toBeNull();
    });

    it('долгий retry_after доступен как BotPlatformError с паузой', async () => {
        const httpClient = jest.fn().mockResolvedValue(tooManyRequests(60));
        const api = makeApi(httpClient);

        expect(
            await api.call('editMessageText', 42, { message_id: 1, text: 'обновлено' }),
        ).toBeNull();
        const error = api.getPlatformError();

        expect(error?.kind).toBe('rate_limit');
        expect(error?.retryAfterMs).toBe(60_000);
        expect(error?.action).toBe('editMessageText');
    });

    it('ошибка не 429 не повторяется', async () => {
        const httpClient = jest.fn().mockResolvedValue(
            new Response('{"ok":false,"error_code":400,"description":"Bad Request"}', {
                status: 400,
            }),
        );
        const api = makeApi(httpClient);

        await api.sendMessage(42, 'привет');

        expect(httpClient).toHaveBeenCalledTimes(1);
    });

    it('TelegramAdapter.editMessage отдаёт 429 через IPlatformOperationOutcome', async () => {
        const bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        bot.getAppContext().httpClient = async (): Promise<Response> => tooManyRequests(60);
        const adapter = new TelegramAdapter('1:test-token');
        bot.use(adapter);
        const controller = new BaseBotController(bot.getAppContext());
        controller.appType = T_TELEGRAM;
        controller.userId = 42;
        controller.chatId = -1001;
        controller.text = 'Новый текст';
        const outcome: IPlatformOperationOutcome = {};

        const ref = await adapter.editMessage(
            { platform: T_TELEGRAM, chatId: -1001, messageId: 5 },
            controller,
            outcome,
        );

        expect(ref).toBeNull();
        expect(outcome.error?.kind).toBe('rate_limit');
        expect(outcome.error?.retryAfterMs).toBe(60_000);
        await bot.close();
    });
});
