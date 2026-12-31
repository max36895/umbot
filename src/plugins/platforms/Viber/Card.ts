/**
 * Построение карточек Viber: rich_media с min_api_version 7 и лимитом тела запроса 30 КБ.
 */
import { IButtonType } from '../../../components/button/Button';
import { IImageType } from '../../../components/image/Image';
import { BotController } from '../../../controller/BotController';
import { ICardInfo } from '../../../core/interfaces/IBot';
import { Text } from '../../../utils/standard/Text';

import { buttonProcessing } from './Button';
import { IViberCard, IViberButtonObject } from './interfaces/IViberPlatform';

/**
 * Экранирует HTML-сущности для безопасной вставки в Viber Rich Media.
 * Предотвращает разрыв HTML-структуры при наличии <, >, &, ", ' в пользовательском контенте.
 * @param text Текст для экранирования
 * @returns Строка с заменёнными HTML-сущностями (&amp;, &lt;, &gt;, &quot;, &#39;)
 */
function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Ширина сетки rich_media в Viber (`ButtonsGroupColumns`).
 */
const VIBER_GRID_COLUMNS = 6;
/**
 * Высота сетки rich_media в Viber (`ButtonsGroupRows`).
 */
const VIBER_GRID_ROWS = 7;
/**
 * Максимум карточек, которые помещаются в сетку rich_media.
 */
const VIBER_MAX_CARDS = 6;

/**
 * Считает размер одной карточки в сетке rich_media.
 *
 * `Columns` — это сколько из шести колонок сетки занимает карточка, а не количество
 * карточек.
 *
 * @param countImage Количество карточек в галерее
 * @returns Ширина и высота одной карточки в ячейках сетки
 */
function getCardSize(countImage: number): { columns: number; rows: number } {
    const perRow = Math.min(3, Math.max(1, countImage));
    // Высота подобрана так, чтобы ceil(count / perRow) * rows не превышало
    // ButtonsGroupRows = 7 при любом количестве карточек до VIBER_MAX_CARDS.
    return {
        columns: Math.floor(VIBER_GRID_COLUMNS / perRow),
        rows: countImage <= 3 ? 3 : 2,
    };
}

/**
 * Возвращает токен изображения для rich_media: явный imageToken или публичный URL.
 * @param image Изображение карточки
 * @returns Токен или пустая строка
 */
function getImageTokenForCard(image: IImageType): string {
    if (image.imageToken) {
        return image.imageToken;
    }
    if (image.imageDir && Text.isUrl(image.imageDir)) {
        image.imageToken = image.imageDir;
        return image.imageToken;
    }
    return '';
}

/**
 * Обрабатывает кнопки элемента rich_media с учётом fallback на кнопки карточки.
 * @param image Изображение карточки
 * @param fallbackButtons Общие кнопки карточки (fallback)
 * @param controller Контроллер приложения
 * @returns Кнопка элемента или null
 */
function getElementButton(
    image: IImageType,
    fallbackButtons: ICardInfo['buttons'] | null | undefined,
    controller?: BotController,
): IViberButtonObject | null {
    const buttonsSource =
        image.button && image.button.buttons.length > 0 ? image.button : fallbackButtons;
    // Замыкание передаёт appContext: warn о пустой подписи и молчаливый пропуск
    // несериализуемого payload иначе терялись — кнопка просто исчезала.
    return (
        buttonsSource?.getButtons<IViberButtonObject>((buttons: IButtonType[]) =>
            buttonProcessing(buttons, controller?.appContext, { maxRows: VIBER_GRID_ROWS }),
        ) || null
    );
}

/**
 * Текст ячейки rich_media с разделением заголовка и описания.
 * @param title Заголовок
 * @param description Описание
 * @param hasText Есть ли текст для вывода
 * @returns HTML или пустая строка, если текста нет
 */
function getElementText(title: string, description: string, hasText: boolean): string {
    if (!hasText) {
        return '';
    }
    // <br> разделяет заголовок и описание — без него тексты склеиваются в строку.
    return `<font color=#000><b>${escapeHtml(title)}</b></font><br><font color=#000>${escapeHtml(description)}</font>`;
}

/**
 * Собирает один элемент (ячейку) rich_media Viber из изображения.
 * Кнопка (если есть) мерджится прямо в объект элемента — вложенного поля
 * Buttons у элемента rich_media не существует.
 * @param image Изображение карточки
 * @param columns Ширина карточки в колонках сетки (ButtonsGroupColumns)
 * @param rows Высота карточки в строках сетки (ButtonsGroupRows)
 * @param controller Контроллер приложения (для логирования предупреждений)
 * @param fallback Заголовок и описание карточки (для первой ячейки); кнопки — только для одиночной карточки
 * @returns Элемент rich_media в формате IViberCard
 */
function getElement(
    image: IImageType,
    columns: number,
    rows: number,
    controller?: BotController,
    fallback?: {
        title: string | null;
        description: string | null;
        buttons: ICardInfo['buttons'] | null;
    },
): IViberCard {
    const imageToken = getImageTokenForCard(image);
    let element: IViberCard = imageToken ? { Image: imageToken } : {};
    const btn = getElementButton(image, fallback?.buttons, controller);
    const title = Text.resize(image.title || fallback?.title || '', 256);
    const description = Text.resize(image.desc || fallback?.description || '', 512);
    if (btn?.Buttons !== undefined) {
        // Ячейка rich_media вмещает одну кнопку: молчаливый отбор первой
        // оставлял разработчика в неведении, почему «половина кнопок пропала».
        if (btn.Buttons.length > 1) {
            controller?.appContext.logWarn(
                `[Viber] У карточки в rich_media может быть только одна кнопка: из ${btn.Buttons.length} использована первая, остальные пропущены.`,
            );
        }
        element = { ...element, ...btn.Buttons[0] };
        const text = getElementText(title, description, Boolean(title || description));
        if (text) {
            element.Text = text;
        }
    } else {
        element.ActionType = 'none';
        // Без кнопки заголовок и описание всё равно должны отображаться: в rich_media
        // текст живёт в поле Text элемента (ActionType 'none' это допускает).
        const text = getElementText(title, description, Boolean(title || description));
        if (text) {
            element.Text = text;
        }
    }
    // Размер выставляем после слияния с кнопкой: раскладку сетки определяет карточка.
    element.Columns = columns;
    element.Rows = rows;
    return element;
}

/**
 * Получает карточку для отображения в Viber.
 * Синхронный процессор — `await` не требуется (см. Card.getCards).
 * @param cardInfo Информация о карточке
 * @param controller Контроллер приложения (для логирования предупреждений)
 * @returns {IViberCard[] | IViberCard} Массив элементов RichMedia (для галереи) либо один объект карточки; пустой массив, если валидных изображений нет
 * @example
 * ```ts
 * // Синхронный процессор — await не нужен:
 * const res = cardProcessing(cardInfo, controller);
 * const list = Array.isArray(res) ? res : res ? [res] : [];
 * if (list.length) {
 *     await viberApi.richMedia(userId, list);
 * }
 * ```
 */
export function cardProcessing(
    cardInfo: ICardInfo,
    controller?: BotController,
): IViberCard[] | IViberCard {
    const objects: IViberCard[] = [];
    const validImages = cardInfo.images.filter(
        (image) => Boolean(image.imageToken) || Text.isUrl(image.imageDir || ''),
    );
    if (validImages.length < cardInfo.images.length) {
        controller?.appContext.logWarn(
            '[Viber] Локальные изображения без публичного URL не поддерживаются и были пропущены.',
        );
    }
    if (validImages.length > VIBER_MAX_CARDS) {
        controller?.appContext.logWarn(
            `[Viber] Галерея ограничена ${VIBER_MAX_CARDS} карточками; лишние изображения пропущены.`,
        );
    }
    const countImage = Math.min(validImages.length, VIBER_MAX_CARDS);
    if (countImage) {
        const firstImage = validImages[0];
        if ((countImage === 1 || cardInfo.showOne) && firstImage) {
            if (!firstImage.imageToken && firstImage.imageDir) {
                firstImage.imageToken = firstImage.imageDir;
            }
            if (firstImage.imageToken) {
                const size = getCardSize(1);
                return getElement(firstImage, size.columns, size.rows, controller, {
                    title: cardInfo.title,
                    description: cardInfo.description,
                    buttons: cardInfo.buttons,
                });
            }
        } else {
            if (cardInfo.buttons.buttons.length > 0) {
                controller?.appContext.logWarn(
                    '[Viber] rich_media из нескольких карточек не поддерживает общую кнопку карточки — используйте image.button или ctx.buttons.',
                );
            }
            const size = getCardSize(countImage);
            for (let i = 0; i < countImage; i++) {
                const image = validImages[i];
                if (!image) {
                    break;
                }
                objects.push(
                    getElement(image, size.columns, size.rows, controller, {
                        // Заголовок и описание карточки — один раз, в первой ячейке,
                        // чтобы не повторять их в каждой карточке галереи.
                        title: i === 0 ? cardInfo.title : null,
                        description: i === 0 ? cardInfo.description : null,
                        buttons: null,
                    }),
                );
            }
        }
    }
    return objects;
}
