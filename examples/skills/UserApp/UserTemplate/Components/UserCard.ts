import { ICardInfo, Text, BotController } from 'umbot';
import { buttonProcessing, IButton } from './UserButton';

/**
 * Элемент карточки. Картинка необязательна: платформа умеет показывать
 * и текстовые элементы списка, поэтому формат не сводится к массиву URL.
 */
export interface ICardItem {
    /** Заголовок элемента. Максимум 128 символов */
    title: string;
    /** Описание элемента */
    description?: string;
    /** URL/путь или уже загруженный медиатокен */
    image?: string;
    /** Кнопка элемента */
    button?: IButton;
}

/**
 * Карточка в формате демо-платформы.
 */
export interface ICard {
    /** Элементы в порядке показа */
    items: ICardItem[];
    /** Общая кнопка под карточкой */
    button?: IButton;
    /** Заголовок карточки. Максимум 128 символов */
    caption?: string;
}

/**
 * Получает карточку в нужном формате
 * @param cardInfo Информация о карточке
 * @param controller Контроллер приложение. Стоит использовать когда необходима работа с бд или дополнительным контекстом
 * @returns
 */
export function cardProcessing(cardInfo: ICardInfo, controller: BotController): ICard | null {
    // imageDir — URL или локальный файл, imageToken — уже загруженный на
    // платформу медиатокен. Свой формат может принять оба; элемент без
    // картинки тоже допустим — это обычный текстовый пункт списка.
    const items: ICardItem[] = cardInfo.images.map((image) => {
        const src = image.imageDir ?? image.imageToken;
        const item: ICardItem = {
            title: Text.resize(image.title, 128),
            description: image.desc,
        };
        if (src) {
            item.image = src;
        }
        const itemButton = image.button?.getButtons(buttonProcessing)?.[0];
        if (itemButton) {
            item.button = itemButton;
        }
        return item;
    });
    if (!items.length) {
        return null;
    }
    if (cardInfo.showOne) {
        return { items: [items[0]] };
    }
    const result: ICard = {
        items,
        button: cardInfo.buttons.getButtons(buttonProcessing)?.[0],
    };
    if (cardInfo.title) {
        result.caption = Text.resize(cardInfo.title, 128);
    }
    return result;
}
