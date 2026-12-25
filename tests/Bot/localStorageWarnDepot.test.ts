import { Bot, BotController } from '../../src';
import { TelegramAdapter, AlisaAdapter, MaxAdapter } from '../../src/plugins';

/**
 * Тесты депонирования предупреждения о неподдерживаемом локальном хранилище.
 *
 * Раньше warn «Платформа не поддерживает локальное хранилище» уходил с каждым
 * запросом (isLocalStorage включён + чат-платформа без localStorage + нет
 * DB-адаптера): сборка строки и маскирование секретов стоили ~4 мкс на запрос.
 * Теперь предупреждение выводится один раз на платформу за жизнь инстанса Bot.
 */
class WarnDepotController extends BotController {
    action(): void {
        this.text = 'ok';
        this.skipAutoReply = true;
    }
}

describe('Bot: депонирование localStorage-warn', () => {
    const tgUpdate = (text: string, id: number): object => ({
        update_id: id,
        message: {
            message_id: id,
            from: { id: 42, is_bot: false, first_name: 'U', username: 'u' },
            chat: { id: 42, first_name: 'U', username: 'u', type: 'private' },
            date: 1700000000,
            text,
        },
    });

    it('предупреждает при первом переходе на шаг без хранилища', async () => {
        const bot = new Bot('telegram');
        const warn = jest.fn();
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn });
        bot.initBotController(WarnDepotController);
        bot.use(new TelegramAdapter());
        bot.addStep('next', () => {});
        bot.addCommand('start', ['start'], (_, ctx) => {
            ctx.skipAutoReply = true;
            ctx.thisIntentName = 'next';
        });

        await bot.run('telegram', tgUpdate('start', 1));
        await bot.run('telegram', tgUpdate('start', 2));
        expect(
            warn.mock.calls.filter(([message]) =>
                String(message).includes('хранить состояние некуда'),
            ),
        ).toHaveLength(1);
    });

    it.each([false, true])('принимает null из getLocalStorage (async=%s)', async (asyncStorage) => {
        class NullStorageAdapter extends TelegramAdapter {
            isLocalStorage(): boolean {
                return true;
            }

            getLocalStorage<TStorageResult = unknown>(): TStorageResult | Promise<TStorageResult> {
                const result = null as TStorageResult;
                return asyncStorage ? Promise.resolve(result) : result;
            }
        }

        const bot = new Bot('telegram');
        const warn = jest.fn();
        bot.setLogger({ log: jest.fn(), error: jest.fn(), warn });
        bot.initBotController(WarnDepotController);
        bot.use(new NullStorageAdapter());
        bot.setAppConfig({ isLocalStorage: true });

        await expect(bot.run('telegram', tgUpdate('привет', 1))).resolves.toBe('ok');
        await expect(bot.run('telegram', tgUpdate('привет', 2))).resolves.toBe('ok');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('вернул null из getLocalStorage()'),
            undefined,
        );
    });

    it('после депонирования запросы обрабатываются без warn (горячий путь чист)', async () => {
        const bot = new Bot('telegram');
        bot.initBotController(WarnDepotController);
        const warnCount = { value: 0 };
        bot.setLogger({
            error: () => {},
            log: () => {},
            warn: (message: string) => {
                if (String(message).includes('не поддерживает локальное хранилище')) {
                    warnCount.value++;
                }
            },
        });
        bot.use(new TelegramAdapter());
        bot.setAppConfig({ isLocalStorage: true });

        // Первый запрос «оплачивает» предупреждение…
        await bot.run('telegram', tgUpdate('привет', 1));
        expect(warnCount.value).toBe(1);
        // …остальные идут без него.
        for (let i = 0; i < 50; i++) {
            await bot.run('telegram', tgUpdate('привет', 100 + i));
        }
        expect(warnCount.value).toBe(1);
    });

    it('предупреждение депонируется отдельно для каждой платформы', async () => {
        const bot = new Bot();
        const warns: { message: string; platform: unknown }[] = [];
        bot.initBotController(WarnDepotController);
        bot.setLogger({
            error: () => {},
            log: () => {},
            warn: (message: string, meta?: Record<string, unknown>) => {
                warns.push({ message: String(message), platform: meta?.platform });
            },
        });
        bot.use(new TelegramAdapter());
        bot.use(new MaxAdapter('max-token'));
        bot.setAppConfig({ isLocalStorage: true });
        const maxUpdate = (text: string, mid: string): object => ({
            update_type: 'message_created',
            timestamp: 1,
            message: { sender: { user_id: 9 }, recipient: { chat_id: 42 }, body: { mid, text } },
        });

        try {
            await bot.run('telegram', tgUpdate('a', 1));
            await bot.run('telegram', tgUpdate('b', 2));
            await bot.run('max_app', maxUpdate('a', 'm-1'));
            await bot.run('max_app', maxUpdate('b', 'm-2'));
        } finally {
            await bot.close();
        }

        const storageWarns = warns.filter((w) =>
            w.message.includes('не поддерживает локальное хранилище'),
        );
        // По одному предупреждению на платформу, а не на запрос.
        expect(storageWarns).toHaveLength(2);
        expect(new Set(storageWarns.map((w) => w.platform))).toEqual(
            new Set(['telegram', 'max_app']),
        );
    });

    it('при поддерживаемом localStorage warn не выводится вовсе', async () => {
        const bot = new Bot('alisa');
        bot.initBotController(WarnDepotController);
        const warnCalls: string[] = [];
        bot.setLogger({
            error: () => {},
            log: () => {},
            warn: (message: string) => {
                warnCalls.push(String(message));
            },
        });
        // Алиса поддерживает localStorage: предупреждение не должно выходить.
        bot.use(new AlisaAdapter());
        bot.setAppConfig({ isLocalStorage: true });

        const alisaUpdate = {
            request: {
                command: 'привет',
                original_utterance: 'привет',
                type: 'SimpleUtterance',
                nlu: { tokens: [], entities: [] },
            },
            session: {
                message_id: 0,
                session_id: 'test',
                user_id: 'user-1',
                skill_id: 'skill-1',
                new: true,
            },
            // Непустой state.user: с ним isLocalStorage(Алиса) === true и
            // предупреждение не должно выходить вовсе.
            state: { user: { oldIntentName: null } },
            version: '1.0',
        };
        await bot.run('alisa', alisaUpdate);
        await bot.run('alisa', alisaUpdate);

        expect(
            warnCalls.filter((m) => m.includes('не поддерживает локальное хранилище')),
        ).toHaveLength(0);
    });
});
