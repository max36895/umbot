/**
 * Адресация проактивной отправки: `bot.send()` адресует личный диалог и не
 * наследует тему входящего запроса; явная тема живёт в `sendTo({ threadId })`
 * и передаётся адаптеру через `platformOptions.threadId`.
 */
import { BaseBotController, Bot } from '../../src';
import { TelegramAdapter } from '../../src/plugins';

interface ICall {
    url: string;
    body: Record<string, unknown>;
}

function makeBot(): { bot: Bot; calls: ICall[] } {
    const bot = new Bot();
    bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
    const calls: ICall[] = [];
    bot.getAppContext().httpClient = async (url, options): Promise<Response> => {
        calls.push({
            url: String(url),
            body: JSON.parse(String(options?.body ?? '{}')) as Record<string, unknown>,
        });
        return Response.json({ ok: true, result: { message_id: 1 } });
    };
    bot.use(new TelegramAdapter('fake'));
    return { bot, calls };
}

describe('Тема проактивной отправки', () => {
    it('bot.send() не наследует тему контроллера текущего запроса', async () => {
        const { bot, calls } = makeBot();
        const controller = new BaseBotController(bot.getAppContext());
        controller.userId = 'actor';
        controller.chatId = -1001;
        controller.threadId = 9;
        controller.text = 'Уведомление';
        try {
            await bot.send('destination', controller, 'telegram');
            expect(calls[0]?.body.chat_id).toBe('destination');
            expect(calls[0]?.body).not.toHaveProperty('message_thread_id');
            // Адрес исходного запроса восстановлен после отправки.
            expect([controller.userId, controller.chatId, controller.threadId]).toEqual([
                'actor',
                -1001,
                9,
            ]);
        } finally {
            await bot.close();
        }
    });

    it('sendTo({ userId, threadId }) сохраняет явную тему', async () => {
        const { bot, calls } = makeBot();
        try {
            const ref = await bot.sendTo(
                { platform: 'telegram', userId: 'destination', threadId: 9 },
                'В тему',
            );
            expect(calls[0]?.body.chat_id).toBe('destination');
            expect(calls[0]?.body.message_thread_id).toBe(9);
            expect(ref?.threadId).toBe(9);
        } finally {
            await bot.close();
        }
    });

    it('sendTo({ userId }) без темы не наследует тему повторно используемого контроллера', async () => {
        const { bot, calls } = makeBot();
        const controller = new BaseBotController(bot.getAppContext());
        controller.threadId = 9;
        controller.text = 'Без темы';
        try {
            const ref = await bot.sendTo(
                { platform: 'telegram', userId: 'destination' },
                controller,
            );
            expect(calls[0]?.body).not.toHaveProperty('message_thread_id');
            expect(ref).not.toHaveProperty('threadId');
            expect(controller.threadId).toBe(9);
        } finally {
            await bot.close();
        }
    });
});
