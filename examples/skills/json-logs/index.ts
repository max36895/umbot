import { BotTest, IBotTestParams } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';
import skillDefaultConfig from '../../config/skillDefaultConfig';

const bot = new BotTest();
bot.use(fullPlatforms); // Подключаем обработку для всех доступных платформ
// logFormat: 'json' — каждая запись встроенного логгера одна строка JSON
// {time, level, msg, meta?, stack?} для агрегаторов (Loki, ELK, Datadog).
// Дефолт 'text' — прежний человекочитаемый вывод.
bot.setAppConfig({ ...skillDefaultConfig(), logFormat: 'json' });

bot.addCommand('лог', ['лог'], (_, ctx) => {
    ctx.appContext.log('Операционное сообщение', 42, 'мс');
    ctx.appContext.logWarn('Запрос обрабатывался дольше обычного', { duration: 3100 });
    ctx.text = 'Записи отправлены в консоль и logs/warn.log';
});

// Секреты в метаданных маскируются в обоих форматах одинаково.
bot.addCommand('ошибка', ['ошибка'], (_, ctx) => {
    ctx.appContext.logError('Не удалось вызвать API', {
        url: 'https://api.example.com/data',
        api_token: 'секрет-который-нельзя-логировать',
    });
    ctx.text = 'Ошибка записана (секреты замаскированы)';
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
