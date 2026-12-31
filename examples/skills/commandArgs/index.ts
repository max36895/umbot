import { BotTest, IBotTestParams } from 'umbot/test';
import { defineCommand } from 'umbot';
import { fullPlatforms } from 'umbot/plugins';
import skillDefaultConfig from '../../config/skillDefaultConfig';

const bot = new BotTest();
bot.use(fullPlatforms); // Подключаем все доступные платформы
bot.setAppConfig(skillDefaultConfig());

/**
 * Схема аргументов команды: одно описание даёт разбор текста (`parse`),
 * проверку типов и готовую справку (`help`).
 *
 * `defineCommand` не регистрирует команду сам — поиск остаётся за
 * `bot.addCommand`, а разбор идёт внутри обработчика. Поэтому слоты
 * передаём в реестр копией.
 */
const weather = defineCommand({
    name: 'weather',
    slots: ['погода'],
    description: 'Прогноз погоды',
    args: [
        { kind: 'string', name: 'city', required: true, description: 'Город' },
        { kind: 'number', name: 'days', defaultValue: 3, description: 'На сколько дней' },
        { kind: 'flag', name: 'hourly', description: 'Почасовой прогноз' },
    ],
});

bot.addCommand('weather', [...weather.slots], (_, ctx) => {
    // originalUserCommand сохраняет регистр («Москва»); userCommand у Алисы
    // нормализован в нижний регистр.
    const parsed = weather.parse(ctx.originalUserCommand ?? ctx.userCommand ?? '');
    if (!parsed.ok) {
        // Ошибка уже содержит строку использования: missing_required,
        // bad_number или unknown_token. Полная справка — команда «справка погода».
        ctx.text = parsed.error;
        return;
    }
    const city = String(parsed.args.city);
    const days = String(parsed.args.days);
    const hourly = parsed.args.hourly === true;
    ctx.text = `Погода: ${city}, ${days} дн.${hourly ? ' Почасовой прогноз включён.' : ''}`;
});

// Справка в любой момент: строка использования и описание каждого аргумента.
bot.addCommand('weather-help', ['справка погода'], (_, ctx) => {
    ctx.text = weather.help();
});

bot.addCommand('привет', ['привет'], (_, ctx) => {
    ctx.text =
        'Команды: "погода <город> [дней] [--hourly]" — разбор аргументов, ' +
        '"справка погода" — автосправка.';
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
