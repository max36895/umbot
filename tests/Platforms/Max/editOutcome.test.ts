/**
 * MAX: ошибка 429 при правке сообщения передаётся в `IPlatformOperationOutcome`,
 * чтобы `StreamingReply` выдержал паузу из `Retry-After`.
 */
import { BaseBotController, Bot, IPlatformOperationOutcome } from '../../../src';
import { MaxAdapter, T_MAX_APP } from '../../../src/plugins';

describe('MaxAdapter.editMessage: ошибка платформы', () => {
    it('отдаёт 429 через IPlatformOperationOutcome', async () => {
        const bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        bot.getAppContext().httpClient = async (): Promise<Response> =>
            new Response('{"code":"too_many_requests"}', {
                status: 429,
                headers: { 'retry-after': '30' },
            });
        const adapter = new MaxAdapter('max-token');
        bot.use(adapter);
        const controller = new BaseBotController(bot.getAppContext());
        controller.appType = T_MAX_APP;
        controller.chatId = 1;
        controller.text = 'Новый текст';
        const outcome: IPlatformOperationOutcome = {};

        const ref = await adapter.editMessage(
            { platform: T_MAX_APP, chatId: 1, messageId: 'mid.1' },
            controller,
            outcome,
        );

        expect(ref).toBeNull();
        expect(outcome.error?.kind).toBe('rate_limit');
        expect(outcome.error?.retryAfterMs).toBe(30_000);
        await bot.close();
    });
});
