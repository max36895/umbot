import type { BotController } from '../../../controller/BotController';
import type {
    IAttachment,
    IAttachmentDownloadOptions,
    TAttachmentKind,
} from '../../../core/interfaces/IAttachment';
import {
    asNumber,
    asString,
    createAttachmentDownloadSignal,
    downloadAttachmentFileWithSignal,
    makeAttachment,
} from '../Base/attachmentFile';
import { T_TELEGRAM } from './constants';
import type { ITelegramContent } from './interfaces/ITelegramPlatform';

/**
 * Вложения Telegram: у каждого файла есть `file_id` — прямых ссылок в payload
 * нет. Загрузка: getFile → `file_path` → файл с сервера Telegram (до 20 МБ).
 */
export function telegramAttachments(controller: BotController): IAttachment[] {
    const update = controller.requestObject as ITelegramContent | null;
    const message =
        update?.message ??
        update?.channel_post ??
        update?.edited_message ??
        update?.edited_channel_post;
    const file = telegramFileField(message as Record<string, unknown> | undefined);
    if (!file) {
        return [];
    }
    const { kind, native, mimeType, fileName, fileSize, fileId } = file;
    return [
        makeAttachment(
            T_TELEGRAM,
            { kind, native, mimeType, fileName, fileSize },
            fileId
                ? (options: IAttachmentDownloadOptions): Promise<Buffer | null> =>
                      downloadTelegramFile(fileId, options, controller)
                : null,
        ),
    ];
}

/**
 * Первое файловое поле сообщения Telegram: порядок приоритета повторяет
 * `telegramMessageEvent` (photo → voice → video_note → video → document →
 * sticker). Отдельно возвращается `file_id` цели скачивания: у фото он есть
 * у каждого размера, скачивается самый крупный.
 */
function telegramFileField(message: Record<string, unknown> | undefined): {
    kind: TAttachmentKind;
    native: unknown;
    mimeType: string | null;
    fileName: string | null;
    fileSize: number | null;
    fileId: string | null;
} | null {
    if (!message) {
        return null;
    }
    if (Array.isArray(message.photo)) {
        const largest = largestTelegramPhoto(message.photo);
        return {
            kind: 'photo',
            native: message.photo,
            mimeType: 'image/jpeg',
            fileName: null,
            fileSize: asNumber(largest?.file_size),
            fileId: asString(largest?.file_id),
        };
    }
    if (message.voice && typeof message.voice === 'object') {
        const voice = message.voice as Record<string, unknown>;
        return {
            kind: 'voice',
            native: voice,
            mimeType: asString(voice.mime_type),
            fileName: null,
            fileSize: asNumber(voice.file_size),
            fileId: asString(voice.file_id),
        };
    }
    if (message.video_note && typeof message.video_note === 'object') {
        const note = message.video_note as Record<string, unknown>;
        return {
            kind: 'video',
            native: note,
            mimeType: asString(note.mime_type),
            fileName: null,
            fileSize: asNumber(note.file_size),
            fileId: asString(note.file_id),
        };
    }
    if (message.video && typeof message.video === 'object') {
        const video = message.video as Record<string, unknown>;
        return {
            kind: 'video',
            native: video,
            mimeType: asString(video.mime_type),
            fileName: asString(video.file_name),
            fileSize: asNumber(video.file_size),
            fileId: asString(video.file_id),
        };
    }
    if (message.document && typeof message.document === 'object') {
        const document = message.document as Record<string, unknown>;
        return {
            kind: 'document',
            native: document,
            mimeType: asString(document.mime_type),
            fileName: asString(document.file_name),
            fileSize: asNumber(document.file_size),
            fileId: asString(document.file_id),
        };
    }
    if (message.audio && typeof message.audio === 'object') {
        const audio = message.audio as Record<string, unknown>;
        return {
            kind: 'audio',
            native: audio,
            mimeType: asString(audio.mime_type),
            fileName: asString(audio.file_name),
            fileSize: asNumber(audio.file_size),
            fileId: asString(audio.file_id),
        };
    }
    if (message.sticker && typeof message.sticker === 'object') {
        const sticker = message.sticker as Record<string, unknown>;
        return {
            kind: 'sticker',
            native: sticker,
            mimeType: asString(sticker.mime_type),
            fileName: null,
            fileSize: asNumber(sticker.file_size),
            fileId: asString(sticker.file_id),
        };
    }
    return null;
}

/**
 * Самый крупный размер фото Telegram: массив `photo` упорядочен по возрастанию,
 * но выбираем по площади, как и у VK, — не полагаясь на порядок массива.
 */
function largestTelegramPhoto(sizes: unknown[]): Record<string, unknown> | null {
    let best: Record<string, unknown> | null = null;
    let bestArea = -1;
    for (const size of sizes) {
        if (!size || typeof size !== 'object') {
            continue;
        }
        const entry = size as Record<string, unknown>;
        const width = typeof entry.width === 'number' ? entry.width : 0;
        const height = typeof entry.height === 'number' ? entry.height : 0;
        if (width * height > bestArea) {
            best = entry;
            bestArea = width * height;
        }
    }
    return best;
}

/**
 * Загрузка файла Telegram: getFile даёт `file_path`, файл лежит на
 * `file/bot<токен>/<file_path>`. Токен берётся из конфигурации — туда он
 * попадает при подключении адаптера и может быть перезаписан из .env.
 */
async function downloadTelegramFile(
    fileId: string,
    options: IAttachmentDownloadOptions,
    controller: BotController,
): Promise<Buffer | null> {
    const appContext = controller.appContext;
    const { TelegramRequest } =
        require('../API/TelegramRequest') as typeof import('../API/TelegramRequest');
    const telegram = new TelegramRequest(appContext);
    if (!telegram.token) {
        return null;
    }
    const signal = createAttachmentDownloadSignal(appContext, options);
    if (!signal) {
        return null;
    }
    const info = await telegram.getAttachmentFile(fileId, signal);
    const file = info?.result;
    if (!file || !('file_path' in file) || typeof file.file_path !== 'string' || !file.file_path) {
        appContext.logWarn('getAttachments(): Telegram не вернул путь к файлу через getFile.');
        return null;
    }
    return downloadAttachmentFileWithSignal(
        appContext,
        `https://api.telegram.org/file/bot${telegram.token}/${file.file_path}`,
        signal,
        options,
        // URL содержит токен: Location не должен переносить его даже на доверенный CDN.
        { redirect: 'error' },
    );
}
