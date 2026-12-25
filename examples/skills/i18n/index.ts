import { BotController } from 'umbot';
import { BotTest, IBotTestParams } from 'umbot/test';
import { createI18n, fullPlatforms } from 'umbot/plugins';
import skillStorageConfig from '../../config/skillStorageConfig';

const bot = new BotTest();
bot.use(fullPlatforms); // Подключаем все доступные платформы
bot.setAppConfig(skillStorageConfig()); // isLocalStorage: true — локаль переживёт запросы

/**
 * Плагин локализации: каталоги переводов, формы множественного числа через
 * Intl.PluralRules и fallback локалей. `getLocale` вызывается на каждый turn
 * и получает контроллер — локаль хранится в userData, состояния на платформе нет.
 */
const localeOf = (ctx: BotController): string => String(ctx.userData.locale ?? 'ru');

const i18n = createI18n({
    catalogs: {
        ru: {
            greeting: 'Привет! Я говорю по-русски. Команды: "язык english", "яблоки", "помощь".',
            help: 'Команды: "язык ru|en" — сменить язык, "яблоки" — пример склонения.',
            changed: 'Язык переключён на русский.',
            'button.apples': 'Яблоки',
            apples: {
                one: '{count} яблоко',
                few: '{count} яблока',
                many: '{count} яблок',
                other: '{count} яблока',
            },
        },
        en: {
            greeting: 'Hi! I speak English. Commands: "language ru", "apples", "help".',
            help: 'Commands: "language ru|en" — switch language, "apples" — plural example.',
            changed: 'Language switched to English.',
            'button.apples': 'Apples',
            apples: {
                one: '{count} apple',
                other: '{count} apples',
            },
        },
    },
    defaultLocale: 'ru',
    fallbackLocale: 'ru',
    // ctx.text с ключом каталога переводится автоматически под локаль запроса.
    translateResponses: true,
    getLocale: localeOf,
});
bot.use(i18n);

bot.addCommand('welcome', ['привет'], (_, ctx) => {
    // Ключ, а не готовый текст: переведёт плагин после обработчика.
    ctx.text = 'greeting';
    // Кнопки плагин не переводит — подпись берём через t() вручную.
    ctx.buttons.addBtn(i18n.t('button.apples', {}, localeOf(ctx)));
});

bot.addCommand('language', ['язык', 'language'], (userCommand, ctx) => {
    const english = /english|\ben\b/i.test(userCommand);
    ctx.userData.locale = english ? 'en' : 'ru';
    ctx.text = 'changed';
});

bot.addCommand('apples', ['яблоки', 'apples'], (_, ctx) => {
    // Множественное число: 1 яблоко, 2 яблока, 5 яблок (для en — 1 apple, 5 apples).
    ctx.text = i18n.t('apples', { count: 5 }, localeOf(ctx));
});

bot.addCommand('help', ['помощь', 'help'], (_, ctx) => {
    ctx.text = 'help';
});

// Добавляем команду для выхода
bot.addCommand('exit', [/^пока$/], (_, bController) => {
    bController.isEnd = true;
    bController.text = 'Bye! / Пока!';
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
