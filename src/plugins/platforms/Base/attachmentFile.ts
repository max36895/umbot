import {
    MAX_REDIRECTS,
    REDIRECT_STATUSES,
    resolveRedirectUrl,
    withoutSensitiveHeaders,
} from '../../../api/request/redirects';
import { isPrivateOrReservedHost } from '../../../api/request/hosts';
import type { AppContext } from '../../../core/AppContext';
import type {
    IAttachment,
    IAttachmentDownloadOptions,
    TAttachmentKind,
} from '../../../core/interfaces/IAttachment';

/** Предел размера по умолчанию: максимум, который Telegram отдаёт через getFile. */
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
/** Тайм-аут загрузки по умолчанию. */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Проверяет URL файла до HTTP-запроса. Ссылка приходит из payload вебхука и на
 * платформах без подписи контролируется отправителем: приватные адреса запрещены
 * по умолчанию, иначе бот выполняет GET во внутреннюю сеть по команде
 * атакующего (SSRF). Причина отказа печатается отдельным предупреждением —
 * в сообщении об ошибке HTTP-клиента может быть URL с секретом.
 * @returns Разобранный URL или `null` (причина — в логе)
 */
function validateFileUrl(
    appContext: AppContext,
    url: string,
    options: IAttachmentDownloadOptions | undefined,
): URL | null {
    let initial: URL;
    try {
        initial = new URL(url);
    } catch {
        appContext.logWarn('getAttachments(): недопустимый URL файла.');
        return null;
    }
    if (!['http:', 'https:'].includes(initial.protocol) || initial.username || initial.password) {
        appContext.logWarn('getAttachments(): недопустимый URL файла.');
        return null;
    }
    if (!options?.allowPrivateHosts && isPrivateOrReservedHost(initial.hostname)) {
        appContext.logWarn(
            'getAttachments(): URL файла указывает на приватный или зарезервированный хост — ' +
                'загрузка запрещена (защита от SSRF). Разрешите его опцией allowPrivateHosts.',
        );
        return null;
    }
    return initial;
}

/** Загружает заголовки ответа, проверяя каждый переход до HTTP-запроса. */
async function fetchAttachmentResponse(
    appContext: AppContext,
    initial: URL,
    signal: AbortSignal,
    options: IAttachmentDownloadOptions | undefined,
    requestInit: Pick<RequestInit, 'headers' | 'redirect'> | undefined,
): Promise<Response> {
    let currentUrl = initial.href;
    const allowed = options?.allowRedirectHosts ?? [initial.host];
    const follow = requestInit?.redirect !== 'manual' && requestInit?.redirect !== 'error';
    let current: RequestInit = {
        ...requestInit,
        redirect: requestInit?.redirect === 'error' ? 'error' : 'manual',
        signal,
    };
    for (let redirects = 0; ; redirects++) {
        const response = await appContext.httpClient(currentUrl, current);
        if (!follow || !REDIRECT_STATUSES.has(response.status)) {
            return response;
        }
        const location = response.headers.get('location');
        if (!location) {
            return response;
        }
        await response.body?.cancel().catch(() => undefined);
        if (redirects >= MAX_REDIRECTS) {
            throw new Error('превышен предел редиректов');
        }
        const next = resolveRedirectUrl(currentUrl, location, allowed);
        if (next.crossOrigin) {
            current = withoutSensitiveHeaders(current);
        }
        currentUrl = next.url;
    }
}

/**
 * Скачивает файл по ссылке с пределом размера и тайм-аутом.
 * Тело читается порциями: файл больше предела обрывается, а не буферизуется
 * целиком (сервер или CDN могут вернуть сколь угодно большой ответ).
 * По умолчанию редиректы допустимы только на исходный host:port, максимум три;
 * другой CDN требует allowRedirectHosts. Режимы manual/error запрещают переходы.
 * @param appContext HTTP-клиент и логгер приложения
 * @param url URL файла, проверенный адаптером
 * @param options Предел размера, общий тайм-аут и разрешённые хосты редиректов
 * @param requestInit Заголовки и режим редиректов
 * @returns Содержимое файла или null при отказе
 *
 * @example
 * ```ts
 * const file = await downloadAttachmentFile(ctx.appContext, trustedUrl, { maxBytes: 1024 });
 * ```
 */
export async function downloadAttachmentFile(
    appContext: AppContext,
    url: string,
    options?: IAttachmentDownloadOptions,
    requestInit?: Pick<RequestInit, 'headers' | 'redirect'>,
): Promise<Buffer | null> {
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        appContext.logWarn('getAttachments(): maxBytes должен быть положительным целым числом.');
        return null;
    }
    // Таймер Node не поддерживает задержки больше максимального значения int32.
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
        appContext.logWarn(
            'getAttachments(): timeoutMs должен быть целым числом от 1 до 2147483647.',
        );
        return null;
    }
    const initial = validateFileUrl(appContext, url, options);
    if (!initial) {
        return null;
    }
    let response: Response;
    try {
        response = await fetchAttachmentResponse(
            appContext,
            initial,
            AbortSignal.timeout(timeoutMs),
            options,
            requestInit,
        );
    } catch {
        // Причина не интерполируется: текст ошибки HTTP-клиента может содержать
        // URL с секретом, который нельзя печатать.
        appContext.logWarn('getAttachments(): запрос файла не выполнен.');
        return null;
    }
    if (!response.ok) {
        response.body?.cancel().catch(() => undefined);
        appContext.logWarn(`getAttachments(): сервер ответил ${response.status} на загрузку.`);
        return null;
    }
    const reader = response.body?.getReader();
    if (!reader) {
        return null;
    }
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
        let read: ReadableStreamReadResult<Uint8Array>;
        try {
            read = await reader.read();
        } catch {
            appContext.logWarn('getAttachments(): чтение файла прервано.');
            return null;
        }
        if (read.done) {
            break;
        }
        received += read.value.byteLength;
        if (received > maxBytes) {
            appContext.logWarn(
                `getAttachments(): файл больше предела ${String(maxBytes)} байт — загрузка прервана.`,
            );
            reader.cancel().catch(() => undefined);
            return null;
        }
        chunks.push(read.value);
    }
    return Buffer.concat(chunks);
}

/**
 * Собирает нормализованный дескриптор вложения `IAttachment`.
 *
 * Хелпер для авторов адаптеров: поля платформенного payload приводятся к общему
 * виду, а сетевой запрос остаётся в ленивом `download()`. Без `loader` метод
 * `download()` возвращает `null` — для вложений, которые платформа не отдаёт.
 *
 * @param platform Имя платформы (`'telegram'`, `'vk'`, …)
 * @param fields Нормализованные поля: категория, MIME-тип, имя, размер, URL и нативный объект
 * @param loader Загрузчик содержимого или `null`, если платформа его не предоставляет
 * @returns Дескриптор вложения для `getAttachments(controller)`
 *
 * @example
 * ```ts
 * declare const appContext: AppContext;
 * const url = 'https://cdn.example/photo.jpg';
 *
 * const attachment: IAttachment = makeAttachment(
 *     'telegram',
 *     { kind: 'photo', url, native: { url } },
 *     (options) => downloadAttachmentFile(appContext, url, options),
 * );
 * ```
 */
export function makeAttachment(
    platform: string,
    fields: {
        kind: TAttachmentKind;
        mimeType?: string | null;
        fileName?: string | null;
        fileSize?: number | null;
        url?: string | null;
        native: unknown;
    },
    loader: ((options: IAttachmentDownloadOptions) => Promise<Buffer | null>) | null,
): IAttachment {
    return {
        kind: fields.kind,
        platform,
        mimeType: fields.mimeType ?? null,
        fileName: fields.fileName ?? null,
        fileSize: fields.fileSize ?? null,
        url: fields.url ?? null,
        native: fields.native,
        download: loader ?? (async (): Promise<Buffer | null> => null),
    };
}

/**
 * Достаёт непустую строку из поля payload.
 *
 * @param value Значение из ответа платформы
 * @returns Строка или `null`, если значение не строка/пустое
 *
 * @example
 * ```ts
 * const payload: { file_id?: unknown } = { file_id: 'abc' };
 * const fileId = asString(payload.file_id); // 'abc'
 * ```
 */
export function asString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Достаёт конечное число из поля payload.
 *
 * @param value Значение из ответа платформы
 * @returns Число или `null`, если значение не число/`NaN`/`Infinity`
 *
 * @example
 * ```ts
 * const payload: { file_size?: unknown } = { file_size: 1024 };
 * const size = asNumber(payload.file_size); // 1024
 * ```
 */
export function asNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
