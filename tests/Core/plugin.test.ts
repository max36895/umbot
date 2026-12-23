/**
 * Тесты хелпера createPlugin.
 *
 * Хелпер автоматически выставляет маркер `isPlugin = true`, чтобы функцию-плагин
 * нельзя было случайно зарегистрировать как middleware (забыв флаг вручную).
 */
import { Bot, createPlugin, AppContext } from '../../src';

import { FileAdapter } from '../../src/plugins';

it('clearUse снимает БД и закрывает каждый адаптер один раз, включая заменённый', async () => {
    const bot = new Bot().setLogger({ warn: jest.fn(), error: jest.fn() });
    const first = new FileAdapter();
    const second = new FileAdapter();
    const a = jest.spyOn(first, 'destroy');
    const b = jest.spyOn(second, 'destroy');
    bot.use(first).use(second);
    bot.getAppContext().database.isSendConnect = true;
    bot.clearUse();
    expect(bot.getAppContext().database).toEqual({});
    await bot.close();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
});

describe('createPlugin', () => {
    it('выставляет флаг isPlugin = true', () => {
        const plugin = createPlugin(() => {});
        expect(plugin.isPlugin).toBe(true);
    });

    it('возвращает ту же функцию (не обёртку)', () => {
        const fn = (_ctx: AppContext, _bot: Bot): void => {};
        const plugin = createPlugin(fn);
        expect(plugin).toBe(fn);
    });

    it('bot.use() вызывает плагин сразу с (appContext, bot)', () => {
        const bot = new Bot();
        bot.setLogger({ error: () => {}, warn: () => {} });

        let calledWith: { ctx: AppContext; bot: Bot } | null = null;
        const plugin = createPlugin((appContext, botInstance) => {
            calledWith = { ctx: appContext, bot: botInstance };
        });

        bot.use(plugin);
        // Присвоение внутри колбэка не сужает поток в analysis: читаем через явный тип.
        const result = calledWith as { ctx: AppContext; bot: Bot } | null;
        expect(result).not.toBeNull();
        expect(result?.ctx).toBe(bot.getAppContext());
        expect(result?.bot).toBe(bot);
    });

    it('функция без createPlugin не вызывается при use() (становится middleware)', () => {
        const bot = new Bot();
        bot.setLogger({ error: () => {}, warn: () => {} });

        let called = false;
        // Обычная функция без флага isPlugin — трактуется как middleware
        // и НЕ вызывается на этапе bot.use(), а ждёт входящего запроса.
        bot.use(() => {
            called = true;
        });
        expect(called).toBe(false);
    });

    it('возвращаемая функция очистки сохраняется как плагин', () => {
        const bot = new Bot();
        bot.setLogger({ error: () => {}, warn: () => {} });

        let destroyed = false;
        const plugin = createPlugin(() => {
            return (): void => {
                destroyed = true;
            };
        });
        bot.use(plugin);
        // clearUse вызывает destroy у зарегистрированных плагинов-функций
        bot.clearUse();
        expect(destroyed).toBe(true);
    });
});
