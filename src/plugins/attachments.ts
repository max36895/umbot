import type { BotController } from '../controller/BotController';
import type { IAttachment } from '../core/interfaces/IAttachment';

export type {
    IAttachment,
    IAttachmentDownloadOptions,
    TAttachmentKind,
} from '../core/interfaces/IAttachment';
export {
    asNumber,
    asString,
    downloadAttachmentFile,
    makeAttachment,
} from './platforms/Base/attachmentFile';

/**
 * Возвращает нормализованные вложения текущего запроса.
 *
 * Разбор выполняет зарегистрированный адаптер. Список пуст, если адаптер
 * не поддерживает вложения или во входящем сообщении их нет.
 *
 * @param controller Контроллер текущего запроса
 * @returns Вложения запроса; порядок — как в payload платформы
 *
 * @example
 * ```ts
 * import { getAttachments } from 'umbot/plugins';
 *
 * bot.addEvent('document', async (ctx) => {
 *     const [document] = getAttachments(ctx);
 *     // MIME передают не все платформы (VK/MAX отдают только имя): проверяйте
 *     // расширение или mimeType, если он есть.
 *     if (!document?.fileName?.toLowerCase().endsWith('.pdf')) {
 *         ctx.text = 'Жду PDF-файл';
 *         return;
 *     }
 *     const file = await document.download({ maxBytes: 10 * 1024 * 1024 });
 *     if (!file) {
 *         ctx.text = 'Файл слишком большой — пришлите до 10 МБ';
 *         return;
 *     }
 *     // file — Buffer с содержимым PDF
 * });
 * ```
 */
export function getAttachments(controller: BotController): IAttachment[] {
    const platform = controller.appType;
    if (!platform) {
        return [];
    }
    return controller.appContext.platforms[platform]?.getAttachments?.(controller) ?? [];
}
