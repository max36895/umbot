/**
 * Построение карточек Telegram: одиночное фото с подписью/клавиатурой, медиагруппа
 * для галереи и текстовые сообщения для карточек без изображения.
 */
import { Buttons } from '../../../components/button/Buttons';
import { BotController } from '../../../controller/BotController';
import { ICardInfo } from '../../../core/interfaces/IBot';
import { ImageTokens } from '../../../models/ImageTokens';
import { Text } from '../../../utils/standard/Text';

import { TelegramRequest } from '../API/TelegramRequest';
import {
    ITelegramKeyboard,
    ITelegramMedia,
    ITelegramParams,
    ITelegramResult,
} from './interfaces/ITelegramPlatform';
import { getChatText, getImageToken, cacheMediaToken, consumeUploadRate } from '../Base/utils';
import { T_TELEGRAM } from './constants';
import { buttonProcessing } from './Button';
import { getMessageAddressParams, getTelegramChatId, rememberSentMessage } from './utils';

const MAX_TELEGRAM_MEDIA_GROUP_ITEMS = 10;
const TELEGRAM_CAPTION_MAX_LENGTH = 1024;
const TELEGRAM_MESSAGE_MAX_LENGTH = 4096;

/**
 * Склеивает заголовок и описание карточки в подпись Telegram.
 * @param title Заголовок
 * @param desc Описание
 * @returns Текст подписи (пустая строка, если оба пусты)
 */
function buildCaption(title: string | null | undefined, desc: string | null | undefined): string {
    const parts: string[] = [];
    if (title) {
        parts.push(title);
    }
    if (desc) {
        parts.push(desc);
    }
    return Text.resize(parts.join('\n'), TELEGRAM_CAPTION_MAX_LENGTH);
}

/**
 * Есть ли у изображения собственные кнопки.
 * @param image Изображение карточки
 * @returns true, если задана хотя бы одна кнопка элемента
 */
function hasOwnButtons(image: ICardInfo['images'][number]): boolean {
    return Boolean(image.button && image.button.buttons.length > 0);
}

/**
 * Есть ли у изображения источник: токен или путь/URL.
 * @param image Изображение карточки
 * @returns true, если карточку можно отправить фото
 */
function hasImageSource(image: ICardInfo['images'][number]): boolean {
    return Boolean(image.imageToken || image.imageDir);
}

/**
 * Строит inline/reply клавиатуру Telegram из универсальных кнопок.
 * @param controller Контроллер приложения
 * @param buttons Коллекция кнопок
 * @returns Клавиатура или null
 */
function getKeyboard(
    controller: BotController,
    buttons: Buttons | null | undefined,
): ITelegramKeyboard | null {
    if (!buttons || buttons.buttons.length === 0) {
        return null;
    }
    return buttonProcessing(buttons.buttons, controller.appContext);
}

/**
 * Собирает параметры запроса: адрес (тема/цитирование) и клавиатуру.
 * @param controller Контроллер приложения
 * @param keyboard Клавиатура или null
 * @returns Параметры для метода Telegram API
 */
function buildParams(
    controller: BotController,
    keyboard: ITelegramKeyboard | null,
): ITelegramParams | null {
    const address = getMessageAddressParams(controller);
    if (!keyboard) {
        return address;
    }
    return {
        ...(address ?? {}),
        reply_markup: JSON.stringify(keyboard),
    };
}

/**
 * Клавиатура карточки: кнопки элемента, а при их отсутствии — общие кнопки
 * карточки (только когда карточка одиночная/показывается одна).
 * @param controller Контроллер приложения
 * @param image Изображение карточки
 * @param cardInfo Данные карточки
 * @param allowCardFallback Разрешить общую кнопку карточки
 * @returns Клавиатура или null
 */
function getCardKeyboard(
    controller: BotController,
    image: ICardInfo['images'][number],
    cardInfo: ICardInfo,
    allowCardFallback: boolean,
): ITelegramKeyboard | null {
    if (hasOwnButtons(image)) {
        return getKeyboard(controller, image.button);
    }
    return allowCardFallback ? getKeyboard(controller, cardInfo.buttons) : null;
}

/**
 * Глобальная клавиатура `controller.buttons` — используется, когда текст пуст,
 * иначе Telegram не отправит сообщение с клавиатурой.
 * @param controller Контроллер приложения
 * @returns Клавиатура или null
 */
function getGlobalKeyboard(controller: BotController): ITelegramKeyboard | null {
    if (!controller.isButtonsInit()) {
        return null;
    }
    return getKeyboard(controller, controller.buttons);
}

/**
 * Отправляет одиночное фото; при ошибке API отмечает недоставку в контроллере,
 * чтобы `bot.send()` вернул `false` (как `BasePlatform.checkSendResult` для текста).
 * @param controller Контроллер приложения
 * @param photo Локальный путь, URL или file_id
 * @param caption Подпись к фото
 * @param params Параметры запроса; без них берутся адресные (тема/цитирование)
 * @returns Ответ Telegram API либо `null` при ошибке
 */
async function sendPhotoChecked(
    controller: BotController,
    photo: string,
    caption: string | undefined,
    params?: ITelegramParams | null,
): Promise<ITelegramResult | null> {
    const requestParams = params ?? getMessageAddressParams(controller);
    const result = await new TelegramRequest(controller.appContext).sendPhoto(
        getTelegramChatId(controller),
        photo,
        caption,
        requestParams,
    );
    rememberSentMessage(controller, result);
    if (!result) {
        controller.platformOptions.sendFailed = true;
    }
    return result;
}

/**
 * Отправляет текстовое сообщение карточки (например, text-only элемент).
 * @param controller Контроллер приложения
 * @param text Текст сообщения
 * @param params Параметры запроса
 */
async function sendCardMessage(
    controller: BotController,
    text: string,
    params: ITelegramParams | null,
): Promise<void> {
    const result = await new TelegramRequest(controller.appContext).sendMessage(
        getTelegramChatId(controller),
        Text.resize(text, TELEGRAM_MESSAGE_MAX_LENGTH),
        params,
    );
    rememberSentMessage(controller, result);
    if (!result) {
        controller.platformOptions.sendFailed = true;
    }
}

/**
 * Получение токена, необходимого для отображения картинок в карточке Телеграм
 * @param controller Контроллер приложения
 * @param path Путь до картинки
 * @param caption Заголовок для картинки
 * @param params Дополнительные параметры sendPhoto (клавиатура/адрес)
 * @param sendCached Отправлять фото при попадании в кэш. Для предзагрузки укажите `false`.
 * @returns file_id отправленного фото либо `null` при ошибке отправки/сохранения
 */
export async function getImageInDB(
    controller: BotController,
    path: string,
    caption: string,
    params?: ITelegramParams | null,
    sendCached = true,
): Promise<string | null> {
    let isCbCalled = false;
    const result = await getImageToken(path, T_TELEGRAM, controller, async (model: ImageTokens) => {
        // Отправка фото для получения file_id — дополнительный вызов Bot API.
        // Проактивную отправку уже учитывает #sendChatContent (один слот на карточку).
        if (controller.platformOptions.isProactive !== true) {
            consumeUploadRate(controller, T_TELEGRAM, 1);
        }
        const photo = await sendPhotoChecked(controller, path, caption || undefined, params);
        isCbCalled = true;

        if (photo?.ok && photo.result?.photo?.length) {
            const lastPhoto = photo.result.photo.at(-1);
            if (lastPhoto) {
                model.imageToken = lastPhoto.file_id;
                await cacheMediaToken(model, controller);
                return model.imageToken;
            }
        }
        return null;
    });

    if (sendCached && !isCbCalled && result) {
        await sendPhotoChecked(controller, result, caption || undefined, params);
    }

    return result;
}

/**
 * Отправляет один элемент карточки: фото (через кэш/загрузку) или текстовое сообщение.
 * @param controller Контроллер приложения
 * @param image Изображение карточки
 * @param caption Подпись/текст элемента
 * @param params Параметры запроса
 */
async function sendCardItem(
    controller: BotController,
    image: ICardInfo['images'][number],
    caption: string,
    params: ITelegramParams | null,
): Promise<void> {
    if (!hasImageSource(image)) {
        if (caption) {
            await sendCardMessage(controller, caption, params);
        }
        return;
    }
    if (!image.imageToken) {
        if (image.imageDir) {
            await getImageInDB(controller, image.imageDir, caption, params);
        }
        return;
    }
    await sendPhotoChecked(controller, image.imageToken, caption || undefined, params);
}

/** Отправляет единственный элемент медиагруппы обычным sendPhoto. */
async function sendSingleMediaGroupItem(
    controller: BotController,
    media: ITelegramMedia,
): Promise<null> {
    // Префикс attach:// нужен только для FormData в sendMediaGroup:
    // sendPhoto ожидает локальный путь, URL или file_id.
    const photo = media.media.startsWith('attach://')
        ? media.media.replace('attach://', '')
        : media.media;
    await sendPhotoChecked(controller, photo, media.caption || undefined);
    return null;
}

/**
 * Собирает медиа-группу (sendMediaGroup) из нескольких изображений карточки.
 *
 * Telegram API требует 2–10 элементов: если после фильтрации остался один,
 * он уходит одиночной sendPhoto, и функция возвращает null (в ответе карточки нет).
 *
 * @param cardInfo Информация о карточке
 * @param controller Контроллер приложения
 * @param useCardHeader Подставлять заголовок и описание карточки в первую подпись
 * @param omitFirstCaption Убрать подпись первого изображения (его текст уже ушёл с клавиатурой)
 * @returns Массив медиа-объектов (2–10) либо `null`, если элемент один (ушёл sendPhoto) или картинок нет
 */
async function getMediaGroup(
    cardInfo: ICardInfo,
    controller: BotController,
    useCardHeader: boolean = true,
    omitFirstCaption: boolean = false,
): Promise<ITelegramMedia[] | null> {
    const object: ITelegramMedia[] = [];
    if (cardInfo.images.length > MAX_TELEGRAM_MEDIA_GROUP_ITEMS) {
        controller.appContext.logWarn(
            `[Telegram] Медиа-группа ограничена ${MAX_TELEGRAM_MEDIA_GROUP_ITEMS} изображениями; ` +
                `лишние изображения (${cardInfo.images.length - MAX_TELEGRAM_MEDIA_GROUP_ITEMS}) пропущены.`,
        );
    }
    for (
        let i = 0;
        i < cardInfo.images.length && object.length < MAX_TELEGRAM_MEDIA_GROUP_ITEMS;
        i++
    ) {
        const image = cardInfo.images[i];
        if (!image) {
            break;
        }
        let field: string | null;
        if (!image.imageToken) {
            if (image.imageDir) {
                field = Text.isUrl(image.imageDir) ? image.imageDir : `attach://${image.imageDir}`;
            } else {
                controller.appContext.logWarn(
                    '[Telegram] У изображения не заданы ни imageToken, ни imageDir — элемент пропущен.',
                );
                continue;
            }
        } else {
            field = image.imageToken;
        }
        const isFirst = object.length === 0 && useCardHeader;
        const suppressed = i === 0 && omitFirstCaption;
        object.push({
            type: 'photo',
            media: field,
            caption: suppressed
                ? ''
                : buildCaption(
                      image.title || (isFirst ? cardInfo.title : null),
                      image.desc || (isFirst ? cardInfo.description : null),
                  ),
        });
    }
    // Telegram API требует 2-10 элементов для sendMediaGroup.
    // Если после фильтрации осталось < 2 элементов — отправляем через sendPhoto.
    if (object.length === 1) {
        const media = object[0];
        return media ? await sendSingleMediaGroupItem(controller, media) : null;
    }
    return object;
}

/**
 * Разбивает абзацы текста карточки на сообщения в пределах лимита Telegram (4096).
 * Один слишком длинный абзац обрезается с предупреждением, чтобы не потерять его молча.
 * @param parts Абзацы текста
 * @param controller Контроллер приложения для логирования
 * @returns Тексты сообщений
 */
function splitCardMessages(parts: string[], controller: BotController): string[] {
    const messages: string[] = [];
    let current = '';
    for (const part of parts) {
        let piece = part;
        if (piece.length > TELEGRAM_MESSAGE_MAX_LENGTH) {
            controller.appContext.logWarn(
                `[Telegram] Текст карточки длиннее ${TELEGRAM_MESSAGE_MAX_LENGTH} символов и обрезан.`,
            );
            piece = Text.resize(piece, TELEGRAM_MESSAGE_MAX_LENGTH);
        }
        if (!current) {
            current = piece;
            continue;
        }
        if (current.length + 2 + piece.length <= TELEGRAM_MESSAGE_MAX_LENGTH) {
            current += `\n\n${piece}`;
        } else {
            messages.push(current);
            current = piece;
        }
    }
    if (current) {
        messages.push(current);
    }
    return messages;
}

/**
 * Отправляет карточки без изображения одним или несколькими сообщениями
 * (лимит Telegram — 4096 символов на сообщение) с общей клавиатурой карточки.
 * Если у элементов есть собственные кнопки, они уходят отдельными сообщениями
 * в {@link sendPerItemCards}.
 * @param controller Контроллер приложения
 * @param cardInfo Данные карточки
 * @param hasText Есть ли основной текст ответа
 */
async function sendTextOnlyCards(
    controller: BotController,
    cardInfo: ICardInfo,
    hasText: boolean,
): Promise<void> {
    if (cardInfo.images.some((image) => hasOwnButtons(image))) {
        await sendPerItemCards(controller, cardInfo, hasText);
        return;
    }
    const lines: string[] = [];
    if (cardInfo.title) {
        lines.push(cardInfo.title);
    }
    if (cardInfo.description) {
        lines.push(cardInfo.description);
    }
    for (const image of cardInfo.images) {
        const title = image.title?.trim() ?? '';
        const desc = image.desc?.trim() ?? '';
        if (title && desc) {
            lines.push(`${title}\n${desc}`);
        } else if (title) {
            lines.push(title);
        } else if (desc) {
            lines.push(desc);
        }
    }
    const messages = splitCardMessages(lines, controller);
    if (messages.length === 0) {
        return;
    }
    const keyboard =
        getKeyboard(controller, cardInfo.buttons) ??
        (hasText ? null : getGlobalKeyboard(controller));
    for (let i = 0; i < messages.length; i++) {
        await sendCardMessage(
            controller,
            messages[i] as string,
            buildParams(controller, i === messages.length - 1 ? keyboard : null),
        );
    }
}

/**
 * Элемент списка карточек, пригодный к отправке отдельным сообщением.
 */
interface ITelegramCardItem {
    image: ICardInfo['images'][number];
    caption: string;
    ownKeyboard: ITelegramKeyboard | null;
}

/**
 * Отбирает элементы списка, которые реально можно отправить (есть источник
 * изображения или непустая подпись). Пустые элементы пропускаются.
 * @param controller Контроллер приложения
 * @param cardInfo Данные карточки
 * @param images Изображения карточки
 * @returns Отправляемые элементы с подписями и собственными клавиатурами
 */
function collectCardItems(
    controller: BotController,
    cardInfo: ICardInfo,
    images: ICardInfo['images'],
): ITelegramCardItem[] {
    const items: ITelegramCardItem[] = [];
    for (const image of images) {
        if (!image) {
            continue;
        }
        const title = image.title || cardInfo.title || '';
        const desc = image.desc || cardInfo.description || '';
        const caption = buildCaption(title, desc);
        if (!hasImageSource(image) && !caption) {
            continue;
        }
        items.push({
            image,
            caption,
            ownKeyboard: getCardKeyboard(controller, image, cardInfo, false),
        });
    }
    return items;
}

/**
 * Индекс последнего элемента без собственной клавиатуры, кроме исключённого.
 * @param items Элементы списка
 * @param exclude Индекс, который нужно пропустить (-1 — нет)
 * @returns Индекс или -1
 */
function findLastFreeKeyboardIndex(items: ITelegramCardItem[], exclude: number = -1): number {
    for (let i = items.length - 1; i >= 0; i--) {
        if (i !== exclude && !items[i]?.ownKeyboard) {
            return i;
        }
    }
    return -1;
}

/**
 * Распределяет общую кнопку карточки и глобальную клавиатуру по свободным
 * отправляемым элементам: общая кнопка — на последний без своей, глобальная —
 * на следующий свободный, чтобы клавиатуры не терялись на пустых элементах.
 * @param controller Контроллер приложения
 * @param items Отправляемые элементы
 * @param cardKeyboard Общая клавиатура карточки или null
 * @param globalKeyboard Глобальная клавиатура или null
 * @returns Клавиатура для каждого элемента
 */
function assignPerItemKeyboards(
    controller: BotController,
    items: ITelegramCardItem[],
    cardKeyboard: ITelegramKeyboard | null,
    globalKeyboard: ITelegramKeyboard | null,
): Array<ITelegramKeyboard | null> {
    const keyboards = items.map((item) => item.ownKeyboard);
    let cardKeyboardIndex = -1;
    if (cardKeyboard) {
        cardKeyboardIndex = findLastFreeKeyboardIndex(items);
        if (cardKeyboardIndex === -1) {
            controller.appContext.logWarn(
                '[Telegram] Общая кнопка карточки не отправлена: у всех элементов уже есть собственные кнопки.',
            );
        } else {
            keyboards[cardKeyboardIndex] = cardKeyboard;
        }
    }
    if (globalKeyboard) {
        const globalKeyboardIndex = findLastFreeKeyboardIndex(items, cardKeyboardIndex);
        if (globalKeyboardIndex !== -1) {
            keyboards[globalKeyboardIndex] = globalKeyboard;
        } else if (!cardKeyboard) {
            controller.appContext.logWarn(
                '[Telegram] Глобальная клавиатура не отправлена: у всех элементов карточки есть собственные кнопки.',
            );
        }
    }
    return keyboards;
}

/**
 * Отправляет каждый элемент списка отдельным сообщением с его кнопкой.
 * Общая кнопка карточки вешается на последний реально отправляемый элемент
 * без собственной кнопки; глобальная клавиатура — на последний свободный элемент.
 * @param controller Контроллер приложения
 * @param cardInfo Данные карточки
 * @param hasText Есть ли основной текст ответа
 */
async function sendPerItemCards(
    controller: BotController,
    cardInfo: ICardInfo,
    hasText: boolean,
): Promise<void> {
    const items = collectCardItems(controller, cardInfo, cardInfo.images);
    const keyboards = assignPerItemKeyboards(
        controller,
        items,
        getKeyboard(controller, cardInfo.buttons),
        !hasText ? getGlobalKeyboard(controller) : null,
    );
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item) {
            continue;
        }
        await sendCardItem(
            controller,
            item.image,
            item.caption,
            buildParams(controller, keyboards[i] ?? null),
        );
    }
}

/**
 * Отправляет одиночную карточку (showOne или единственное изображение).
 * @param cardInfo Информация о карточке
 * @param controller Контроллер приложения
 * @param hasText Есть ли основной текст ответа
 */
async function sendSingleCard(
    cardInfo: ICardInfo,
    controller: BotController,
    hasText: boolean,
): Promise<void> {
    const image = cardInfo.images[0];
    if (!image) {
        return;
    }
    const title = image.title || cardInfo.title || '';
    const desc = image.desc || cardInfo.description || '';
    const caption = buildCaption(title, desc);
    let keyboard = getCardKeyboard(controller, image, cardInfo, true);
    if (!keyboard && !hasText) {
        keyboard = getGlobalKeyboard(controller);
    }
    const params = buildParams(controller, keyboard);
    if (!hasImageSource(image)) {
        if (caption) {
            await sendCardMessage(controller, caption, params);
        }
        return;
    }
    if (!image.imageToken) {
        if (image.imageDir) {
            await getImageInDB(controller, image.imageDir, caption, params);
        }
        return;
    }
    await sendPhotoChecked(controller, image.imageToken, caption || undefined, params);
}

/**
 * Отправляет общую клавиатуру карточки (или глобальную при отсутствии текста)
 * отдельным текстовым сообщением перед медиагруппой.
 * @param controller Контроллер приложения
 * @param cardInfo Данные карточки
 * @param hasText Есть ли основной текст ответа
 * @returns Признак отправки и нужно ли убрать подпись первого изображения
 */
async function sendCardKeyboardMessage(
    controller: BotController,
    cardInfo: ICardInfo,
    hasText: boolean,
): Promise<{ sent: boolean; suppressFirstCaption: boolean }> {
    const cardKeyboard = getKeyboard(controller, cardInfo.buttons);
    const keyboard = cardKeyboard ?? (!hasText ? getGlobalKeyboard(controller) : null);
    if (!keyboard) {
        return { sent: false, suppressFirstCaption: false };
    }
    const cardText = buildCaption(cardInfo.title, cardInfo.description);
    // Без заголовка карточки берём текст первого изображения и убираем его
    // из подписи фото, чтобы один и тот же текст не ушёл дважды.
    const firstImageText = cardText
        ? ''
        : buildCaption(cardInfo.images[0]?.title, cardInfo.images[0]?.desc);
    const text = cardText || firstImageText;
    if (text) {
        await sendCardMessage(controller, text, buildParams(controller, keyboard));
        return { sent: true, suppressFirstCaption: Boolean(firstImageText) };
    }
    controller.appContext.logWarn(
        cardKeyboard
            ? '[Telegram] Общая кнопка карточки не отправлена: нет текста для отдельного сообщения.'
            : '[Telegram] Глобальная клавиатура не отправлена: нет текста для отдельного сообщения карточки.',
    );
    return { sent: false, suppressFirstCaption: false };
}

/**
 * Получает карточку для отображения в Telegram.
 * Асинхронный процессор — вызывать с `await` (см. Card.getCards).
 * @param cardInfo Информация о карточке
 * @param controller Контроллер приложения
 * @returns {Promise<ITelegramMedia[] | null>} Массив медиа-объектов (для sendMediaGroup) либо `null` — одиночное фото/список отправлены внутри
 * @example
 * ```ts
 * // Одиночная картинка уходит sendPhoto и возвращает null;
 * // 2+ картинок без кнопок — массив для sendMediaGroup. Обязательно await:
 * const media = await cardProcessing(cardInfo, controller);
 * if (media) {
 *     await telegramApi.sendMediaGroup(chatId, media);
 * }
 * ```
 */
export async function cardProcessing(
    cardInfo: ICardInfo,
    controller: BotController,
): Promise<ITelegramMedia[] | null> {
    if (cardInfo.images.length === 0) {
        return null;
    }
    const hasText = Boolean(getChatText(controller.text, controller.tts, controller));
    const isSingle = cardInfo.showOne === true || cardInfo.images.length === 1;
    try {
        if (isSingle) {
            await sendSingleCard(cardInfo, controller, hasText);
            return null;
        }
        if (cardInfo.images.every((image) => !hasImageSource(image))) {
            await sendTextOnlyCards(controller, cardInfo, hasText);
            return null;
        }
        // Карточки без изображения, но с текстом, нельзя положить в медиагруппу —
        // отправляем список поштучно, чтобы не потерять их содержимое и кнопки.
        // Пустые элементы без источника отбрасывает сам getMediaGroup с warn.
        const needPerItem = cardInfo.images.some(
            (image) =>
                hasOwnButtons(image) ||
                (!hasImageSource(image) && Boolean(image.title || image.desc)),
        );
        if (needPerItem) {
            await sendPerItemCards(controller, cardInfo, hasText);
            return null;
        }
        const keyboardMessage = await sendCardKeyboardMessage(controller, cardInfo, hasText);
        return await getMediaGroup(
            cardInfo,
            controller,
            !keyboardMessage.sent,
            keyboardMessage.suppressFirstCaption,
        );
    } catch (e) {
        // Медиа-сбой не должен ломать текстовый ответ пользователю.
        controller.appContext.logError(
            'Telegram.cardProcessing(): Произошла ошибка при загрузке изображения для Telegram',
            { error: e },
        );
        return null;
    }
}
