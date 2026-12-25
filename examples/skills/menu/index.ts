import { BotTest, IBotTestParams } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';
import skillStorageConfig from '../../config/skillStorageConfig';

const bot = new BotTest();
bot.use(fullPlatforms); // Подключаем все доступные платформы
// isLocalStorage: true — меню живёт на шагах (oldIntentName), состояние
// должно переживать запросы.
bot.setAppConfig(skillStorageConfig());

/**
 * Действие кнопки с данными: одно описание создаёт payload кнопки и
 * обработчик нажатия, который получает данные уже разобранными.
 * Текст, равный имени действия («купить»), тоже запускает обработчик —
 * это удобно проверять в консоли, где нажать кнопку нельзя.
 */
const buy = bot.defineAction<{ id?: number; title?: string }>('купить');
buy.handle((data, ctx) => {
    const title = data.title ?? 'чай';
    // Меню объявлено ниже: обработчик вызывается уже после старта бота.
    menu.show(ctx, 'catalog');
    ctx.text = `Товар «${title}» добавлен в корзину.\n\n${ctx.text}`;
});

/**
 * Меню из экранов: текст, кнопки-переходы и родитель для «Назад».
 * Переход работает и нажатием кнопки (payload), и текстом/голосом —
 * название кнопки узнаёт шаг показанного экрана.
 */
const menu = bot.defineMenu('shop', {
    start: 'home',
    backText: '← Назад',
    screens: {
        home: {
            text: 'Магазин «Демо». Что вас интересует?',
            buttons: [
                { title: 'Каталог', to: 'catalog' },
                { title: 'Доставка', to: 'delivery' },
                { title: 'Сайт', url: 'https://example.com' },
            ],
        },
        catalog: {
            text: 'Каталог: выберите товар.',
            parent: 'home',
            buttons: [
                { title: 'Купить чай', payload: buy.payload({ id: 1, title: 'Чай' }) },
                { title: 'Купить кофе', payload: buy.payload({ id: 2, title: 'Кофе' }) },
            ],
        },
        delivery: {
            text: 'Доставка за 1 день, бесплатно от 1000 ₽.',
            parent: 'home',
        },
    },
});

bot.addCommand('menu', ['магазин'], (_, ctx) => {
    menu.show(ctx, 'home');
});

bot.addCommand('привет', ['привет'], (_, ctx) => {
    menu.show(ctx, 'home');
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
