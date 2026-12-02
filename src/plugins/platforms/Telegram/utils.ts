import type { BotController } from '../../../controller/BotController';
import type { ITelegramParams } from './interfaces/ITelegramPlatform';
import { T_TELEGRAM } from './constants';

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
