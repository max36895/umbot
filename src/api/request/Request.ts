import {
    MAX_REDIRECTS,
    REDIRECT_STATUSES,
    resolveRedirectUrl,
    withoutSensitiveHeaders,
} from './redirects';
import { platformErrorFromRequest } from './PlatformError';
/**
 * Модуль для отправки HTTP-запросов.
 * Предоставляет функционал для работы с различными типами запросов и ответов
 */
import { fread, httpBuildQuery, IGetParams, isFile } from '../../utils';
import { redactUrl, redactUrlsInText } from '../../utils/standard/redact';
import { JSON_SOURCE_INTEGER, restoreJsonInteger } from '../../utils/standard/jsonSourceInteger';
import {
    handledRateLimitResponses,
    handledRateLimitSignals,
    RETRY_CLIENT_MARKER,
} from './retryClient';
import { AppContext } from '../../core/AppContext';
import { EMetric, type THttpClient } from '../../core/interfaces/IAppContext';
import { clampTimerMs } from '../../core/utils/promise';
import { IRequestSend } from '../interfaces/IRequest';
import { basename } from 'path';

/** Заголовки ответа, которые не нужны для повтора и не должны попадать в логи. */
const SENSITIVE_RESPONSE_HEADERS = new Set([
    'set-cookie',
    'cookie',
    'authorization',
    'proxy-authorization',
]);

/** Предел тела текстового/JSON-ответа (5 МБ): защита от раздутого ответа чужого endpoint. */
const MAX_RESPONSE_TEXT_BYTES = 5 * 1024 * 1024;

/** Сколько байт тела ошибки читать: в лог попадает только начало ответа. */
const MAX_ERROR_BODY_BYTES = 4096;

/** Тайм-аут HTTP-вызова по умолчанию, мс. */
const DEFAULT_MAX_TIME_QUERY_MS = 2000;

/**
 * Заголовки HTTP-запроса: объект (значения — строки или массивы строк),
 * список пар или fetch-совместимый `Headers` (метод `forEach`). Свой тип вместо
 * DOM-алиаса `HeadersInit`, чтобы публичный `.d.ts` собирался без `lib: ["DOM"]`.
 */
type TRequestHeaders =
    | Record<string, string | readonly string[]>
    | readonly (readonly string[])[]
    | { forEach(callback: (value: string, key: string) => void): void };

/**
 * Является ли значение списком пар заголовков.
 * @param headers Проверяемые заголовки
 * @returns true для массива пар
 */
function isPairList(headers: TRequestHeaders): headers is readonly (readonly string[])[] {
    return Array.isArray(headers);
}

/**
 * Является ли значение Headers-совместимым объектом (а не списком пар или записью).
 * @param headers Проверяемые заголовки
 * @returns true для объекта с методом `forEach`
 */
function isHeadersLike(
    headers: TRequestHeaders,
): headers is { forEach(callback: (value: string, key: string) => void): void } {
    return !isPairList(headers) && typeof (headers as { forEach?: unknown }).forEach === 'function';
}

/**
 * Является ли значение заголовка списком значений.
 * @param value Значение заголовка
 * @returns true для массива строк
 */
function isHeaderValueList(value: string | readonly string[]): value is readonly string[] {
    return Array.isArray(value);
}

/**
 * Приводит `maxTimeQuery` к миллисекундам в допустимом диапазоне таймера Node.
 * `0`, `null` и `Infinity` отключают тайм-аут; отрицательное и `NaN` дают
 * значение по умолчанию; положительная дробь округляется вниз до целого ≥ 1,
 * слишком большое значение ограничивается пределом `setTimeout`.
 * @param raw Значение поля `maxTimeQuery`
 * @returns Таймаут в мс (0 — без тайм-аута)
 */
function resolveMaxTimeQueryMs(raw: number | null): number {
    if (raw === null || raw === 0 || raw === Number.POSITIVE_INFINITY) {
        return 0;
    }
    if (typeof raw !== 'number' || Number.isNaN(raw) || raw < 0) {
        return DEFAULT_MAX_TIME_QUERY_MS;
    }
    return clampTimerMs(raw);
}

/**
 * Отрезает незавершённую UTF-8-последовательность в конце буфера: иначе
 * TextDecoder заменит её на U+FFFD при обрезке тела ошибки.
 * @param bytes Прочитанные байты
 * @returns Буфер без неполного последнего символа
 */
function trimIncompleteUtf8Tail(bytes: Uint8Array): Uint8Array {
    let index = bytes.length - 1;
    while (index >= 0 && bytes.length - index <= 4 && (bytes[index]! & 0xc0) === 0x80) {
        index--;
    }
    if (index < 0) {
        return bytes;
    }
    const lead = bytes[index]!;
    const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    return bytes.length - index >= expected ? bytes : bytes.subarray(0, index);
}

/**
 * Обрезает строку по числу code points, не разрывая суррогатную пару.
 * @param text Исходная строка
 * @param limit Максимум символов
 * @returns Усечённая строка
 */
function truncateCodePoints(text: string, limit: number): string {
    if (text.length <= limit) {
        return text;
    }
    const chars = Array.from(text);
    return chars.length > limit ? chars.slice(0, limit).join('') : text;
}

/**
 * Класс для отправки HTTP-запросов к API различных платформ. Используется внутри адаптеров для взаимодействия с внешними сервисами.
 * Поддерживает различные типы запросов, заголовки и отправку файлов.
 *
 * Экземпляр хранит параметры одного вызова и не рассчитан на параллельные
 * запросы: после `send()` поля сбрасываются. Для параллельных вызовов
 * создавайте отдельный `Request`.
 *
 * @class Request
 * @group Основное
 */
export class Request {
    /**
     * Заголовок для отправки form-data.
     * Значение без boundary: при реальной отправке FormData этот заголовок
     * удаляется — Content-Type с boundary проставляет сам HTTP-клиент.
     */
    public static readonly HEADER_FORM_DATA: Record<string, string> = {
        'Content-Type': 'multipart/form-data',
    };

    /**
     * Заголовок для JSON контента
     */
    public static readonly HEADER_JSON: Record<string, string> = {
        'Content-Type': 'application/json',
    };

    /**
     * URL для отправки запроса
     */
    public url: string | null;

    /**
     * GET-параметры запроса
     */
    public get: IGetParams | null;

    /**
     * POST-параметры запроса
     */
    public post: Record<string, unknown> | null | FormData;
    /**
     * POST-параметры запроса в виде строки
     */
    public postInString: string | null;

    /**
     * HTTP-заголовки запроса: объект, список пар или fetch-совместимый `Headers`.
     */
    public header: TRequestHeaders | null;

    /**
     * Локальный путь к файлу или содержимое файла (isAttachContent = true); для URL используйте post
     */
    public attach: string | null;

    /**
     * Тип передаваемого файла
     * true - передается содержимое файла
     * false - передается путь к файлу
     * @defaultValue false
     */
    public isAttachContent: boolean;

    /**
     * Имя параметра при отправке файла
     * @defaultValue file
     */
    public attachName: string;

    /**
     * Кастомный HTTP-метод (DELETE и т.д.)
     */
    public customRequest: string | null;

    /**
     * Максимальное время ожидания ответа (мс). По умолчанию 2000 мс.
     * `0`, `null` и `Infinity` отключают тайм-аут; отрицательное и `NaN` дают
     * значение по умолчанию 2000; положительная дробь округляется вниз до целого
     * ≥ 1, значения больше предела таймера Node (2^31−1 мс) ограничиваются им.
     */
    public maxTimeQuery: number | null;

    /**
     * Преобразование ответа: JSON → binary → text (по приоритету).
     * true - ответ будет преобразован в JSON
     * false - сначала проверяется isBinaryResponse (ArrayBuffer),
     *         иначе ответ возвращается как текст
     * @defaultValue true
     */
    public isConvertJson: boolean;

    /** @internal */
    declare [JSON_SOURCE_INTEGER]?: string;

    /** @internal Какой клиент обработал последний HTTP 429. */
    declare [RETRY_CLIENT_MARKER]?: boolean;

    /**
     * Флаг, указывающий, что ожидается бинарный ответ
     */
    public isBinaryResponse: boolean = false;

    /**
     * Внешний сигнал отмены запроса — действует вместе с таймаутом `maxTimeQuery`.
     * Настройка одного вызова: после `send()` сбрасывается. Нужен долгим запросам
     * (long polling), которые должны обрываться при остановке бота, а не ждать таймаута.
     * @example
     * ```ts
     * const controller = new AbortController();
     * request.signal = controller.signal;
     * const pending = request.send('https://api.example.com/updates');
     * controller.abort(); // запрос завершится с ошибкой AbortError
     * ```
     */
    public signal: AbortSignal | null = null;

    /**
     * Как обрабатывать ответы 3xx. `'manual'` (по умолчанию) — редирект считается
     * ошибкой запроса: секреты в заголовках и URL не покидают доверенный хост.
     * `'follow'` — переходить по `Location`, но только на хосты из
     * {@link allowRedirectHosts}; при смене origin заголовки `Authorization`,
     * `Cookie`, `Proxy-Authorization` и `Referer` снимаются — они выданы исходному
     * серверу.
     * @defaultValue 'manual'
     */
    public redirect: 'manual' | 'follow' = 'manual';

    /**
     * Адреса, на которые разрешено переходить при `redirect: 'follow'` (без учёта
     * регистра). Запись `host` разрешает только порт протокола по умолчанию,
     * запись `host:port` — ровно этот порт: смена порта увела бы запрос к другому
     * сервису того же хоста. Пустое значение или `null` при `follow` — ошибка
     * до запроса: следовать можно только по явному allowlist.
     * @defaultValue null
     */
    public allowRedirectHosts: readonly string[] | null = null;

    /**
     * Ошибка (Error, строка или null)
     */
    #error: Error | string | null;

    /**
     * HTTP-статус, тело и заголовки ответа сервера, если он ответил не 2xx
     * (null — ответа не было)
     */
    #httpStatus: number | null = null;
    #errorBody: string | null = null;
    #responseHeaders: Record<string, string> | null = null;

    /**
     * Отписка текущего запроса от внешнего `signal`; снимается после завершения запроса.
     */
    #unlinkSignal: (() => void) | null = null;

    /**
     * Контекст приложения
     */
    #appContext?: AppContext;

    /**
     * Создает новый экземпляр Request.
     * Инициализирует все поля значениями по умолчанию
     *
     * @param {AppContext} appContext - Контекст приложения (для логирования,
     * метрик и кастомного HTTP-клиента)
     */
    public constructor(appContext: AppContext) {
        this.url = null;
        this.get = null;
        this.post = null;
        this.postInString = null;
        this.header = null;
        this.attach = null;
        this.isAttachContent = false;
        this.attachName = 'file';
        this.customRequest = null;
        this.maxTimeQuery = 2000;
        this.isConvertJson = true;
        this.#error = null;
        this.isBinaryResponse = false;
        this.#appContext = appContext;
    }

    /**
     * Устанавливает контекст приложения
     * @param {AppContext} appContext - Контекст приложения
     */
    public setAppContext(appContext: AppContext): void {
        if (appContext) {
            this.#appContext = appContext;
        }
    }

    /**
     * Отправляет HTTP-запрос
     *
     * После вызова инстанс сбрасывает attach/post/postInString/get/customRequest/header/signal,
     * `redirect`/`allowRedirectHosts` и связанные флаги — инстанс переиспользуется,
     * и настройки одного вызова не должны попадать в следующий. `maxTimeQuery`
     * сохраняется — это настройка клиента, а не одного вызова.
     *
     * @param url - URL для отправки запроса (если не указан, используется this.url)
     * @returns  Результат выполнения запроса
     *
     * @example
     * ```ts
     * const request = new Request(appContext);
     * const res = await request.send('https://api.example.com/data');
     * if (res.status) {
     *   console.log(res.data); // ответ API
     * } else {
     *   console.error(res.err); // Error либо строка
     * }
     * ```
     */
    public async send<T>(url: string | null = null): Promise<IRequestSend<T>> {
        if (url !== null) {
            this.url = url;
        }

        if (this.#appContext?.diagnostics?.current) {
            delete this.#appContext.diagnostics.current.lastError;
        }
        this.#error = null;
        this.#httpStatus = null;
        this.#errorBody = null;
        this.#responseHeaders = null;
        const data = (await this.#run()) as T;
        // Сбрасываем всё, что относится к конкретному вызову: инстанс Request
        // переиспользуется API-клиентами, и «залипшие» get/customRequest уходили
        // бы в следующий запрос к другому методу платформы. Заголовки и флаги
        // формата ответа относятся к тому же вызову: все встроенные клиенты
        // (VK/MAX/Viber/Yandex) выставляют их перед каждым send(), поэтому
        // сброс не затрагивает их, а внешнему коду не «протекает», например,
        // Authorization-заголовок MAX в запрос к другому API или бинарный режим
        // SpeechKit в JSON-запрос. maxTimeQuery намеренно НЕ сбрасываем —
        // это настройка клиента, а не одного вызова.
        this.attachName = 'file';
        this.attach = null;
        this.isAttachContent = false;
        this.post = null;
        this.postInString = null;
        this.get = null;
        this.customRequest = null;
        this.header = null;
        this.isConvertJson = true;
        this.isBinaryResponse = false;
        this.signal = null;
        this.redirect = 'manual';
        this.allowRedirectHosts = null;
        if (this.#error) {
            this.#appContext?.diagnostics?.apiError(
                platformErrorFromRequest({
                    status: false,
                    data: null,
                    err: this.#error,
                    ...(this.#httpStatus === null ? {} : { httpStatus: this.#httpStatus }),
                }),
            );
            return {
                status: false,
                data: null,
                err: this.#error,
                ...(this.#httpStatus === null ? {} : { httpStatus: this.#httpStatus }),
                ...(this.#errorBody === null ? {} : { errorBody: this.#errorBody }),
                ...(this.#responseHeaders === null ? {} : { headers: this.#responseHeaders }),
            };
        }
        return { status: true, data };
    }

    /**
     * Формирует URL с GET-параметрами
     *
     * @returns {string} Полный URL с параметрами
     */
    protected _getUrl(): string {
        const url: string = this.url || '';
        const query = this.get ? httpBuildQuery(this.get) : '';
        if (!query) {
            return url;
        }
        // Параметры дописываются до фрагмента, а существующая query сохраняется:
        // второй '?' превратил бы значение первого параметра в мусор.
        const hashIndex = url.indexOf('#');
        const base = hashIndex === -1 ? url : url.slice(0, hashIndex);
        const fragment = hashIndex === -1 ? '' : url.slice(hashIndex);
        let separator = '?';
        if (base.includes('?')) {
            separator = base.endsWith('?') || base.endsWith('&') ? '' : '&';
        }
        return `${base}${separator}${query}${fragment}`;
    }

    /**
     * Возвращает функцию для отправки запроса
     */
    #getHttpClient(): THttpClient {
        // Легитимный доступ к HTTP-клиенту: используется либо переданный контекст, либо глобальный fetch.
        if (this.#appContext?.httpClient) {
            return this.#appContext?.httpClient;
        }
        return fetch;
    }

    /**
     * Выполняет HTTP-запрос
     *
     * @returns Ответ сервера или null в случае ошибки
     */
    async #run<T>(): Promise<T | string | null> {
        if (this.url) {
            try {
                // Следовать по редиректу можно только по явному allowlist: иначе
                // Authorization и токен в URL уехали бы на неизвестный хост.
                if (
                    this.redirect === 'follow' &&
                    !(this.allowRedirectHosts ?? []).some((item) => item.trim().length > 0)
                ) {
                    this.#error =
                        'Request: redirect="follow" требует непустой allowRedirectHosts. ' +
                        'По умолчанию редиректы не выполняются.';
                    return null;
                }
                const start = this.#appContext?.usedMetric ? performance.now() : 0;
                const options = await this._getOptions();
                // _getOptions() возвращает undefined, когда attach-файл не удалось
                // прочитать или найти (причина уже записана в #error). Без проверки
                // отсюда уходил fetch(url, undefined) — паразитный GET-запрос к API
                // платформы без тела и метода, затиравший причину отказа.
                if (!options || this.#error) {
                    return null;
                }
                const response = await this.#sendWithRedirects(this._getUrl(), options);
                if (this.#appContext?.usedMetric) {
                    this.#appContext?.logMetric(EMetric.REQUEST, performance.now() - start, {
                        // Токен бота из URL в метрики не уходит: кастомный sink
                        // метрик не применяет маскирование текстовых логов.
                        url: redactUrl(
                            this.#redactToken(this.url, this.#telegramTokenInUrl(this.url)),
                        ),
                        method: typeof options.method === 'string' ? options.method : 'GET',
                        status: response.status || 0,
                    });
                }
                if (response.ok) {
                    return (await this.#readSuccessResponse(response)) as T;
                }
                // Платформы отдают причину отказа в теле ответа (Telegram — description,
                // VK — error_msg). Без него в логах остаётся только код статуса,
                // по которому невозможно понять, что именно не понравилось API.
                this.#httpStatus = response.status;
                this.#responseHeaders = this.#collectResponseHeaders(response);
                const token = this.#telegramTokenInUrl(this.url);
                this.#errorBody = await this.#readErrorBody(response, token);
                const safeUrl = redactUrl(this.#redactToken(this.url, token));
                this.#error =
                    `Не удалось получить данные с "${safeUrl}". ` +
                    `Статус: ${response.status}. Ответ: ${this.#errorBody}`;
            } catch (e) {
                this.#error = this.#normalizeClientError(e, this.#telegramTokenInUrl(this.url));
            } finally {
                this.#unlinkSignal?.();
                this.#unlinkSignal = null;
            }
        } else {
            this.#error = 'Не указан url!';
        }
        return null;
    }

    /**
     * Отправляет запрос и, если разрешено, переходит по `Location`.
     *
     * `fetch` всегда вызывается с `redirect: 'manual'`: решение о переходе
     * принимает Request, чтобы проверить хост по allowlist. При смене origin
     * заголовки, выданные исходному серверу, снимаются. Тело запроса `Request`
     * не потоковое (строка или FormData), поэтому повтор для 307/308 безопасен.
     *
     * @param startUrl Полный URL первого запроса
     * @param options Параметры запроса (общий таймаут/сигнал переиспользуются)
     * @returns Ответ последнего запроса в цепочке
     */
    async #sendWithRedirects(startUrl: string, options: RequestInit): Promise<Response> {
        const client = this.#getHttpClient();
        let url = startUrl;
        let current = options;
        for (let redirects = 0; ; redirects++) {
            const response = await client(url, current);
            if (response.status === 429) {
                this[RETRY_CLIENT_MARKER] =
                    handledRateLimitResponses.has(response) ||
                    (current.signal != null && handledRateLimitSignals.has(current.signal));
            }
            if (this.redirect !== 'follow' || !REDIRECT_STATUSES.has(response.status)) {
                return response;
            }
            const location = this.#getResponseHeader(response, 'location');
            if (!location) {
                // 3xx без Location — обычная ошибка запроса, как при 'manual'.
                return response;
            }
            // Тело редиректа не читаем: освобождаем поток до следующего запроса.
            if (response.body) {
                await response.body.cancel().catch(() => undefined);
            }
            if (redirects >= MAX_REDIRECTS) {
                this.#httpStatus = response.status;
                this.#responseHeaders = this.#collectResponseHeaders(response);
                throw new Error(`Request: превышен предел редиректов (${MAX_REDIRECTS}).`);
            }
            let next: { url: string; crossOrigin: boolean };
            try {
                next = resolveRedirectUrl(url, location, this.allowRedirectHosts ?? []);
            } catch (error) {
                this.#httpStatus = response.status;
                this.#responseHeaders = this.#collectResponseHeaders(response);
                throw error;
            }
            current = this.#switchToGetIfNeeded(current, response.status);
            if (next.crossOrigin) {
                current = withoutSensitiveHeaders(current);
            }
            url = next.url;
        }
    }

    /**
     * По правилам fetch 303 (кроме HEAD) и 301/302 для POST превращаются в GET
     * без тела и `Content-Type`; 307/308 сохраняют метод и тело.
     *
     * @param options Параметры текущего запроса
     * @param status Статус редиректа
     * @returns Параметры следующего запроса
     */
    #switchToGetIfNeeded(options: RequestInit, status: number): RequestInit {
        const method = (options.method ?? 'GET').toUpperCase();
        const toGet =
            status === 303
                ? method !== 'HEAD'
                : (status === 301 || status === 302) && method === 'POST';
        if (!toGet) {
            return options;
        }
        const next: RequestInit = { ...options, method: 'GET' };
        delete next.body;
        if (options.headers) {
            next.headers = this.#withoutBodyHeaders(options.headers);
        }
        return next;
    }

    /**
     * Убирает заголовки тела (`Content-Type`, `Content-Length`) при переходе
     * на GET без тела: иначе сервер получит противоречивый запрос.
     *
     * @param headers Исходные заголовки запроса
     * @returns Копия заголовков без заголовков тела
     */
    #withoutBodyHeaders(headers: HeadersInit): HeadersInit {
        if (headers instanceof Headers || Array.isArray(headers)) {
            const copy = new Headers(headers);
            copy.delete('content-type');
            copy.delete('content-length');
            return copy;
        }
        const copy: Record<string, string> = {};
        for (const [name, value] of Object.entries(headers)) {
            const lower = name.toLowerCase();
            if (lower !== 'content-type' && lower !== 'content-length') {
                copy[name] = value;
            }
        }
        return copy;
    }

    /**
     * Читает заголовок ответа, не падая на неполном `Response` кастомного клиента.
     *
     * @param response Ответ сервера
     * @param name Имя заголовка (нижний регистр)
     * @returns Значение или null
     */
    #getResponseHeader(response: Response, name: string): string | null {
        const headers = response.headers as unknown as
            { get?: (header: string) => string | null } | Record<string, unknown> | undefined;
        if (headers && typeof headers.get === 'function') {
            return headers.get(name) ?? null;
        }
        if (headers) {
            for (const [key, value] of Object.entries(headers)) {
                if (key.toLowerCase() === name && typeof value === 'string') {
                    return value;
                }
            }
        }
        return null;
    }

    /**
     * Сохраняет заголовки ответа для диагностики и `platformErrorFromRequest`.
     * Имена приводятся к нижнему регистру; повторяющиеся значения `Headers`
     * объединяет через запятую.
     *
     * @param response Ответ сервера
     * @returns Заголовки или null, если их нет
     */
    #collectResponseHeaders(response: Response): Record<string, string> | null {
        // Кастомный клиент может вернуть неполный Response или заголовки обычным
        // объектом: диагностика отказа не должна падать с TypeError.
        const headers = response.headers as unknown as
            | {
                  forEach?: (callback: (value: string, name: string) => void) => void;
                  [name: string]: unknown;
              }
            | undefined;
        if (!headers) {
            return null;
        }
        const result: Record<string, string> = {};
        if (typeof headers.forEach === 'function') {
            headers.forEach((value, name) => {
                const lower = name.toLowerCase();
                if (!SENSITIVE_RESPONSE_HEADERS.has(lower)) {
                    result[lower] = value;
                }
            });
        } else {
            for (const [name, value] of Object.entries(headers)) {
                const lower = name.toLowerCase();
                if (value !== undefined && !SENSITIVE_RESPONSE_HEADERS.has(lower)) {
                    result[lower] = String(value);
                }
            }
        }
        return Object.keys(result).length > 0 ? result : null;
    }

    /**
     * Извлекает токен из пути Bot API Telegram независимо от формата токена.
     */
    #telegramTokenInUrl(url: string): string | undefined {
        return /^https:\/\/api\.telegram\.org\/bot([^/?#]+)/i.exec(url)?.[1];
    }

    /** Убирает известный токен из диагностического текста до передачи логгеру. */
    #redactToken(text: string, token: string | undefined): string {
        return token ? text.replaceAll(token, '***') : text;
    }

    /** Сохраняет тип исключения и убирает из сообщения и стека URL с учётными данными. */
    #normalizeClientError(error: unknown, token: string | undefined): Error | string {
        if (!(error instanceof Error)) {
            return redactUrlsInText(this.#redactToken(String(error), token));
        }
        const message = redactUrlsInText(this.#redactToken(error.message, token));
        const stack = error.stack
            ? redactUrlsInText(this.#redactToken(error.stack, token))
            : undefined;
        if (message === error.message && stack === error.stack) {
            return error;
        }
        const safe = new Error(message);
        if (stack !== undefined) {
            safe.stack = stack;
        }
        return safe;
    }

    /**
     * Читает успешный ответ в формате, заданном флагами запроса.
     * @param response Ответ сервера
     * @returns Разобранный JSON, ArrayBuffer или текст
     */
    async #readSuccessResponse(response: Response): Promise<unknown> {
        if (this.isConvertJson) {
            // Ответы на HEAD и статусы 204/205 не содержат JSON.
            if (
                this.customRequest?.toUpperCase() === 'HEAD' ||
                response.status === 204 ||
                response.status === 205
            ) {
                return null;
            }
            // Потоковый Response читается с байтовым пределом; duck-typed клиент
            // без body (fetch-заглушки) остаётся на response.json().
            const stream = response.body;
            if (stream && typeof stream.getReader === 'function') {
                const text = await this.#readResponseText(response, MAX_RESPONSE_TEXT_BYTES);
                const value: unknown = text.trim() === '' ? null : JSON.parse(text);
                const integerKey = this[JSON_SOURCE_INTEGER];
                if (integerKey !== undefined) {
                    restoreJsonInteger(value, text, integerKey);
                }
                return value;
            }
            return await response.json();
        }
        if (this.isBinaryResponse) {
            return response.arrayBuffer();
        }
        return this.#readResponseText(response, MAX_RESPONSE_TEXT_BYTES);
    }

    /**
     * Читает тело ответа потоком с байтовым пределом.
     *
     * `response.text()`/`json()` буферизуют ответ целиком: скомпрометированный
     * или чужой endpoint мог раздуть память процесса. Для тела ошибки предел
     * не является ошибкой — возвращается прочитанное начало.
     * @param response Ответ сервера
     * @param limit Предел в байтах
     * @param truncate Не бросать при превышении, а вернуть прочитанное
     * @returns Текст ответа
     */
    async #readResponseText(response: Response, limit: number, truncate = false): Promise<string> {
        const body = response.body;
        if (!body || typeof body.getReader !== 'function') {
            return response.text();
        }
        const reader = body.getReader();
        const decoder = new TextDecoder();
        const chunks: Uint8Array[] = [];
        let received = 0;
        let kept = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                if (!value) {
                    continue;
                }
                received += value.byteLength;
                if (received > limit) {
                    await reader.cancel().catch(() => undefined);
                    if (!truncate) {
                        throw new Error(`Ответ превышает предел ${limit} байт.`);
                    }
                    const keep = Math.max(0, value.byteLength - (received - limit));
                    if (keep > 0) {
                        const part = value.subarray(0, keep);
                        chunks.push(part);
                        kept += part.byteLength;
                    }
                    break;
                }
                chunks.push(value);
                kept += value.byteLength;
            }
            const bytes = new Uint8Array(kept);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            }
            return decoder.decode(truncate ? trimIncompleteUtf8Tail(bytes) : bytes);
        } finally {
            reader.releaseLock();
        }
    }

    /**
     * Безопасно читает тело ошибочного ответа для диагностики.
     * Тело обрезается, чтобы большой HTML страницы ошибки не раздул лог.
     *
     * @param response Ответ сервера со статусом, отличным от 2xx
     * @param token Токен из пути Telegram Bot API
     * @returns Текст ответа либо пояснение, почему прочитать не удалось
     */
    async #readErrorBody(response: Response, token: string | undefined): Promise<string> {
        try {
            const text = await this.#readResponseText(response, MAX_ERROR_BODY_BYTES, true);
            const body = redactUrlsInText(this.#redactToken(text, token));
            if (!body) {
                return '<пустое тело>';
            }
            return body.length > 1000 ? `${truncateCodePoints(body, 1000)}…` : body;
        } catch {
            return '<тело ответа недоступно>';
        }
    }

    /**
     * Формирует итоговые заголовки запроса.
     *
     * Заголовки вызывающего кода имеют приоритет, но `Content-Type` подставляется
     * автоматически, если его не задали (кастомный `Authorization`/`X-Viber-Auth-Token`
     * не должен затирать `application/json` у JSON-тела).
     *
     * @param post Тело запроса
     * @returns Заголовки запроса или undefined, если тела и заголовков нет
     */
    #buildHeaders(post: BodyInit | null): Record<string, string> | undefined {
        if (!post && !this.header) {
            return undefined;
        }
        // Собираем обычный объект, а не Headers: заголовки уходят в пользовательский
        // httpClient как есть, и подмена типа сломала бы кастомные реализации.
        const headers: Record<string, string> = {};
        if (this.header) {
            if (isPairList(this.header)) {
                const pairs: [string, string][] = [];
                for (const pair of this.header) {
                    if (Array.isArray(pair)) {
                        pairs.push([String(pair[0] ?? ''), String(pair[1] ?? '')]);
                    }
                }
                new Headers(pairs).forEach((value, name) => {
                    headers[name] = value;
                });
            } else if (isHeadersLike(this.header)) {
                // Свой Headers-совместимый объект (другая реализация fetch, другой realm):
                // конструктор Headers его forEach не вызывает и читает как запись.
                this.header.forEach((value, name) => {
                    headers[name] = value;
                });
            } else {
                for (const [name, value] of Object.entries(this.header)) {
                    // Массив значений заголовка (как в fetch) склеиваем через запятую.
                    headers[name] = isHeaderValueList(value) ? value.join(',') : value;
                }
            }
        }
        const contentTypeKey = Object.keys(headers).find(
            (name) => name.toLowerCase() === 'content-type',
        );
        if (post instanceof FormData) {
            // Content-Type для multipart должен выставить сам fetch — вместе с boundary
            if (contentTypeKey) {
                delete headers[contentTypeKey];
            }
            return headers;
        }
        if (post && !contentTypeKey) {
            Object.assign(headers, Request.HEADER_JSON);
        }
        return headers;
    }

    /**
     * Переносит поля `post` в multipart: FormData — через entries (поля и файлы),
     * обычный объект — с пропуском null/undefined и сериализацией вложенных значений.
     * @param formData Целевая форма
     */
    #appendPostFields(formData: FormData): void {
        const post = this.post;
        if (!post || typeof post !== 'object') {
            return;
        }
        if (post instanceof FormData) {
            for (const [key, value] of post.entries()) {
                formData.append(key, value);
            }
            return;
        }
        for (const [key, value] of Object.entries(post)) {
            if (value === null || value === undefined) {
                continue;
            }
            if (typeof value === 'object') {
                formData.append(key, value instanceof Blob ? value : (JSON.stringify(value) ?? ''));
            } else {
                formData.append(key, String(value));
            }
        }
    }

    /**
     * Собирает multipart-тело, когда `attach` содержит сами данные, а не путь к файлу.
     */
    #buildAttachContentFormData(): FormData {
        const formData = new FormData();
        formData.append(this.attachName, new Blob([this.attach as string]));
        this.#appendPostFields(formData);
        return formData;
    }

    /**
     * Формирует параметры для http запроса
     *
     * @returns {Promise<RequestInit|undefined>} Параметры запроса или undefined, если произошла ошибка
     */
    protected async _getOptions(): Promise<RequestInit | undefined> {
        const options: RequestInit = {};

        // Клиенты фреймворка обращаются к фиксированным доверенным хостам API
        // платформ, а секреты живут в заголовках (Authorization у MAX,
        // X-Viber-Auth-Token, OAuth у Яндекса) и в URL (токен Telegram в path).
        // Автоследование редиректу при компрометации DNS/CDN или редиректе со
        // стороны API унесло бы секреты на сторонний хост — 3xx будет ошибкой
        // запроса, что для фиксированных endpoint'ов корректно.
        options.redirect = 'manual';

        const maxTimeQuery = resolveMaxTimeQueryMs(this.maxTimeQuery);
        if (this.signal) {
            options.signal = this.#linkSignal(this.signal, maxTimeQuery);
        } else if (maxTimeQuery > 0) {
            options.signal = AbortSignal.timeout(maxTimeQuery);
        }

        let post: BodyInit | null = null;
        if (this.attach) {
            post = await this.#resolveAttachPost();
            if (!post) {
                return;
            }
        } else if (this.post || this.postInString) {
            if (this.postInString) {
                post = this.postInString;
            } else if (!(this.post instanceof FormData)) {
                post = JSON.stringify(this.post);
            } else {
                post = this.post;
            }
        }

        if (post) {
            options.body = post;
            options.method = this.customRequest || 'POST';
        }
        const headers = this.#buildHeaders(post);
        if (headers) {
            options.headers = headers;
        }

        if (this.customRequest) {
            options.method = this.customRequest;
        }

        return options;
    }

    /**
     * Собирает тело multipart для `attach`: содержимое, локальный файл или File.
     * @returns Тело FormData либо `null`, если файл не найден/не прочитан (причина в `#error`)
     */
    async #resolveAttachPost(): Promise<BodyInit | null> {
        if (this.isAttachContent) {
            return this.#buildAttachContentFormData();
        }
        if (!(await isFile(this.attach as string))) {
            this.#error = `Не удалось найти файл: ${this.attach}`;
            return null;
        }
        const formData = await this.getAttachFile(this.attach as string, this.attachName);
        if (!formData) {
            this.#error = `Не удалось прочитать файл: ${this.attach}`;
            return null;
        }
        // Добавляем дополнительные поля из this.post в FormData
        this.#appendPostFields(formData);
        return formData;
    }

    /**
     * Сигнал запроса, который срабатывает от внешнего `signal` или по тайм-ауту `maxTimeQuery`.
     * Не `AbortSignal.any()`: в Node 20 он копит память на долгоживущем внешнем сигнале
     * (сигнал long polling живёт всю сессию). Подписка снимается в `#run` после запроса.
     * @param external Внешний сигнал отмены
     * @param maxTimeQuery Нормализованный тайм-аут, мс (0 — без тайм-аута)
     * @returns Сигнал для fetch
     */
    #linkSignal(external: AbortSignal, maxTimeQuery: number): AbortSignal {
        const controller = new AbortController();
        if (external.aborted) {
            controller.abort(external.reason);
            return controller.signal;
        }
        const onAbort = (): void => controller.abort(external.reason);
        external.addEventListener('abort', onAbort, { once: true });
        let timeout: AbortSignal | null = null;
        let onTimeout: (() => void) | null = null;
        if (maxTimeQuery > 0) {
            timeout = AbortSignal.timeout(maxTimeQuery);
            onTimeout = (): void => controller.abort(timeout?.reason);
            timeout.addEventListener('abort', onTimeout, { once: true });
        }
        this.#unlinkSignal = (): void => {
            external.removeEventListener('abort', onAbort);
            if (timeout && onTimeout) {
                timeout.removeEventListener('abort', onTimeout);
            }
        };
        return controller.signal;
    }

    /**
     * Добавляет файл в FormData
     *
     * При ошибке чтения файл не добавляется — ошибка пишется в лог (appContext.logError).
     * Вызывающий код может проверить наличие поля `formData.has(имя)` и не отправлять
     * multipart без вложения.
     *
     * @param {FormData} formData - Объект FormData для добавления файла
     * @param {string} filePath - Путь к файлу
     * @param {string} [fileName='file'] - Имя поля формы для отправки (опционально; по умолчанию 'file')
     */
    public async addAttachFile(
        formData: FormData,
        filePath: string,
        fileName?: string,
    ): Promise<void> {
        const fileData = await fread(filePath);
        if (!fileData.success) {
            this.#appContext?.logError(`Ошибка чтения файла: "${filePath}"`, {
                error: fileData.error,
            });
            return;
        }
        const fileResult = fileData.data as unknown as BufferSource;
        const fileBlob = new Blob([fileResult]);
        formData.append(fileName || 'file', fileBlob, basename(filePath));
    }

    /**
     * Создает FormData для отправки файла
     *
     * @param {string} filePath - Путь к файлу
     * @param {string} [fileName] - Имя файла
     * @returns {Promise<FormData|null>} FormData с файлом; null при ошибке чтения (ошибка логируется)
     */
    public async getAttachFile(filePath: string, fileName?: string): Promise<FormData | null> {
        try {
            const formData = new FormData();
            const fieldName = fileName || 'file';
            await this.addAttachFile(formData, filePath, fileName);
            return formData.has(fieldName) ? formData : null;
        } catch (e) {
            this.#appContext?.logError('Ошибка при чтении файла:', e as Record<string, unknown>);
        }
        return null;
    }

    /**
     * Возвращает последнюю ошибку запроса
     *
     * @returns {Error | string | null} Ошибка (объект Error либо текст) или null, если ошибок не было
     */
    public getError(): Error | string | null {
        return this.#error;
    }
}
