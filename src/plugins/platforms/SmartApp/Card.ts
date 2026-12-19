/**
 * Построение карточек SmartApp: list_card с image_cell_view/text_cell_view, только URL-изображения.
 */
import { IButtonType } from '../../../components/button/Button';
import { IImageType } from '../../../components/image/Image';
import { BotController } from '../../../controller/BotController';
import { ICardInfo } from '../../../core/interfaces/IBot';
import { Text } from '../../../utils/standard/Text';
import { buttonProcessing } from './Button';
import {
    ISberSmartAppCardItem,
    ISberSmartAppCard,
    ISberSmartAppItem,
    ISberSmartAppCardAction,
    ISberSmartAppSuggestionButton,
    ISberSmartImageParam,
} from './interfaces/ISmartAppPlatform';

function buttonCardProcessing(
    buttons: IButtonType[],
): ISberSmartAppSuggestionButton[] | ISberSmartAppCardAction | null {
    return buttonProcessing(buttons, true);
}

/**
 * Возвращает только явно заданную разработчиком подпись кнопки карточки.
 */
function getButtonTitle(
    image: IImageType<ISberSmartImageParam>,
    cardInfo?: ICardInfo,
    allowCardFallback: boolean = false,
): string {
    const buttonsSource =
        image.button && image.button.buttons.length > 0
            ? image.button
            : allowCardFallback && cardInfo && cardInfo.buttons.buttons.length > 0
              ? cardInfo.buttons
              : null;
    return Text.resize(buttonsSource?.buttons[0]?.title || '', 64);
}

/**
 * Возвращает кнопку элемента: собственную кнопку изображения или (для одиночной
 * карточки) общую кнопку карточки.
 * @param image Изображение карточки
 * @param cardInfo Данные карточки
 * @param allowCardFallback Разрешить общую кнопку карточки
 * @returns Кнопка действия SmartApp или null
 */
function getCardButton(
    image: IImageType<ISberSmartImageParam>,
    cardInfo: ICardInfo,
    allowCardFallback: boolean,
): ISberSmartAppCardAction | null {
    const source =
        image.button && image.button.buttons.length > 0
            ? image.button
            : allowCardFallback
              ? cardInfo.buttons
              : null;
    if (!source || source.buttons.length === 0) {
        return null;
    }
    return source.getButtons(buttonCardProcessing) as ISberSmartAppCardAction | null;
}

/**
 * Возвращает заголовок и описание элемента с fallback на карточку.
 * @param image Изображение карточки
 * @param cardInfo Данные карточки
 * @returns Заголовок и описание
 */
function getTitleDesc(
    image: IImageType<ISberSmartImageParam>,
    cardInfo?: ICardInfo,
    allowCardFallback: boolean = false,
): { title: string; desc: string } {
    return {
        title: image.title || (allowCardFallback ? cardInfo?.title : '') || '',
        desc: image.desc || (allowCardFallback ? cardInfo?.description : '') || '',
    };
}

/**
 * Возвращает кнопку элемента: собственную или общую кнопку карточки.
 * @param image Изображение карточки
 * @param cardInfo Данные карточки (если есть)
 * @param allowCardFallback Разрешить общую кнопку карточки
 * @returns Кнопка действия SmartApp или null
 */
function getItemButton(
    image: IImageType<ISberSmartImageParam>,
    cardInfo: ICardInfo | undefined,
    allowCardFallback: boolean,
): ISberSmartAppCardAction | null {
    if (cardInfo) {
        return getCardButton(image, cardInfo, allowCardFallback);
    }
    return (
        (image.button?.getButtons(buttonCardProcessing) as ISberSmartAppCardAction | null) ?? null
    );
}

/**
 * Подпись кнопки элемента: текст кнопки, затем явная подпись, заголовок или описание.
 * @param button Кнопка элемента
 * @param image Изображение карточки
 * @param cardInfo Данные карточки
 * @param title Заголовок
 * @param desc Описание
 * @returns Подпись или пустая строка
 */
function getButtonLabel(
    button: ISberSmartAppCardAction,
    image: IImageType<ISberSmartImageParam>,
    cardInfo: ICardInfo | undefined,
    title: string,
    desc: string,
    allowCardFallback: boolean,
): string {
    return button.text || getButtonTitle(image, cardInfo, allowCardFallback) || title || desc;
}

/**
 * Добавляет текстовую ячейку, если текст не пуст.
 * @param cells Ячейки карточки
 * @param text Текст ячейки
 * @param cell Готовая ячейка
 */
function pushTextCell(
    cells: ISberSmartAppCardItem[],
    text: string,
    cell: ISberSmartAppCardItem,
): void {
    if (text) {
        cells.push(cell);
    }
}

/**
 * Добавляет ячейку изображения для публичного URL.
 * @param cells Ячейки карточки
 * @param image Изображение карточки
 */
function pushImageCell(
    cells: ISberSmartAppCardItem[],
    image: IImageType<ISberSmartImageParam>,
): void {
    if (image.imageDir && Text.isUrl(image.imageDir)) {
        cells.push({
            type: 'image_cell_view',
            content: {
                url: image.imageDir,
            },
        });
    }
}

function getOneElement(
    image: IImageType<ISberSmartImageParam>,
    cardInfo?: ICardInfo,
): ISberSmartAppCardItem[] {
    const res: ISberSmartAppCardItem[] = [];
    const { title, desc } = getTitleDesc(image, cardInfo, true);
    pushImageCell(res, image);
    pushTextCell(res, title, {
        type: 'text_cell_view',
        paddings: { top: '6x', left: '8x', right: '8x' },
        content: {
            text: title,
            typeface: image.params.titleTypeface || 'title1',
            text_color: image.params.titleText_color || 'default',
        },
    });
    pushTextCell(res, desc, {
        type: 'text_cell_view',
        paddings: { top: '4x', left: '8x', right: '8x' },
        content: {
            text: desc,
            typeface: image.params.descTypeface || 'footnote1',
            text_color: image.params.descText_color || 'secondary',
        },
    });
    const button = getItemButton(image, cardInfo, true);
    if (button && !Array.isArray(button)) {
        const buttonTitle = getButtonLabel(button, image, cardInfo, title, desc, true);
        pushTextCell(res, buttonTitle, {
            type: 'text_cell_view',
            paddings: { top: '12x', left: '8x', right: '8x' },
            content: {
                actions: [button],
                text: buttonTitle,
                typeface: 'button1',
                text_color: 'brand',
            },
        });
    }
    return res;
}

/**
 * Формирует карточку только с изображением, не создавая отсутствующую подпись.
 */
function getImageOnlyItem(
    image: IImageType<ISberSmartImageParam>,
    button: ISberSmartAppCardAction | null,
): ISberSmartAppCardItem | null {
    if (!image.imageDir || !Text.isUrl(image.imageDir)) {
        return null;
    }
    return {
        type: 'image_cell_view',
        content: {
            url: image.imageDir,
            ...(button && !Array.isArray(button) ? { actions: [button] } : {}),
        },
    };
}

/**
 * Тексты элемента списка с fallback на заголовок кнопки.
 * @param image Изображение карточки
 * @returns Заголовок, описание и склеенный текст
 */
function getCardItemTexts(image: IImageType<ISberSmartImageParam>): {
    title: string;
    description: string;
    displayText: string;
} {
    const title = image.title || image.desc || getButtonTitle(image);
    const description = image.desc || image.title || getButtonTitle(image);
    return {
        title,
        description,
        displayText: title === description ? title : `${title}\n${description}`,
    };
}

/**
 * Левая часть элемента списка: заголовок и стили.
 * @param image Изображение карточки
 * @param displayText Текст элемента
 * @returns Объект simple_left_view
 */
function getLeftView(
    image: IImageType<ISberSmartImageParam>,
    displayText: string,
): NonNullable<ISberSmartAppCardItem['left']> {
    return {
        type: 'simple_left_view',
        icon_vertical_gravity: 'top',
        texts: {
            title: {
                text: displayText,
                typeface: image.params.titleTypeface || 'headline2',
                text_color: image.params.titleText_color || 'default',
                max_lines: image.params.titleMax_lines || image.params.descMax_lines || 0,
            },
        },
    };
}

/**
 * Иконка элемента списка для публичного URL.
 * @param image Изображение карточки
 * @returns Иконка или undefined
 */
function getLeftIcon(
    image: IImageType<ISberSmartImageParam>,
): NonNullable<ISberSmartAppCardItem['left']>['icon'] {
    if (!image.imageDir || !Text.isUrl(image.imageDir)) {
        return undefined;
    }
    return {
        address: {
            type: 'url',
            url: image.imageDir,
        },
        size: {
            width: 'xlarge',
            height: 'xlarge',
        },
        margins: {
            left: '0x',
            right: '6x',
        },
    };
}

function getCardItem(
    image: IImageType<ISberSmartImageParam>,
    showOne: boolean = false,
    cardInfo?: ICardInfo,
): ISberSmartAppCardItem | ISberSmartAppCardItem[] | null {
    if (showOne) {
        return getOneElement(image, cardInfo);
    }
    const allowFallback = cardInfo !== undefined && cardInfo.images.length === 1;
    const button = getItemButton(image, cardInfo, allowFallback);
    const { title, displayText } = getCardItemTexts(image);
    if (!title) {
        return getImageOnlyItem(image, button);
    }
    const left = getLeftView(image, displayText);
    const icon = getLeftIcon(image);
    if (icon) {
        left.icon = icon;
    }
    const cardItem: ISberSmartAppCardItem = {
        type: 'left_right_cell_view',
        paddings: {
            left: '4x',
            top: '4x',
            right: '4x',
            bottom: '4x',
        },
        left,
    };
    if (button && !Array.isArray(button)) {
        cardItem.actions = [button];
    }
    return cardItem;
}

/**
 * Получает карточку для отображения в Сбер SmartApp.
 * Синхронный процессор — `await` не требуется (см. Card.getCards).
 * @param cardInfo Информация о карточке
 * @returns Элемент items ({card}) с list_card либо `null`, если нечего отобразить
 */
export function cardProcessing(
    cardInfo: ICardInfo,
    controller?: BotController,
): ISberSmartAppItem | null {
    const countImage = cardInfo.images.length;
    if (countImage) {
        if (cardInfo.showOne) {
            const card: ISberSmartAppCard = {
                type: 'list_card',
            };
            card.cells = getCardItem(
                cardInfo.images[0] as IImageType<ISberSmartImageParam>,
                true,
                cardInfo,
            ) as ISberSmartAppCardItem[];
            return card.cells.length ? { card } : null;
        } else {
            if (countImage > 1 && cardInfo.buttons.buttons.length > 0) {
                controller?.appContext.logWarn(
                    '[SmartApp] Список карточек не поддерживает общую кнопку карточки — используйте image.button или ctx.buttons.',
                );
            }
            const card: ISberSmartAppCard = {
                type: 'list_card',
                cells: [],
            };
            if (cardInfo.title) {
                (card as Required<ISberSmartAppCard>).cells.push({
                    type: 'text_cell_view',
                    paddings: {
                        top: '4x',
                        left: '2x',
                        right: '2x',
                    },
                    content: {
                        text: cardInfo.title,
                        typeface: 'title1',
                        text_color: 'default',
                    },
                });
            }
            if (cardInfo.description) {
                (card as Required<ISberSmartAppCard>).cells.push({
                    type: 'text_cell_view',
                    paddings: {
                        top: '2x',
                        left: '2x',
                        right: '2x',
                    },
                    content: {
                        text: cardInfo.description,
                        typeface: 'body2',
                        text_color: 'secondary',
                    },
                });
            }
            cardInfo.images.forEach((image) => {
                const item = getCardItem(
                    image as IImageType<ISberSmartImageParam>,
                    false,
                    cardInfo,
                );
                if (item && !Array.isArray(item)) {
                    (card as Required<ISberSmartAppCard>).cells.push(item);
                }
            });
            return (card as Required<ISberSmartAppCard>).cells.length ? { card } : null;
        }
    }
    return null;
}
