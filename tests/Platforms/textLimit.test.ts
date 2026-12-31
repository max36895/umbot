/**
 * Capability `getMessageTextLimit`: ядро делит длинный финальный текст
 * `bot.streaming()` по лимиту платформы только там, где адаптер его сообщает.
 */
import { MaxAdapter, TelegramAdapter, ViberAdapter, VkAdapter } from '../../src/plugins';

describe('getMessageTextLimit встроенных адаптеров', () => {
    it('сообщает лимиты чат-платформ', () => {
        expect(new TelegramAdapter().getMessageTextLimit()).toBe(4096);
        expect(new VkAdapter().getMessageTextLimit()).toBe(4096);
        expect(new MaxAdapter().getMessageTextLimit()).toBe(4000);
        expect(new ViberAdapter().getMessageTextLimit()).toBe(7000);
    });

    it('Telegram не делит текст при включённом parse_mode', () => {
        const adapter = new TelegramAdapter('1:token', { telegram_parse_mode: 'HTML' });

        expect(adapter.getMessageTextLimit()).toBe(0);
    });
});
