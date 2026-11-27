/**
 * Модуль для отправки HTTP-запросов.
 * Предоставляет функционал для работы с различными типами запросов и ответов
 */
import { fread, httpBuildQuery, IGetParams, isFile } from '../../utils';
import { AppContext, EMetric, THttpClient } from '../../core';
import { IRequestSend } from '../interfaces/IRequest';
import { basename } from 'path';

/** Сколько переходов по редиректам допускает один вызов в режиме `'follow'`. */
const MAX_REDIRECTS = 3;
/** Статусы, которые Request обрабатывает как редирект в режиме `'follow'`. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/**
 * Заголовки, которые не переносятся на другой origin при редиректе: они выданы
 * исходному хосту, и передача их следующему серверу была бы утечкой. Поведение
 * совпадает с fetch (undici), который так же снимает их при смене origin.
 */
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

/**
 * Класс для отправки HTTP-запросов к API различных платформ. Используется внутри адаптеров для взаимодействия с внешними сервисами.
 * Поддерживает различные типы запросов, заголовки и отправку файлов
 *
 * @class Request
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
     * HTTP-заголовки запроса
     */
    public header: HeadersInit | null;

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
     * Максимальное время ожидания ответа (мс). По умолчанию 2000 мс. Переопределить можно через свойство.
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
     * `Cookie` и `Proxy-Authorization` снимаются — они выданы исходному серверу.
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
        if (url) {
            this.url = url;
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
        let url: string = this.url || '';
        if (this.get) {
            url += '?' + httpBuildQuery(this.get);
        }
        return url;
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
                        url: this.url,
                        method: this.customRequest || 'POST',
                        status: response.status || 0,
                    });
                }
                if (response.ok) {
                    if (this.isConvertJson) {
                        return await response.json();
                    }
                    if (this.isBinaryResponse) {
                        return (await response.arrayBuffer()) as T;
                    }
                    return await response.text();
                }
                // Платформы отдают причину отказа в теле ответа (Telegram — description,
                // VK — error_msg). Без него в логах остаётся только код статуса,
                // по которому невозможно понять, что именно не понравилось API.
                this.#httpStatus = response.status;
                this.#responseHeaders = this.#collectResponseHeaders(response);
                const token = this.#telegramTokenInUrl(this.url);
                this.#errorBody = await this.#readErrorBody(response, token);
                this.#error =
                    `Не удалось получить данные с "${this.#redactToken(this.url, token)}". ` +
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
                next = this.#resolveRedirectUrl(url, location);
            } catch (error) {
                this.#httpStatus = response.status;
                this.#responseHeaders = this.#collectResponseHeaders(response);
                throw error;
            }
            current = this.#switchToGetIfNeeded(current, response.status);
            if (next.crossOrigin) {
                current = this.#withoutSensitiveHeaders(current);
            }
            url = next.url;
        }
    }

    /**
     * Проверяет адрес редиректа: протокол без понижения, без логина/пароля и
     * только на хост из allowlist. Запись allowlist — `host` (порт протокола
     * по умолчанию) или `host:port` (ровно этот порт): редирект на другой порт
     * того же хоста увёл бы запрос к другому сервису.
     *
     * @param currentUrl URL, с которого пришёл редирект
     * @param location Значение заголовка `Location` (может быть относительным)
     * @returns Абсолютный URL следующего запроса и признак смены origin
     * @throws {Error} Адрес не прошёл проверку безопасности
     */
    #resolveRedirectUrl(
        currentUrl: string,
        location: string,
    ): { url: string; crossOrigin: boolean } {
        let next: URL;
        try {
            next = new URL(location, currentUrl);
        } catch {
            throw new Error('Request: редирект содержит некорректный Location.');
        }
        const current = new URL(currentUrl);
        if (next.username || next.password) {
            throw new Error('Request: редирект с логином или паролем в URL запрещён.');
        }
        // Понижение https → http унесло бы заголовки с секретами открытым текстом.
        if (
            next.protocol !== 'https:' &&
            !(current.protocol === 'http:' && next.protocol === 'http:')
        ) {
            throw new Error('Request: редирект с понижением протокола запрещён.');
        }
        const host = next.hostname.toLowerCase();
        const hostWithPort = next.host.toLowerCase();
        const allowed = (this.allowRedirectHosts ?? []).some((item) => {
            const allowedHost = item.trim().toLowerCase();
            if (allowedHost.length === 0) {
                return false;
            }
            // Запись с портом — точное совпадение hostname:port; без порта —
            // только порт протокола по умолчанию (URL нормализует его в '').
            return allowedHost.includes(':')
                ? allowedHost === hostWithPort
                : allowedHost === host && next.port === '';
        });
        if (!allowed) {
            throw new Error(
                `Request: редирект на адрес "${hostWithPort}" не разрешён (allowRedirectHosts).`,
            );
        }
        return { url: next.href, crossOrigin: next.origin !== current.origin };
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
     * Убирает заголовки, выданные исходному origin, при переходе на другой
     * (другой хост или порт). `Authorization` и `Cookie` — учётные данные
     * конкретного сервера; отправлять их следующему allowlist-хосту нельзя.
     *
     * @param options Параметры текущего запроса
     * @returns Параметры запроса без чувствительных заголовков
     */
    #withoutSensitiveHeaders(options: RequestInit): RequestInit {
        if (!options.headers) {
            return options;
        }
        if (options.headers instanceof Headers || Array.isArray(options.headers)) {
            const copy = new Headers(options.headers);
            for (const name of SENSITIVE_REDIRECT_HEADERS) {
                copy.delete(name);
            }
            return { ...options, headers: copy };
        }
        const copy: Record<string, string> = {};
        for (const [name, value] of Object.entries(options.headers)) {
            if (!SENSITIVE_REDIRECT_HEADERS.has(name.toLowerCase())) {
                copy[name] = value;
            }
        }
        return { ...options, headers: copy };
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
                result[name.toLowerCase()] = value;
            });
        } else {
            for (const [name, value] of Object.entries(headers)) {
                if (value !== undefined) {
                    result[name.toLowerCase()] = String(value);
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

    /** Сохраняет тип исключения и удаляет токен из диагностического сообщения. */
    #normalizeClientError(error: unknown, token: string | undefined): Error | string {
        if (!(error instanceof Error)) {
            return this.#redactToken(String(error), token);
        }
        const message = this.#redactToken(error.message, token);
        return message === error.message && (!token || !error.stack?.includes(token))
            ? error
            : new Error(message);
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
            const body = this.#redactToken(await response.text(), token);
            if (!body) {
                return '<пустое тело>';
            }
            return body.length > 1000 ? `${body.substring(0, 1000)}…` : body;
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
    #buildHeaders(post: BodyInit | null): HeadersInit | undefined {
        if (!post && !this.header) {
            return undefined;
        }
        // Собираем обычный объект, а не Headers: заголовки уходят в пользовательский
        // httpClient как есть, и подмена типа сломала бы кастомные реализации.
        const headers: Record<string, string> = {};
        if (this.header) {
            if (this.header instanceof Headers || Array.isArray(this.header)) {
                new Headers(this.header).forEach((value, name) => {
                    headers[name] = value;
                });
            } else {
                Object.assign(headers, this.header);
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
     * Собирает multipart-тело, когда `attach` содержит сами данные, а не путь к файлу.
     */
    #buildAttachContentFormData(): FormData {
        const formData = new FormData();
        formData.append(this.attachName, new Blob([this.attach as string]));
        if (this.post && typeof this.post === 'object') {
            for (const [key, value] of Object.entries(this.post)) {
                formData.append(
                    key,
                    typeof value === 'object' ? JSON.stringify(value) : String(value),
                );
            }
        }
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

        if (this.signal) {
            options.signal = this.#linkSignal(this.signal);
        } else if (this.maxTimeQuery) {
            options.signal = AbortSignal.timeout(this.maxTimeQuery);
        }

        let post: BodyInit | null = null;
        if (this.attach) {
            if (this.isAttachContent) {
                post = this.#buildAttachContentFormData();
            } else if (await isFile(this.attach)) {
                const formData = await this.getAttachFile(this.attach, this.attachName);
                if (!formData) {
                    this.#error = `Не удалось прочитать файл: ${this.attach}`;
                    return;
                }
                // Добавляем дополнительные поля из this.post в FormData
                if (this.post && typeof this.post === 'object') {
                    for (const [key, value] of Object.entries(this.post)) {
                        formData.append(
                            key,
                            typeof value === 'object' ? JSON.stringify(value) : String(value),
                        );
                    }
                }
                post = formData;
            } else {
                this.#error = `Не удалось найти файл: ${this.attach}`;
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
     * Сигнал запроса, который срабатывает от внешнего `signal` или по тайм-ауту `maxTimeQuery`.
     * Не `AbortSignal.any()`: в Node 20 он копит память на долгоживущем внешнем сигнале
     * (сигнал long polling живёт всю сессию). Подписка снимается в `#run` после запроса.
     * @param external Внешний сигнал отмены
     * @returns Сигнал для fetch
     */
    #linkSignal(external: AbortSignal): AbortSignal {
        const controller = new AbortController();
        if (external.aborted) {
            controller.abort(external.reason);
            return controller.signal;
        }
        const onAbort = (): void => controller.abort(external.reason);
        external.addEventListener('abort', onAbort, { once: true });
        this.#unlinkSignal = (): void => external.removeEventListener('abort', onAbort);
        if (this.maxTimeQuery) {
            const timeout = AbortSignal.timeout(this.maxTimeQuery);
            timeout.addEventListener('abort', () => controller.abort(timeout.reason), {
                once: true,
            });
        }
        return controller.signal;
    }

    /**
     * Добавляет файл в FormData
     *
     * При ошибке чтения файл не добавляется — ошибка пишется в лог (appContext.logError),
     * FormData возвращается без файла.
     *
     * @param {FormData} formData - Объект FormData для добавления файла
     * @param {string} filePath - Путь к файлу
     * @param {string} [fileName='file'] - Имя файла для отправки (опционально; по умолчанию 'file')
     */
    public async addAttachFile(
        formData: FormData,
        filePath: string,
        fileName?: string,
    ): Promise<void> {
        const fileData = await fread(filePath);
        if (fileData.success) {
            const fileResult = fileData.data as unknown as BufferSource;
            const fileBlob = new Blob([fileResult]);
            formData.append(fileName || 'file', fileBlob, basename(filePath));
        } else {
            this.#appContext?.logError(`Ошибка чтения файла: "${filePath}"`, {
                error: fileData.error,
            });
        }
    }

    /**
     * Создает FormData для отправки файла
     *
     * @param {string} filePath - Путь к файлу
     * @param {string} [fileName] - Имя файла
     * @returns {FormData|null} FormData с файлом; при ошибке чтения возвращается FormData без файла (ошибка логируется), null — только при исключении
     */
    public async getAttachFile(filePath: string, fileName?: string): Promise<FormData | null> {
        try {
            const formData = new FormData();
            await this.addAttachFile(formData, filePath, fileName);
            return formData;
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
