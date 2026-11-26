import type { BotController } from '../../../controller/BotController';
import type { IAttachment, IAttachmentDownloadOptions } from '../../../core/interfaces/IAttachment';
import { asNumber, asString, downloadAttachmentFile, makeAttachment } from '../Base/attachmentFile';
import { T_VIBER } from './constants';
import type { IViberContent } from './interfaces/IViberPlatform';

/**
 * Вложения Viber: picture, video и file несут прямую ссылку в `media`.
 */
export function viberAttachments(controller: BotController): IAttachment[] {
    const message = (controller.requestObject as IViberContent | null)?.message;
    if (!message) {
        return [];
    }
    const appContext = controller.appContext;
    const url = asString(message.media);
    const loader = url
        ? (options: IAttachmentDownloadOptions): Promise<Buffer | null> =>
              downloadAttachmentFile(appContext, url, options)
        : null;
    switch (asString(message.type)) {
        case 'picture':
            return [makeAttachment(T_VIBER, { kind: 'photo', native: message, url }, loader)];
        case 'video':
            return [
                makeAttachment(
                    T_VIBER,
                    { kind: 'video', native: message, url, fileSize: asNumber(message.size) },
                    loader,
                ),
            ];
        case 'file':
            return [
                makeAttachment(
                    T_VIBER,
                    {
                        kind: 'document',
                        native: message,
                        url,
                        fileName: asString(message.file_name),
                        fileSize: asNumber(message.size),
                    },
                    loader,
                ),
            ];
        default:
            return [];
    }
}
