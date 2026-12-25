import { FALLBACK_COMMAND, Navigation } from 'umbot';
import type { BotController, IUserData } from 'umbot';
import { BotTest, IBotTestParams } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';
import skillStorageConfig from '../../config/skillStorageConfig';

interface IUserDataCatalog extends IUserData {
    /** Текущая страница каталога, чтобы навигация переживала запросы. */
    catalogPage?: number;
}

interface IProduct {
    name: string;
    price: number;
}

const PRODUCTS: IProduct[] = [
    { name: 'Яблоко', price: 50 },
    { name: 'Груша', price: 70 },
    { name: 'Банан', price: 40 },
    { name: 'Апельсин', price: 80 },
    { name: 'Манго', price: 200 },
    { name: 'Киви', price: 90 },
    { name: 'Лимон', price: 30 },
];

type CatalogCtx = BotController<IUserDataCatalog>;

const bot = new BotTest();
bot.use(fullPlatforms); // Подключаем все доступные платформы
// isLocalStorage: true — страница каталога переживает запросы и на реальной Алисе.
bot.setAppConfig(skillStorageConfig());

/**
 * Показывает страницу каталога и обрабатывает навигацию текущим вводом.
 *
 * `Navigation` не хранит состояние на пользователя: экземпляр создаётся на
 * запрос, страница восстанавливается из `userData`. Так навигация одинаково
 * работает и в консоли, и на платформах, где контроллер переиспользуется.
 */
function renderCatalog(ctx: CatalogCtx, resetPage = false): void {
    const nav = new Navigation<IProduct>(3); // 3 товара на странице
    nav.thisPage = resetPage ? 0 : Number(ctx.userData.catalogPage ?? 0);
    const command = resetPage ? '' : (ctx.userCommand ?? '');

    // Переход по номеру страницы («2 страница»), затем «дальше»/«назад».
    // Список задаём до numberPage: метод валидирует страницу по this.elements.
    nav.elements = PRODUCTS;
    nav.numberPage(command);
    const page = nav.getPageElements(PRODUCTS, command);
    ctx.userData.catalogPage = nav.thisPage;

    // Выбор товара с текущей страницы — по названию или номеру («2»).
    const selected = resetPage ? null : nav.selectedElement(PRODUCTS, command, ['name']);
    if (selected) {
        ctx.text = `Вы выбрали «${selected.name}» за ${selected.price} ₽.`;
        ctx.buttons.addBtn('Каталог');
        return;
    }

    const info = nav.getPageInfo();
    ctx.text = info ? `Каталог товаров (${info}):` : 'Каталог товаров:';
    ctx.card.title = `Страница ${nav.thisPage + 1}`;
    for (const product of page) {
        ctx.card.addImage(null, product.name, `${product.price} ₽`);
    }
    // Кнопки пагинации: «Назад»/«Дальше». Подпись страницы — в тексте ответа,
    // а не кнопкой: у неё нет действия.
    for (const caption of nav.getPageNav()) {
        ctx.buttons.addBtn(caption);
    }
}

bot.addCommand<CatalogCtx>('catalog', ['каталог'], (_, ctx) => {
    renderCatalog(ctx, true);
});

bot.addCommand<CatalogCtx>('welcome', ['привет'], (_, ctx) => {
    renderCatalog(ctx, true);
});

// Любой другой текст — навигация/выбор товара. Fallback нужен, чтобы
// «дальше», «2 страница» и названия товаров работали без отдельных команд.
bot.addCommand<CatalogCtx>(FALLBACK_COMMAND, [], (_, ctx) => {
    renderCatalog(ctx);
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
