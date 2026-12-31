import { BaseBotController, Bot } from '../../src';
import { fullPlatforms, MaxAdapter } from '../../src/plugins';
import * as fileUtils from '../../src/utils/standard/util';

describe('MAX: проверка секрета при настройке после регистрации платформ', () => {
    let bot: Bot;
    const handler = jest.fn((_text: string | null, ctx: BaseBotController) => {
        ctx.skipAutoReply = true;
    });
    const update = JSON.stringify({
        update_type: 'message_created',
        timestamp: 1,
        message: {
            sender: { user_id: 42, name: 'Test' },
            recipient: { chat_id: 42, chat_type: 'dialog' },
            body: { mid: 'test-mid', text: 'проверка' },
        },
    });

    beforeEach(() => {
        jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Неожиданный сетевой запрос'));
        jest.spyOn(fileUtils, 'freadSync').mockReturnValue({
            success: true,
            data: 'MAX_TOKEN=test-token\nMAX_WEBHOOK_SECRET=test-secret\n',
        });
        bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        bot.initBotController(BaseBotController);
        handler.mockClear();
        bot.addCommand('test', ['проверка'], handler);
    });

    afterEach(async () => {
        await bot.close();
        jest.restoreAllMocks();
    });

    it.each([{}, { 'x-max-bot-api-secret': '' }, { 'x-max-bot-api-secret': 'wrong' }])(
        'после use(fullPlatforms) и загрузки env отклоняет подделку с заголовками %j',
        async (headers) => {
            bot.use(fullPlatforms);
            bot.setAppConfig({ env: './.env' });
            expect(bot.getAppContext().appConfig.tokens.max_app?.webhookSecret).toBe('test-secret');

            expect(await bot.webhookEvent(update, headers)).toEqual({
                statusCode: 401,
                body: 'Unauthorized',
            });
            expect(handler).not.toHaveBeenCalled();
        },
    );

    it.each([
        ['до', (target: Bot): Bot => target.setAppConfig({ env: './.env' }).use(fullPlatforms)],
        ['после', (target: Bot): Bot => target.use(fullPlatforms).setAppConfig({ env: './.env' })],
    ] as const)(
        'принимает верный секрет из env, загруженного %s use',
        async (_order, configure) => {
            configure(bot);

            expect(
                await bot.webhookEvent(update, { 'x-max-bot-api-secret': 'test-secret' }),
            ).toEqual({
                statusCode: 200,
                body: 'ok',
            });
            expect(handler).toHaveBeenCalledTimes(1);
        },
    );

    it('учитывает прямую настройку и смену секрета после use без повторного init', async () => {
        const adapter = new MaxAdapter();
        bot.use(adapter);
        bot.setAppConfig({ tokens: { max_app: { webhookSecret: 'first-secret' } } });
        expect(adapter.isSignatureCheckEnabled()).toBe(true);
        expect(adapter.isCorrectQuery(update, { 'x-max-bot-api-secret': 'first-secret' })).toBe(
            true,
        );

        bot.setAppConfig({ tokens: { max_app: { webhookSecret: 'second-secret' } } });
        expect(await bot.webhookEvent(update, { 'x-max-bot-api-secret': 'first-secret' })).toEqual({
            statusCode: 401,
            body: 'Unauthorized',
        });
        expect(handler).not.toHaveBeenCalled();
        expect(await bot.webhookEvent(update, { 'x-max-bot-api-secret': 'second-secret' })).toEqual(
            {
                statusCode: 200,
                body: 'ok',
            },
        );
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('без webhookSecret сохраняет приём запросов без проверки', async () => {
        const adapter = new MaxAdapter();
        bot.use(adapter);
        bot.setAppConfig({ tokens: { max_app: { webhookSecret: '' } } });
        expect(adapter.isSignatureCheckEnabled()).toBe(false);
        expect(await bot.webhookEvent(update, {})).toEqual({ statusCode: 200, body: 'ok' });
        expect(handler).toHaveBeenCalledTimes(1);
    });
});
