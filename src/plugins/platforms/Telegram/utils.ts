import type { BotController } from '../../../controller/BotController';
import type { ITelegramParams } from './interfaces/ITelegramPlatform';
import { T_TELEGRAM } from './constants';

/**
 * Параметры темы для текстовых и медиаответов Telegram.
 * @param controller Контроллер с адресом темы
 * @returns Параметры Bot API либо null для сообщения без темы
 */
export function getThreadParams(controller: BotController): ITelegramParams | null {
    const threadId = controller.threadId;
    return threadId === null || threadId === undefined
        ? null
        : { message_thread_id: Number(threadId) };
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
