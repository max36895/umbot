/**
 * Построение карточек MAX: загрузка изображений через /uploads и вложения до 12 элементов в сообщении.
 */
import { BotController } from '../../../controller/BotController';
import { ICardInfo } from '../../../core/interfaces/IBot';
import { ImageTokens } from '../../../models/ImageTokens';
import { Text } from '../../../utils/standard/Text';

import { MaxRequest, MAX_ATTACHMENTS } from '../API/MaxRequest';
import type { IMaxCard } from '../API/interfaces/IMaxAppApi';
import { getImageToken, cacheMediaToken, consumeUploadRate } from '../Base/utils';
import { T_MAX_APP } from './constants';

/**
 * Получение токена, необходимого для отображения картинок в карточке Max
 * @param controller Контроллер приложения
 * @param path Путь до картинки (URL возвращается как есть)
 * @returns Токен/URL изображения либо `null` при ошибке загрузки/сохранения
 */
export async function getImageInDB(
    controller: BotController,
    path: string,
): Promise<string | null> {
    if (Text.isUrl(path)) {
        return path;
    }
    return getImageToken(path, T_MAX_APP, controller, async (model: ImageTokens) => {
        // Cache miss: загрузка — лишний вызов API (POST /uploads), резервируем слот.
        consumeUploadRate(controller, T_MAX_APP, 1);
        const api = new MaxRequest(controller.appContext);
        const upload = await api.upload(path, 'image');
        // Кэшируем только токен вложения. upload.url — одноразовый адрес
        // загрузки (upload.do), а не ссылка на картинку: отправленный как
        // payload.url он давал битое вложение и навсегда оседал в кэше.
        if (upload?.token) {
            model.imageToken = upload.token;
            await cacheMediaToken(model, controller);
            return model.imageToken;
        }
        return null;
    });
}

/** Есть ли у карточки заголовки/описания/кнопки, которые MAX не отображает. */
function hasCardMetadata(cardInfo: ICardInfo): boolean {
    if (cardInfo.title || cardInfo.description || cardInfo.buttons.buttons.length) {
        return true;
    }
    return cardInfo.images.some((image) =>
        Boolean(image.title || image.desc || image.button?.buttons.length),
    );
}

/** Вложение MAX для токена или URL изображения. */
function createImageCard(token: string): IMaxCard {
    return {
        type: 'image',
        payload: {
            [Text.isUrl(token) ? 'url' : 'token']: token,
        },
    };
}

/** Загружает токен изображения, если он ещё не кэширован. */
async function ensureImageToken(
    image: ICardInfo['images'][number],
    controller: BotController,
): Promise<void> {
    if (!image.imageToken && image.imageDir) {
        // Над объектом изображения работает только текущая загрузка карточки.
        // eslint-disable-next-line require-atomic-updates
        image.imageToken = await getImageInDB(controller, image.imageDir);
    }
}

/**
 * Получает карточку для отображения в Max.
 * Асинхронный процессор — вызывать с `await` (см. Card.getCards).
 * @param cardInfo Информация о карточке
 * @param controller Контроллер приложения
 * @param limit Максимум изображений во вложениях: при клавиатуре адаптер
 *   передаёт `MAX_ATTACHMENTS - 1`, потому что она занимает один слот
 * @returns {Promise<IMaxCard[] | null>} Массив вложений-изображений (в т.ч. из одного элемента) либо `null`, если нечего отобразить
 * @example
 * ```ts
 * // Вложения-изображения для params.attachments. Обязательно await:
 * const attachments = await cardProcessing(cardInfo, controller);
 * if (attachments) {
 *     params.attachments = attachments;
 * }
 * ```
 */
export async function cardProcessing(
    cardInfo: ICardInfo,
    controller: BotController,
    limit: number = MAX_ATTACHMENTS,
): Promise<IMaxCard[] | null> {
    // Защита от пустого массива images при showOne=true
    if (cardInfo.images.length === 0) {
        return null;
    }
    if (hasCardMetadata(cardInfo)) {
        controller.appContext.logWarn(
            '[MAX] Карточки MAX передают только изображения: заголовки, описания и кнопки не поддерживаются и не отправляются.',
        );
    }
    if (cardInfo.images.length === 1 || cardInfo.showOne) {
        const firstImage = cardInfo.images[0];
        if (!firstImage) {
            return null;
        }
        await ensureImageToken(firstImage, controller);
        if (firstImage.imageToken) {
            return [createImageCard(firstImage.imageToken)];
        }
        controller.appContext.logWarn(
            `[MAX] Не удалось получить вложение для изображения "${firstImage.imageDir ?? ''}" — карточка не отправлена.`,
        );
    } else {
        const safeLimit = Number.isFinite(limit) ? Math.trunc(limit) : MAX_ATTACHMENTS;
        const maxItems = Math.max(0, Math.min(MAX_ATTACHMENTS, safeLimit));
        const elements: IMaxCard[] = [];
        let processed = 0;
        for (let i = 0; i < cardInfo.images.length && elements.length < maxItems; i++) {
            processed++;
            const image = cardInfo.images[i];
            if (!image) {
                break;
            }
            await ensureImageToken(image, controller);
            if (image.imageToken) {
                elements.push(createImageCard(image.imageToken));
            } else {
                controller.appContext.logWarn(
                    `[MAX] Не удалось получить вложение для изображения #${i} — элемент пропущен.`,
                );
            }
        }
        if (elements.length === maxItems && processed < cardInfo.images.length) {
            controller.appContext.logWarn(
                `[MAX] Вложение с изображениями ограничено ${maxItems} элементами; ` +
                    `не обработаны элементы после #${processed} (из ${cardInfo.images.length}).`,
            );
        }
        if (elements.length) {
            return elements;
        }
    }
    return null;
}
