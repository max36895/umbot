import type { IncomingMessage } from 'node:http';
import type { LookupFunction } from 'node:net';
import type { Transform } from 'node:stream';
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

// node:https (с ним tls и crypto), node:dns, node:stream и node:zlib заметно утяжеляют
// холодный старт, поэтому модули загрузки файлов подключаются при первой загрузке,
// а не при импорте адаптеров.

/** Предел размера по умолчанию: максимум, который Telegram отдаёт через getFile. */
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
/** Тайм-аут загрузки по умолчанию. */
const DEFAULT_TIMEOUT_MS = 30_000;
/** Предел числа декодеров для одного HTTP-ответа. */
const MAX_CONTENT_ENCODINGS = 5;
/** Префикс ошибок кодировки тела, которые безопасно писать в лог. */
const ATTACHMENT_ENCODING_ERROR_PREFIX = 'getAttachments(): ';

/** Кодировки тела, которые загрузчик раскодирует потоком. */
const CONTENT_ENCODINGS = new Set(['br', 'gzip', 'x-gzip', 'deflate']);

/**
 * Создаёт поток декодирования для кодировки из {@link CONTENT_ENCODINGS}.
 * @param encoding Кодировка из Content-Encoding
 * @returns Поток декодирования
 */
function createContentDecoder(encoding: string): Transform {
    const zlib = require('node:zlib') as typeof import('node:zlib');
    switch (encoding) {
        case 'br':
            return zlib.createBrotliDecompress();
        case 'deflate':
            return zlib.createInflate();
        default:
            return zlib.createGunzip();
    }
}

type TAttachmentReader = Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel'>;

/** Части Fetch-ответа, которые читает загрузчик. */
interface IAttachmentResponse {
    readonly ok: boolean;
    readonly status: number;
    readonly headers: Pick<Headers, 'get'>;
    readonly body: {
        cancel(): Promise<void>;
        getReader(): TAttachmentReader;
    } | null;
}

type TAttachmentClient = (url: string, init: RequestInit) => Promise<IAttachmentResponse>;

/** Возвращает сетевому клиенту только адреса из проверенного результата DNS. */
const lookupPublicAddresses: LookupFunction = (hostname, options, callback) => {
    const { lookup } = require('node:dns') as typeof import('node:dns');
    lookup(hostname, { all: true }, (error, addresses) => {
        if (error) {
            callback(error, '');
            return;
        }
        if (addresses.some(({ address }) => isPrivateOrReservedHost(address))) {
            callback(new Error('Адрес назначения запрещён политикой загрузки.'), '');
            return;
        }
        const family = options.family;
        const candidates = family
            ? addresses.filter((entry) => entry.family === family)
            : addresses;
        const first = candidates[0];
        if (!first) {
            callback(new Error('Нет подходящего адреса назначения.'), '');
            return;
        }
        if (options.all) {
            callback(null, candidates);
        } else {
            callback(null, first.address, first.family);
        }
    });
};

/** Декодирует тело потоком, чтобы ограничение размера учитывало распакованные байты. */
function attachmentBodyReader(
    response: IncomingMessage,
    signal: AbortSignal | undefined,
): TAttachmentReader {
    const header = response.headers['content-encoding'];
    const encodings = header
        ? header
              .toLowerCase()
              .split(',')
              .map((encoding) => encoding.trim())
              .filter((encoding) => encoding !== '')
        : [];
    if (encodings.length > MAX_CONTENT_ENCODINGS) {
        response.destroy();
        throw new Error(`${ATTACHMENT_ENCODING_ERROR_PREFIX}слишком много кодировок тела файла.`);
    }
    const decodings: string[] = [];
    for (const encoding of encodings) {
        // identity означает отсутствие сжатия и не требует декодера.
        if (encoding === 'identity') {
            continue;
        }
        if (!CONTENT_ENCODINGS.has(encoding)) {
            response.destroy();
            const safeEncoding = encoding.replace(/[^a-z0-9._+-]/gi, '').slice(0, 64) || 'unknown';
            throw new Error(
                `${ATTACHMENT_ENCODING_ERROR_PREFIX}неподдерживаемая кодировка тела файла "${safeEncoding}".`,
            );
        }
        decodings.push(encoding);
    }
    const transforms = decodings.reverse().map((encoding) => createContentDecoder(encoding));
    const body = transforms.at(-1) ?? response;
    if (transforms.length > 0) {
        // pipeline передаёт ошибку читающему потоку и закрывает всю цепочку при отмене.
        const { pipeline } =
            require('node:stream/promises') as typeof import('node:stream/promises');
        pipeline([response, ...transforms], { signal }).catch(() => undefined);
    }
    const { Readable } = require('node:stream') as typeof import('node:stream');
    return Readable.toWeb(body, { strategy: { highWaterMark: 0 } }).getReader();
}

/** Открывает прямое соединение с проверкой DNS, оставляя переходы загрузчику. */
function requestPublicAttachment(input: string, init: RequestInit): Promise<IAttachmentResponse> {
    const url = new URL(input);
    const secure = url.protocol === 'https:';
    const { hostname } = url;
    const headers = new Headers(init.headers);
    if (!headers.has('accept-encoding')) {
        headers.set('accept-encoding', headers.has('range') ? 'identity' : 'br, gzip, deflate');
    }
    const requestHeaders: Record<string, string> = Object.create(null);
    headers.forEach((value, name) => (requestHeaders[name] = value));
    const signal = init.signal ?? undefined;
    const { Agent, get } = (
        secure ? require('node:https') : require('node:http')
    ) as typeof import('node:http');
    const { isIP } = require('node:net') as typeof import('node:net');
    return new Promise((resolve, reject) => {
        const request = get(
            url,
            {
                // Глобальный агент приложения может передать разрешение имени прокси.
                agent: new Agent(),
                lookup: lookupPublicAddresses,
                signal,
                headers: requestHeaders,
                ...(secure
                    ? {
                          rejectUnauthorized: true,
                          servername: hostname.startsWith('[') || isIP(hostname) ? '' : hostname,
                      }
                    : {}),
            },
            (response) => {
                const status = response.statusCode ?? 0;
                if (init.redirect === 'error' && REDIRECT_STATUSES.has(status)) {
                    response.destroy();
                    reject(new Error('Редиректы при загрузке запрещены.'));
                    return;
                }
                const hasBody = status !== 204 && status !== 205;
                if (!hasBody) {
                    response.destroy();
                }
                resolve({
                    ok: status >= 200 && status < 300,
                    status,
                    headers: {
                        get(name): string | null {
                            const value = response.headers[name.toLowerCase()];
                            return Array.isArray(value) ? value.join(', ') : (value ?? null);
                        },
                    },
                    body: hasBody
                        ? {
                              cancel(): Promise<void> {
                                  response.destroy();
                                  return Promise.resolve();
                              },
                              getReader: (): TAttachmentReader =>
                                  attachmentBodyReader(response, signal),
                          }
                        : null,
                });
            },
        );
        request.once('error', reject);
        request.once('upgrade', (_response, socket) => {
            socket.destroy();
            reject(new Error('Смена протокола при загрузке запрещена.'));
        });
    });
}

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
    client: TAttachmentClient,
    initial: URL,
    signal: AbortSignal,
    options: IAttachmentDownloadOptions | undefined,
    requestInit: Pick<RequestInit, 'headers' | 'redirect'> | undefined,
): Promise<IAttachmentResponse | null> {
    let currentUrl = initial.href;
    const allowed = options?.allowRedirectHosts ?? [initial.host];
    const follow = requestInit?.redirect !== 'manual' && requestInit?.redirect !== 'error';
    let current: RequestInit = {
        ...requestInit,
        redirect: requestInit?.redirect === 'error' ? 'error' : 'manual',
        signal,
    };
    for (let redirects = 0; ; redirects++) {
        const response = await client.call(appContext, currentUrl, current);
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
        if (!validateFileUrl(appContext, next.url, options)) {
            return null;
        }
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
    const signal = createAttachmentDownloadSignal(appContext, options);
    return signal
        ? downloadAttachmentFileWithSignal(appContext, url, signal, options, requestInit)
        : null;
}

/**
 * Создаёт общий сигнал для всех запросов одной загрузки.
 * @param appContext Контекст для диагностики ошибочных опций
 * @param options Опции загрузки
 * @returns Сигнал дедлайна или null при неправильном тайм-ауте
 * @internal
 */
export function createAttachmentDownloadSignal(
    appContext: AppContext,
    options?: IAttachmentDownloadOptions,
): AbortSignal | null {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
        appContext.logWarn(
            'getAttachments(): timeoutMs должен быть целым числом от 1 до 2147483647.',
        );
        return null;
    }
    return AbortSignal.timeout(timeoutMs);
}

/**
 * Загружает файл в пределах уже запущенного дедлайна.
 * @param appContext HTTP-клиент и логгер приложения
 * @param url URL файла, проверенный адаптером
 * @param signal Сигнал всей загрузки, включая получение URL
 * @param options Предел размера и разрешённые хосты редиректов
 * @param requestInit Заголовки и режим редиректов
 * @returns Содержимое файла или null при отказе
 * @internal
 */
export async function downloadAttachmentFileWithSignal(
    appContext: AppContext,
    url: string,
    signal: AbortSignal,
    options?: IAttachmentDownloadOptions,
    requestInit?: Pick<RequestInit, 'headers' | 'redirect'>,
): Promise<Buffer | null> {
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        appContext.logWarn('getAttachments(): maxBytes должен быть положительным целым числом.');
        return null;
    }
    const initial = validateFileUrl(appContext, url, options);
    if (!initial) {
        return null;
    }
    try {
        signal.throwIfAborted();
        const client =
            appContext.attachmentHttpClient ??
            (options?.allowPrivateHosts ? appContext.httpClient : requestPublicAttachment);
        const response = await fetchAttachmentResponse(
            appContext,
            client,
            initial,
            signal,
            options,
            requestInit,
        );
        return response ? await readAttachmentBody(appContext, response, maxBytes) : null;
    } catch (error) {
        // Текст ошибки HTTP-клиента может содержать URL с секретом, поэтому
        // в лог попадает только собственная безопасная диагностика кодировки.
        appContext.logWarn(
            error instanceof Error && error.message.startsWith(ATTACHMENT_ENCODING_ERROR_PREFIX)
                ? error.message
                : 'getAttachments(): запрос файла не выполнен.',
        );
        return null;
    }
}

/** Читает тело файла до предела, отменяя дальнейшую передачу при превышении. */
async function readAttachmentBody(
    appContext: AppContext,
    response: IAttachmentResponse,
    maxBytes: number,
): Promise<Buffer | null> {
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
            reader.cancel().catch(() => undefined);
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
