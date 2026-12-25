import { BotTest, IBotTestParams } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';
import skillStorageConfig from '../../config/skillStorageConfig';

const bot = new BotTest();
bot.use(fullPlatforms); // Подключаем обработку для всех доступных платформ
bot.setAppConfig(skillStorageConfig()); // isLocalStorage: true — счётчик попыток переживает запросы

/**
 * Форма с пределом попыток: после N неверных ответов подряд форма завершается
 * в ветку отказа `onExhausted`, а не спрашивает вечно.
 */
bot.addForm('confirm', {
    fields: [
        {
            name: 'pin',
            prompt: 'Введите код подтверждения (он "1234"):',
            validate: (v) => v === '1234' || 'Неверный код.',
            maxAttempts: 2, // перекрывает лимит формы
        },
        {
            name: 'comment',
            prompt: 'Комментарий (необязательно):',
            optional: true,
            // Комментарию лимит формы: 3 попытки
        },
    ],
    maxAttempts: 3,
    onExhausted: (ctx, answers) => {
        // Форма уже завершена; answers — снимок собранного. Можно перезапустить
        // форму (bot.startForm(ctx, 'confirm')) или эскалировать оператору.
        ctx.text =
            'Слишком много неверных попыток — форма завершена.' +
            (answers.pin ? ` Код уже был введён верно: ${String(answers.pin)}.` : '');
    },
    onComplete: (ctx, answers) => {
        ctx.text = `Принято! Код: ${String(answers.pin)}, комментарий: ${String(answers.comment ?? '—')}`;
    },
});

bot.addCommand('опрос', ['опрос', 'начать'], (_, ctx) => {
    bot.startForm(ctx, 'confirm');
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
    isShowStorage: true,
    isShowTime: true,
};
bot.test(params).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
