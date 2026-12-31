import type { BotController } from '../../../controller/BotController';
import type { ITelegramParams, TTelegramChatId } from './interfaces/ITelegramPlatform';
import { T_TELEGRAM, TG_CALLBACK_ESCAPE, TG_TEXT_BUTTON_TOKEN } from './constants';
import { getPlatformRequestData } from '../Base/utils';

/** Экранируем только индексы текстовых кнопок и их уже экранированные варианты. */
export function needsCallbackEscape(data: string): boolean {
    let offset = 0;
    while (data.startsWith(TG_CALLBACK_ESCAPE, offset)) {
        offset += TG_CALLBACK_ESCAPE.length;
    }
    return TG_TEXT_BUTTON_TOKEN.test(data.slice(offset));
}

/** Снимает один уровень экранирования, сохраняя старые данные с ведущими нулями. */
export function decodeCallbackData(data: string): string {
    return data.startsWith(TG_CALLBACK_ESCAPE) && needsCallbackEscape(data)
        ? data.slice(TG_CALLBACK_ESCAPE.length)
        : data;
}

/**
 * Возвращает ID чата, в котором нужно отправить сообщение или медиа.
 * Для проактивной отправки адресат — аргумент send() (`platformOptions.chatId`),
 * а не чат входящего запроса этого контроллера.
 * @param controller Контроллер текущей отправки
 * @returns ID чата для методов Telegram Bot API
 */
export function getTelegramChatId(controller: BotController): TTelegramChatId {
    const requestData = getPlatformRequestData<{ chatId?: TTelegramChatId }>(
        controller,
        T_TELEGRAM,
    );
    return (
        controller.platformOptions.isProactive
            ? (controller.platformOptions.chatId ?? controller.userId)
            : (requestData.chatId ?? controller.userId)
    ) as TTelegramChatId;
}

/**
 * Общая адресация текстовых и медиаответов Telegram: тема и цитируемое сообщение.
 * @param controller Контроллер с адресом ответа
 * @returns Параметры Bot API либо null без темы и цитирования
 */
export function getMessageAddressParams(controller: BotController): ITelegramParams | null {
    const threadId = controller.threadId;
    const replyTo = controller.platformOptions.replyToMessageId;
    if (threadId == null && replyTo === undefined) {
        return null;
    }
    // Telegram принимает оба поля только целыми числами: приводим и отфильтровываем
    // битые значения (например, строковый messageId из сохранённой IMessageRef)
    const thread = threadId == null ? NaN : Number(threadId);
    const reply = replyTo === undefined ? NaN : Number(replyTo);
    if (Number.isNaN(thread) && Number.isNaN(reply)) {
        return null;
    }
    const params: ITelegramParams = {};
    if (!Number.isNaN(thread)) {
        params.message_thread_id = thread;
    }
    if (!Number.isNaN(reply)) {
        params.reply_parameters = JSON.stringify({ message_id: reply });
    }
    return params;
}

/**
 * Сохраняет ID первого сообщения при отправке медиа вне getContent адаптера.
 * @param controller Контроллер отправки
 * @param result Ответ Bot API
 */
export function rememberSentMessage(controller: BotController, result: unknown): void {
    if (controller.platformOptions.sentMessageId !== undefined) {
        return;
    }
    const id = controller.appContext.platforms[T_TELEGRAM]?.getSentMessageId?.(result);
    if (id !== null && id !== undefined) {
        controller.platformOptions.sentMessageId = id;
    }
}
