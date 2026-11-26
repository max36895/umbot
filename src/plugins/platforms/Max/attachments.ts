import type { BotController } from '../../../controller/BotController';
import type {
    IAttachment,
    IAttachmentDownloadOptions,
    TAttachmentKind,
} from '../../../core/interfaces/IAttachment';
import { asString, downloadAttachmentFile, makeAttachment } from '../Base/attachmentFile';
import { T_MAX_APP } from './constants';
import type { IMaxRequestContent } from './interfaces/IMaxPlatform';

/**
 * Вложения MAX: payload изображения несёт `token` (и иногда прямую ссылку
 * `url`) — загрузка возможна только по прямой ссылке из payload.
 */
export function maxAttachments(controller: BotController): IAttachment[] {
    const message = (controller.requestObject as IMaxRequestContent | null)?.message?.body;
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
        result.push(makeAttachment(T_MAX_APP, { kind, native: attachment, url }, loader));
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
