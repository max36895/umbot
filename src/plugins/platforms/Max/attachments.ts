import type { BotController } from '../../../controller/BotController';
import type {
    IAttachment,
    IAttachmentDownloadOptions,
    TAttachmentKind,
} from '../../../core/interfaces/IAttachment';
import { asNumber, asString, downloadAttachmentFile, makeAttachment } from '../Base/attachmentFile';
import { T_MAX_APP } from './constants';
import type { IMaxRequestContent } from './interfaces/IMaxPlatform';

/**
 * Вложения MAX: payload изображения несёт `token` (и иногда прямую ссылку
 * `url`) — загрузка возможна только по прямой ссылке из payload.
 */
export function maxAttachments(controller: BotController): IAttachment[] {
    const message = (controller.requestObject as IMaxRequestContent | null)?.message?.body;
    const raw = message?.attachments;
    // MAX допускает одиночный объект вместо массива (IMaxMessageBody):
    // без нормализации такое вложение терялось.
    const attachments = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
    if (attachments.length === 0) {
        return [];
    }
    const appContext = controller.appContext;
    const result: IAttachment[] = [];
    for (const item of attachments) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const attachment = item as Record<string, unknown>;
        const payload =
            attachment.payload && typeof attachment.payload === 'object'
                ? (attachment.payload as Record<string, unknown>)
                : {};
        const url = asString(payload.url);
        const kind = maxAttachmentKind(asString(attachment.type));
        const loader = url
            ? (options: IAttachmentDownloadOptions): Promise<Buffer | null> =>
                  downloadAttachmentFile(appContext, url, options)
            : null;
        // Имя и размер MAX кладёт на уровень вложения (FileAttachment), а не в
        // payload; без них документ терял метаданные общего контракта.
        result.push(
            makeAttachment(
                T_MAX_APP,
                {
                    kind,
                    native: attachment,
                    url,
                    fileName: asString(attachment.filename),
                    fileSize: asNumber(attachment.size),
                },
                loader,
            ),
        );
    }
    return result;
}

/** Тип MAX → категория вложения; неизвестный тип — `unknown`. */
function maxAttachmentKind(type: string | null): TAttachmentKind {
    switch (type) {
        case 'image':
            return 'photo';
        case 'audio':
            return 'voice';
        case 'video':
            return 'video';
        case 'file':
            return 'document';
        default:
            return 'unknown';
    }
}
