import { BotTest, IBotTestParams } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';
import { validators } from 'umbot/validate';
import skillStorageConfig from '../../config/skillStorageConfig';

const bot = new BotTest();
bot.use(fullPlatforms); // Подключаем обработку для всех доступных платформ
bot.setAppConfig(skillStorageConfig()); // isLocalStorage: true — шаги формы переживают запросы

/**
 * Классическая форма: кнопки-варианты, валидация встроенными правилами
 * (`umbot/validate`), пропуск необязательного поля, ветвление по ответу
 * (`next`) и возврат к предыдущему полю с редактированием (`back`).
 *
 * Предел попыток ввода (`maxAttempts`) — отдельный пример: `npm run form-attempts`.
 */
bot.addForm('booking', {
    fields: [
        {
            name: 'when',
            prompt: 'Когда забронировать столик?',
            options: ['Сегодня', 'Завтра'], // показываются кнопками; ответ — из списка
            next: (answer) => (answer === 'Сегодня' ? 'time' : 'date'), // ветвление
        },
        {
            name: 'time',
            prompt: 'На какое время (например, 19:00)?',
            parse: 'time', // встроенное правило: «19:00», «в 7 вечера» → '19:00'
            // Для «Сегодня» дата не нужна: после времени сразу гости.
            next: 'guests',
        },
        {
            name: 'date',
            prompt: 'На какой день (например, «25 марта»)?',
            parse: 'date', // «25 марта», «завтра» → '2026-03-25'
        },
        {
            name: 'guests',
            prompt: 'Сколько гостей (1–8)?',
            // Правило с опциями — фабрика: проверяет и преобразует в число
            parse: validators.int({ min: 1, max: 8 }).parse,
        },
        {
            name: 'phone',
            prompt: 'Телефон для подтверждения:',
            validate: 'phone', // проверка без преобразования
            optional: true, // к вопросу добавляется кнопка «Пропустить»
        },
    ],
    // Навигация назад: кнопка «← Назад» возвращается к предыдущему полю,
    // подставляя старое значение для редактирования
    back: { command: ['назад'], text: '← Назад' },
    onComplete: (ctx, answers) => {
        // Ветки взаимоисключающие: «Сегодня» спрашивает время, «Завтра» — дату.
        const when = answers.time ? `сегодня в ${String(answers.time)}` : String(answers.date);
        ctx.text =
            `Столик забронирован: ${when}, гостей — ${String(answers.guests)}.` +
            (answers.phone ? ` Подтвердим по ${String(answers.phone)}.` : '');
    },
});

bot.addCommand('бронь', ['бронь', 'book'], (_, ctx) => {
    bot.startForm(ctx, 'booking');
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
