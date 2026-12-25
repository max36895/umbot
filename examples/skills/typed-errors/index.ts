import { BotPlatformError } from 'umbot';
import { BotTest, IBotTestParams } from 'umbot/test';
import skillDefaultConfig from '../../config/skillDefaultConfig';
import { DemoAdapter } from './DemoPlatform/DemoAdapter';

const bot = new BotTest();
bot.use(new DemoAdapter());
bot.setAppConfig(skillDefaultConfig());

/**
 * Отправка и разбор типизированной ошибки: вызывающий код сравнивает `kind`,
 * а не текст ошибки платформы. Политика повтора — за разработчиком: фреймворк
 * не повторяет отправки сам, чтобы не выполнить неидемпотентную операцию дважды.
 */
bot.addCommand('отправь', ['отправь'], async (_, ctx) => {
    const scenario = ctx.userCommand?.includes('лимит')
        ? 'лимит'
        : ctx.userCommand?.includes('сеть')
          ? 'сеть'
          : 'норм';
    try {
        // Контроллер как адрес: сообщение уходит в чат текущего диалога.
        const ref = await bot.sendTo(ctx, scenario === 'норм' ? 'Всё хорошо' : `тест ${scenario}`);
        ctx.text = `Доставлено: сообщение #${String(ref?.messageId)}`;
    } catch (e) {
        if (e instanceof BotPlatformError) {
            const pauses =
                e.kind === 'rate_limit' && e.retryAfterMs !== null
                    ? `, подождите ${String(e.retryAfterMs)} мс`
                    : '';
            ctx.text =
                `Отказ API: kind="${e.kind}"${pauses}, ` +
                `повторять ${e.retryable ? 'имеет смысл' : 'бессмысленно'}, ` +
                `нативный код: ${String(e.nativeCode)}`;
            return;
        }
        ctx.text = 'Неизвестная ошибка отправки';
    }
});

bot.addCommand('привет', ['привет'], (_, ctx) => {
    ctx.text = 'Команды: "отправь" (доставка), "отправь лимит", "отправь сеть" (отказы API).';
});

// Добавляем команду для выхода
bot.addCommand('exit', [/^пока$/], (_, bController) => {
    bController.isEnd = true;
    bController.text = 'Пока, пока!';
});

/**
 * Отображаем ответ навыка в консоли.
 */
const params: IBotTestParams = {
    isShowResult: true,
    isShowStorage: false,
    isShowTime: true,
};
bot.test(params).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
