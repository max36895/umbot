import type { BotController } from '../../../controller';
import { Text } from '../../../utils';
import { downloadAttachmentFile } from './attachmentFile';

/** Предел размера файла, скачиваемого по URL для загрузки на платформу. */
const DEFAULT_UPLOAD_URL_MAX_BYTES = 20 * 1024 * 1024;
/** Тайм-аут скачивания файла по URL. */
const DEFAULT_UPLOAD_URL_TIMEOUT_MS = 30_000;

/**
 * Достаёт безопасное имя файла из URL, сохраняя расширение для платформенных
 * upload-серверов. При отсутствии имени/расширения используется fallback.
 * @param url URL файла
 * @param fallbackName Запасное имя (например, `image.jpg`)
 * @returns Имя файла без путей и управляющих символов
 */
function fileNameFromUrl(url: string, fallbackName: string): string {
    let name: string;
    try {
        const pathname = new URL(url).pathname;
        const last = pathname.split('/').filter(Boolean).pop() ?? '';
        name = decodeURIComponent(last);
    } catch {
        name = '';
    }
    // eslint-disable-next-line no-control-regex -- управляющие символы в имени файла недопустимы
    const safe = name.replace(/[\u0000-\u001f\u007f/\\"<>:*?|]/g, '_').slice(0, 120);
    if (!safe) {
        return fallbackName;
    }
    const fallbackExt = /\.[a-z0-9]+$/i.exec(fallbackName)?.[0] ?? '';
    return /\.[a-z0-9]{1,5}$/i.test(safe) ? safe : `${safe}${fallbackExt}`;
}

/**
 * Готовит файл для платформенного upload: локальный путь возвращает как есть,
 * URL скачивает через SSRF-безопасный загрузчик (`downloadAttachmentFile`) и
 * оборачивает в `File`, чтобы существующий `Request`/API-клиент загрузил байты
 * multipart-полем. Токен/путь URL в кэше `ImageTokens` сохраняет вызывающий код.
 * @param controller Контроллер приложения
 * @param path Локальный путь, URL или уже готовый токен
 * @param options Предел размера, тайм-аут и запасное имя файла
 * @returns Локальный путь, `File` с содержимым URL или `null`, если скачать не удалось
 * @example
 * ```ts
 * const file = await resolveUploadFile(controller, 'https://cdn.example/photo.jpg');
 * if (!file) return null;
 * const upload = await api.upload(server.upload_url, file, 'photo');
 * ```
 */
export async function resolveUploadFile(
    controller: BotController,
    path: string,
    options: { maxBytes?: number; timeoutMs?: number; fallbackName?: string } = {},
): Promise<string | File | null> {
    if (!Text.isUrl(path)) {
        return path;
    }
    const buffer = await downloadAttachmentFile(controller.appContext, path, {
        maxBytes: options.maxBytes ?? DEFAULT_UPLOAD_URL_MAX_BYTES,
        timeoutMs: options.timeoutMs ?? DEFAULT_UPLOAD_URL_TIMEOUT_MS,
    });
    if (!buffer) {
        return null;
    }
    return new File(
        [new Uint8Array(buffer)],
        fileNameFromUrl(path, options.fallbackName ?? 'image.jpg'),
    );
}
