import type { BotController } from '../../../controller/BotController';
import type { IAttachment, IAttachmentDownloadOptions } from '../../../core/interfaces/IAttachment';
import { asNumber, asString, downloadAttachmentFile, makeAttachment } from '../Base/attachmentFile';
import { T_VK } from './constants';
import type { IVkRequestContent } from './interfaces/IVkPlatform';

/**
 * Вложения VK: у фото прямая ссылка есть в payload (самый крупный размер из
 * `sizes`). Документы и голосовые в payload ссылки не несут — их URL даёт
 * `messages.getById`; без этого вызова `download()` возвращает `null`.
 */
export function vkAttachments(controller: BotController): IAttachment[] {
    const message = (controller.requestObject as IVkRequestContent | null)?.object?.message;
    const attachments = message?.attachments;
    if (!Array.isArray(attachments)) {
        return [];
    }
    const appContext = controller.appContext;
    const result: IAttachment[] = [];
    for (const item of attachments) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const attachment = item as Record<string, unknown>;
        const type = asString(attachment.type) ?? 'unknown';
        const native = attachment[type] ?? attachment;
        if (type === 'photo' && typeof native === 'object' && native !== null) {
            const url = largestVkPhotoSize((native as Record<string, unknown>).sizes);
            result.push(
                makeAttachment(
                    T_VK,
                    { kind: 'photo', native, mimeType: 'image/jpeg', url },
                    url
                        ? (options: IAttachmentDownloadOptions): Promise<Buffer | null> =>
                              downloadAttachmentFile(appContext, url, options)
                        : null,
                ),
            );
            continue;
        }
        if (type === 'audio_message') {
            // Размер в payload VK не передаётся, длительность — это не байты;
            // URL даст messages.getById, без него загрузки нет.
            result.push(makeAttachment(T_VK, { kind: 'voice', native }, null));
            continue;
        }
        if (type === 'doc') {
            const document = native as Record<string, unknown> | null;
            result.push(
                makeAttachment(
                    T_VK,
                    {
                        kind: 'document',
                        native,
                        fileName: asString(document?.title),
                        // payload VK отдаёт `ext` («pdf»), а не MIME: подставлять
                        // расширение в mimeType нельзя — сравнение с
                        // 'application/pdf' было бы всегда ложным.
                        mimeType: null,
                        fileSize: asNumber(document?.size),
                    },
                    null,
                ),
            );
            continue;
        }
        if (type === 'video') {
            result.push(makeAttachment(T_VK, { kind: 'video', native }, null));
            continue;
        }
        result.push(makeAttachment(T_VK, { kind: 'unknown', native }, null));
    }
    return result;
}

/**
 * Самый крупный размер фото VK: `sizes` отсортированы по возрастанию, но
 * выбирать по ширине надёжнее, чем полагаться на порядок массива.
 */
function largestVkPhotoSize(sizes: unknown): string | null {
    if (!Array.isArray(sizes)) {
        return null;
    }
    let bestUrl: string | null = null;
    let bestWidth = -1;
    for (const size of sizes) {
        if (!size || typeof size !== 'object') {
            continue;
        }
        const entry = size as { url?: unknown; width?: unknown };
        const url = typeof entry.url === 'string' ? entry.url : null;
        const width = typeof entry.width === 'number' ? entry.width : -1;
        if (url && width > bestWidth) {
            bestUrl = url;
            bestWidth = width;
        }
    }
    return bestUrl;
}
