/**
 * Регресс: RegExp-слоты интентов без is_pattern исполняются как регулярки,
 * поэтому в strict_prod они тоже должны проходить ReDoS-проверку.
 */
import { Bot } from '../../src';

describe('Интенты: ReDoS-проверка RegExp-слотов', () => {
    it('strict_prod убирает опасный RegExp-слот, сохраняя строковые', () => {
        const errors: string[] = [];
        const bot = new Bot();
        bot.setLogger({
            log: () => {},
            warn: () => {},
            error: (msg) => {
                errors.push(String(msg));
            },
        });
        bot.setAppMode('strict_prod');
        // eslint-disable-next-line security/detect-unsafe-regex -- опасное выражение проверяется намеренно
        bot.setPlatformParams({ intents: [{ name: 'danger', slots: ['привет', /(a+)+$/] }] });

        const intents = bot.getAppContext().platformParams.intents ?? [];
        expect(intents).toHaveLength(1);
        expect(intents[0]?.slots).toEqual(['привет']);
        expect(errors.join('\n')).toContain('(a+)+$');
    });

    it('strict_prod удаляет интент, если опасны все его слоты', () => {
        const bot = new Bot();
        bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
        bot.setAppMode('strict_prod');
        // eslint-disable-next-line security/detect-unsafe-regex -- опасное выражение проверяется намеренно
        bot.setPlatformParams({ intents: [{ name: 'danger', slots: [/(a+)+$/] }] });

        expect(bot.getAppContext().platformParams.intents).toEqual([]);
    });

    it('безопасный RegExp-слот и is_pattern true остаются', () => {
        const bot = new Bot();
        bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
        bot.setAppMode('strict_prod');
        bot.setPlatformParams({
            intents: [
                { name: 'safe', slots: ['привет', /^\d+$/] },
                { name: 'pattern', slots: ['^код\\d+$'], is_pattern: true },
            ],
        });

        const intents = bot.getAppContext().platformParams.intents ?? [];
        expect(intents).toHaveLength(2);
        expect(intents[0]?.slots).toEqual(['привет', /^\d+$/]);
        expect(intents[1]?.slots).toEqual(['^код\\d+$']);
    });

    it('в dev опасный RegExp-слот логируется, но остаётся', () => {
        const errors: string[] = [];
        const bot = new Bot();
        bot.setLogger({
            log: () => {},
            warn: () => {},
            error: (msg) => {
                errors.push(String(msg));
            },
        });
        // eslint-disable-next-line security/detect-unsafe-regex -- опасное выражение проверяется намеренно
        const dangerous = /(a+)+$/;
        bot.setPlatformParams({ intents: [{ name: 'danger', slots: [dangerous] }] });

        expect(bot.getAppContext().platformParams.intents?.[0]?.slots).toEqual([dangerous]);
        expect(errors.join('\n')).toContain('(a+)+$');
    });
});
