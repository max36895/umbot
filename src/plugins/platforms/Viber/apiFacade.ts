/**
 * API-фасад Viber для `controller.api`.
 *
 * Даёт бизнес-логике единый контракт `IControllerApi`, но сам Viber его
 * ограничивает (см. makeViberApi): Bot API Viber отправляет медиа только по
 * публичному URL с обязательным `size`, который фасад знать не может.
 */

import type { BotController, IControllerApi, TApiMethod } from '../../../controller';
import { BotUnsupportedError } from '../../../core/utils/errors';

/**
 * Создаёт API-фасад Viber для контроллера.
 *
 * Viber Bot API отправляет медиа только по публичному URL с обязательным
 * `size` (фактический размер файла в байтах), который фасад знать не может —
 * поэтому методы медиа возвращают warn/null; для медиа используется
 * `controller.card` (адаптер сам строит rich_media по URL картинки).
 *
 * Публично реэкспортируется из umbot/plugins.
 */
export function makeViberApi(controller: BotController): IControllerApi {
    const warn = (method: string, reason: string): null => {
        controller.appContext?.logWarn(
            `controller.api.${method}(): ${reason} Используйте controller.card / ViberRequest напрямую.`,
        );
        return null;
    };
    return {
        async sendPhoto(): Promise<Record<string, unknown> | null> {
            return warn('sendPhoto', 'Viber принимает медиа только по URL с обязательным size.');
        },
        async sendDocument(): Promise<Record<string, unknown> | null> {
            return warn('sendDocument', 'Viber принимает файлы только по URL с обязательным size.');
        },
        async sendOutgoingDocument(file): Promise<boolean> {
            if (file.url === undefined) {
                throw new BotUnsupportedError(
                    'sendDocument(): Viber поддерживает только документы по публичному URL.',
                );
            }
            const { getDocumentUrl } =
                require('../Base/outgoingDocument') as typeof import('../Base/outgoingDocument');
            const url = getDocumentUrl(file);
            if (!url) {
                controller.appContext?.logWarn(
                    'controller.api.sendOutgoingDocument(): Viber принимает файл по http(s)-URL с фактическим размером от 1 байта до 50 МБ.',
                );
                return false;
            }
            if (!controller.userId) {
                controller.appContext?.logWarn(
                    'controller.api.sendOutgoingDocument(): у текущего запроса Viber нет получателя — отправка невозможна.',
                );
                return false;
            }
            const { ViberRequest } =
                require('../API/ViberRequest') as typeof import('../API/ViberRequest');
            const result = await new ViberRequest(controller.appContext).sendFile(
                String(controller.userId),
                url.href,
                {
                    size: file.size,
                    ...(file.caption ? { text: file.caption } : {}),
                    ...(file.filename === undefined ? {} : { file_name: file.filename }),
                },
            );
            return result !== null;
        },
        async sendAudio(): Promise<Record<string, unknown> | null> {
            return warn('sendAudio', 'в Bot API Viber нет аудиосообщений (только file/video).');
        },
        async sendVideo(): Promise<Record<string, unknown> | null> {
            return warn('sendVideo', 'Viber принимает видео только по URL с обязательным size.');
        },
        async answerCallback(): Promise<Record<string, unknown> | null> {
            return warn('answerCallback', 'в Viber нет callback-кнопок.');
        },
        can(_method: TApiMethod): boolean {
            // Viber не поддерживает ни один метод фасада без URL+size.
            return false;
        },
    };
}
