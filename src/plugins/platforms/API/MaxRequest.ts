import { IMaxSendMessage, IMaxParams, IMaxAppApi } from './interfaces';
import { IMaxUploadFile, TMaxUploadFile } from './interfaces/IMaxAppApi';
import { Request } from '../../../api/request/Request';
import { AppContext } from '../../../core/AppContext';
import { Text } from '../../../utils/standard/Text';
import type { IRequestSend } from '../../../api/interfaces/IRequest';
import { platformErrorFromRequest } from '../../../api/request/PlatformError';
import type { BotPlatformError } from '../../../core/utils/errors';
import { T_MAX_APP } from '../Max/constants';
import { getApiErrorLogMeta, getErrorMsg, getErrorToken } from './constants';

/**
 * Базовый URL для всех методов Max API
 */
const MAX_API_ENDPOINT = 'https://platform-api2.max.ru/';
const MAX_MESSAGE_INTERVAL_MS = 500;
/** Предел текста одного сообщения MAX. */
export const MAX_TEXT_LENGTH = 4000;
export const MAX_ATTACHMENTS = 12;
/**
 * Тайм-аут загрузки файла на временный upload-URL MAX.
 * На медленном восходящем канале стандартные 5.5с обрывали загрузку,
 * и карточка/звук молча терялись.
 */
const MAX_UPLOAD_TIMEOUT = 30_000;
/** Паузы между повторами отправки, пока MAX обрабатывает загруженное вложение, мс. */
const ATTACHMENT_RETRY_DELAYS_MS = [500, 1000, 2000];
/** Маркер ответа «вложение ещё обрабатывается» (ошибка attachment.not.ready). */
const NOT_READY = Symbol('attachment.not.ready');
const maxMessageQueues = new Map<string, Promise<void>>();
const maxLastMessageAt = new Map<string, number>();

/**
 * Создаёт неблокирующую процесс задержку для соблюдения лимита MAX.
 */
function waitForMaxInterval(timeout: number): Promise<void> {
    // Без unref(): отправку ждут, и в скрипте без сервера (cron) процесс иначе
    // завершился бы, не отправив сообщение. Пауза — не больше 500 мс.
    return new Promise((resolve) => setTimeout(resolve, timeout));
}

/**
 * Ставит отправки в один диалог в очередь с интервалом не менее 500 мс.
 */
async function waitForMaxMessageTurn(key: string): Promise<void> {
    const previous = maxMessageQueues.get(key) ?? Promise.resolve();
    const current = previous
        .catch(() => undefined)
        .then(async () => {
            const lastMessageAt = maxLastMessageAt.get(key) ?? 0;
            const timeout = Math.max(0, MAX_MESSAGE_INTERVAL_MS - (Date.now() - lastMessageAt));
            if (timeout) {
                await waitForMaxInterval(timeout);
            }
            const sentAt = Date.now();
            maxLastMessageAt.set(key, sentAt);
            const cleanupTimer = setTimeout(() => {
                if (maxLastMessageAt.get(key) === sentAt && !maxMessageQueues.has(key)) {
                    maxLastMessageAt.delete(key);
                }
            }, MAX_MESSAGE_INTERVAL_MS);
            cleanupTimer.unref();
        });
    maxMessageQueues.set(key, current);
    await current;
    if (maxMessageQueues.get(key) === current) {
        maxMessageQueues.delete(key);
    }
}

/**
 * Ошибка MAX «вложение ещё не обработано» (`attachment.not.ready`,
 * `errors.process.attachment.file.not.processed`). Причину MAX присылает в теле
 * ответа, которое Request включает в текст ошибки.
 * @param error Ошибка запроса
 * @returns true, если запрос стоит повторить после паузы
 */
function isAttachmentNotReady(error: unknown): boolean {
    const text = error instanceof Error ? error.message : String(error ?? '');
    return text.includes('attachment.not.ready') || text.includes('file.not.processed');
}

/**
 * Разбирает ответ сервера загрузки MAX.
 * Для image/file это JSON, для audio/video — `retval` (не JSON): такой ответ
 * даёт пустой объект, токен в этом случае берётся с шага POST /uploads.
 *
 * @param body Тело ответа сервера загрузки (текст)
 * @returns Разобранный объект ответа (пустой, если это не JSON-объект)
 */
function parseMaxUploadResponse(body: unknown): Record<string, unknown> {
    if (body && typeof body === 'object') {
        return body as Record<string, unknown>;
    }
    if (typeof body !== 'string' || !body.trim().startsWith('{')) {
        return {};
    }
    try {
        const parsed: unknown = JSON.parse(body);
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

/**
 * Достаёт токен вложения из ответа загрузки: `token` верхнего уровня либо
 * `photos.<id>.token` (формат ответа загрузки изображений).
 *
 * @param uploaded Разобранный ответ сервера загрузки
 * @returns Токен вложения или undefined
 */
function getMaxUploadToken(uploaded: Record<string, unknown>): string | undefined {
    if (typeof uploaded.token === 'string' && uploaded.token) {
        return uploaded.token;
    }
    const photos = uploaded.photos;
    if (photos && typeof photos === 'object') {
        for (const photo of Object.values(photos as Record<string, unknown>)) {
            const token = (photo as { token?: unknown } | null)?.token;
            if (typeof token === 'string' && token) {
                return token;
            }
        }
    }
    return undefined;
}

/**
 * Класс для взаимодействия с API Max.
 * Предоставляет методы для отправки сообщений, загрузки файлов.
 *
 * Экземпляр хранит состояние одного запроса (`Request` с телом, заголовками и
 * последней ошибкой) и не рассчитан на параллельные вызовы: создавайте новый
 * экземпляр на операцию (встроенные адаптеры так и делают).
 *
 * @see https://dev.max.ru/docs-api
 *
 * @group API платформ
 */
export class MaxRequest {
    /**
     * Экземпляр класса для выполнения HTTP-запросов
     *
     */
    readonly #request: Request;

    /**
     * Последняя ошибка (объект ответа API, Error или текст)
     *
     */
    #error: object | string | null;

    /** Последний неуспешный ответ HTTP-клиента: из него собирается BotPlatformError. */
    #lastFailure: IRequestSend<unknown> | null = null;

    /** Метод последнего вызова — попадает в `action` типизированной ошибки. */
    #lastMethod: string | null = null;

    /**
     * Токен доступа к Max API
     */
    public token: string | null;

    /**
     * Флаг для прямой передачи содержимого файла
     * По умолчанию: false
     */
    public isAttachContent: boolean;

    /**
     * Контекст приложения.
     */
    readonly #appContext: AppContext;

    /**
     * Создает экземпляр класса для работы с API Max
     * Устанавливает токен из конфигурации приложения, если он доступен
     *
     * @param appContext Контекст приложения (обязателен)
     */
    public constructor(appContext: AppContext) {
        this.#request = new Request(appContext);
        this.#request.maxTimeQuery = 5500;
        this.isAttachContent = false;
        this.token = null;
        this.#error = null;
        this.#appContext = appContext;
        if (appContext.appConfig.tokens[T_MAX_APP]?.token) {
            this.initToken(appContext.appConfig.tokens[T_MAX_APP].token);
        }
    }

    /**
     * Инициализирует токен доступа к MAX API
     * @param token Токен доступа к MAX API
     */
    public initToken(token: string): void {
        this.token = token;
    }

    /**
     * Устанавливает токен доступа к MAX API
     * @param accessToken Токен доступа
     * @protected
     */
    #setAccessToken(accessToken: string): void {
        if (!this.#request.header) {
            this.#request.header = {} as Record<string, string>;
        }
        (this.#request.header as Record<string, string>).Authorization = accessToken;
    }

    /**
     * Собирает тело сообщения MAX, сохраняя совместимость со старым плоским массивом кнопок.
     */
    #buildMessage(text: string, params: IMaxParams | null): Record<string, unknown> | null {
        const message: Record<string, unknown> = {};
        // Пробельный текст — пустое сообщение: без вложений MAX такой запрос не нужен.
        if (text?.trim()) {
            if (text.length > MAX_TEXT_LENGTH) {
                this.#appContext.logWarn(
                    `MaxRequest: текст превышает лимит ${MAX_TEXT_LENGTH} символов и будет сокращён.`,
                );
            }
            message.text = Text.resize(text, MAX_TEXT_LENGTH);
        }
        if (!params) {
            return message.text ? message : null;
        }

        const mediaLimit = params.keyboard ? MAX_ATTACHMENTS - 1 : MAX_ATTACHMENTS;
        const sourceAttachments = params.attachments || [];
        if (sourceAttachments.length > mediaLimit) {
            this.#appContext.logWarn(
                `MaxRequest: число медиавложений превышает доступный лимит ${mediaLimit}; лишние вложения не будут отправлены.`,
            );
        }
        const attachments: Record<string, unknown>[] = sourceAttachments
            .slice(0, mediaLimit)
            .map((attachment) => attachment as unknown as Record<string, unknown>);
        if (params.keyboard) {
            const buttons = params.keyboard.buttons;
            attachments.push({
                type: 'inline_keyboard',
                payload: {
                    buttons: buttons.length && !Array.isArray(buttons[0]) ? [buttons] : buttons,
                },
            });
        }
        if (attachments.length) {
            message.attachments = attachments;
        }
        if (params.link !== undefined && params.link.mid !== '') {
            message.link = { type: params.link.type, mid: params.link.mid };
        }
        return message.text || message.attachments ? message : null;
    }

    /**
     * Выполняет вызов метода MAX API
     * @param method Название метода MAX API
     * @returns Результат выполнения метода или null при ошибке
     */
    public async call<T extends IMaxAppApi>(method: string): Promise<T | null> {
        const result = await this.#call<T>(method, false);
        // Без allowNotReady #call не возвращает маркер NOT_READY — сужаем тип.
        return result === NOT_READY ? null : result;
    }

    /**
     * Вызов метода API.
     * @param method Название метода MAX API
     * @param allowNotReady Не логировать ошибку `attachment.not.ready` — вызывающий повторит запрос
     * @returns Результат, `null` при ошибке или `NOT_READY`, если вложение ещё обрабатывается
     */
    async #call<T extends IMaxAppApi>(
        method: string,
        allowNotReady: boolean,
    ): Promise<T | null | typeof NOT_READY> {
        this.#lastMethod = method;
        this.#lastFailure = null;
        if (this.token) {
            this.#request.header = null;
            this.#setAccessToken(this.token);
            const data = await this.#request.send<T>(MAX_API_ENDPOINT + method);
            if (data.status && data.data) {
                return data.data;
            }
            if (allowNotReady && isAttachmentNotReady(data.err)) {
                return NOT_READY;
            }
            this.#error = data;
            this.#lastFailure = data;
            this.#log(data.err);
        } else {
            this.#log(getErrorToken(T_MAX_APP, 'call'));
        }
        return null;
    }

    /**
     * Типизированная ошибка последнего неуспешного вызова.
     *
     * `call()` возвращает `null`, поэтому `Retry-After` из ответа 429 иначе
     * теряется. Адаптер передаёт ошибку ядру через `IPlatformOperationOutcome`,
     * и `StreamingReply` учитывает паузу перед следующей правкой.
     *
     * Ошибка относится к последнему вызову этого экземпляра; для параллельных
     * операций создавайте отдельный `MaxRequest`.
     * @returns Ошибка платформы или `null`, если последний вызов успешен
     *
     * @example
     * ```ts
     * const error = api.getPlatformError();
     * if (error?.kind === 'rate_limit') {
     *     await delay(error.retryAfterMs ?? 1000);
     * }
     * ```
     */
    public getPlatformError(): BotPlatformError | null {
        const failure = this.#lastFailure;
        if (!failure || failure.status) {
            return null;
        }
        return platformErrorFromRequest(failure, {
            platform: T_MAX_APP,
            ...(this.#lastMethod === null ? {} : { action: this.#lastMethod }),
        });
    }

    /**
     * Последний вызов отклонён API MAX ошибкой запроса (HTTP 4xx, кроме 401/403/429
     * и `attachment.not.ready`): кэшированный документ в таком случае загружается
     * заново. Сетевые сбои, тайм-ауты, 5xx и ожидание обработки вложения — нет.
     * @returns `true`, если платформа явно отклонила последний запрос
     * @internal
     */
    public isLastRequestRejected(): boolean {
        const failure = this.#lastFailure;
        if (!failure || failure.status) {
            return false;
        }
        const status = failure.httpStatus;
        if (
            typeof status !== 'number' ||
            status < 400 ||
            status >= 500 ||
            status === 401 ||
            status === 403 ||
            status === 429
        ) {
            return false;
        }
        return !isAttachmentNotReady(failure.err) && !isAttachmentNotReady(failure.errorBody ?? '');
    }

    /**
     * Отправляет сообщение с вложениями, повторяя запрос, пока MAX обрабатывает файл.
     *
     * MAX отвечает ошибкой `attachment.not.ready`, если сообщение с вложением
     * отправлено сразу после загрузки файла (документация POST /uploads советует
     * повтор с растущим интервалом). Без повтора терялся бы весь ответ, включая текст.
     * Повторяем до 3 раз с паузами 0,5 / 1 / 2 с (таймеры не держат процесс).
     *
     * @param method Метод API (`messages` или `answers`)
     * @param get Query-параметры запроса
     * @param post Тело запроса
     * @param hasAttachments Есть ли вложения (без них повтор не нужен)
     * @returns Результат вызова или null при ошибке
     */
    async #callWithAttachmentRetry<T extends IMaxAppApi>(
        method: string,
        get: Record<string, string>,
        post: Record<string, unknown>,
        hasAttachments: boolean,
    ): Promise<T | null> {
        for (let attempt = 0; ; attempt++) {
            // Request сбрасывает get/post после каждого send — задаём заново.
            this.#request.get = get;
            this.#request.post = post;
            const canRetry = hasAttachments && attempt < ATTACHMENT_RETRY_DELAYS_MS.length;
            const result = await this.#call<T>(method, canRetry);
            if (result !== NOT_READY) {
                return result;
            }
            await waitForMaxInterval(ATTACHMENT_RETRY_DELAYS_MS[attempt] as number);
        }
    }

    /**
     * Загружает файл на сервера Max
     * @param file Путь к файлу или его содержимое
     * @param type Тип загружаемого файла
     * @returns Информация о загруженном файле или null при ошибке
     */
    public upload(file: string, type: TMaxUploadFile): Promise<IMaxUploadFile | null>;
    /** @internal */
    public upload(file: File, type: TMaxUploadFile): Promise<IMaxUploadFile | null>;
    public async upload(file: string | File, type: TMaxUploadFile): Promise<IMaxUploadFile | null> {
        if (this.token) {
            // MAX сначала выдаёт временный upload URL, а файл принимается уже этим URL.
            this.#request.get = { type };
            this.#request.post = null;
            this.#request.customRequest = 'POST';
            const uploadTarget = await this.call<IMaxUploadFile>('uploads');
            this.#request.get = null;
            this.#request.customRequest = null;
            if (!uploadTarget?.url) {
                return null;
            }

            if (typeof file === 'string') {
                this.#request.attach = file;
                this.#request.attachName = 'data';
                this.#request.isAttachContent = this.isAttachContent;
            } else {
                const body = new FormData();
                body.append('data', file);
                this.#request.post = body;
            }
            this.#request.header = Request.HEADER_FORM_DATA;
            // Ответ сервера загрузки читаем текстом: для image/file это JSON
            // с token, а для audio/video — `retval` (не JSON), токен для них
            // выдан на первом шаге.
            this.#request.isConvertJson = false;
            const previousTimeout = this.#request.maxTimeQuery;
            this.#request.maxTimeQuery = MAX_UPLOAD_TIMEOUT;
            let data;
            try {
                data = await this.#request.send<string>(uploadTarget.url);
            } finally {
                this.#request.maxTimeQuery = previousTimeout;
            }
            if (data.status) {
                const uploaded = parseMaxUploadResponse(data.data);
                // audio/video: токен выдан на шаге POST /uploads;
                // image/file: токен приходит в ответе загрузки.
                const token = uploadTarget.token ?? getMaxUploadToken(uploaded);
                if (token) {
                    return {
                        ...uploaded,
                        url: uploadTarget.url,
                        token,
                    };
                }
                this.#appContext.logWarn(
                    `MaxRequest.upload(): сервер загрузки не вернул token для типа "${type}" — вложение не может быть отправлено.`,
                );
                return null;
            }
            this.#lastFailure = data;
            this.#error = data;
            this.#log(data.err);
        } else {
            this.#log(getErrorToken(T_MAX_APP, 'upload'));
        }
        return null;
    }

    /**
     * Отправляет сообщение пользователю или в чат
     *
     * Отправка идёт через очередь (waitForMaxMessageTurn): не чаще
     * 1 сообщения в 500 мс на диалог.
     *
     * @param peerId Идентификатор получателя (user_id или chat_id)
     * @param message Текст сообщения; пустой или пробельный считается отсутствием текста
     * @param params Дополнительные параметры (клавиатура, вложения и т.д.)
     * @param recipientType 'user' | 'chat' = 'user' — адресат: user_id или chat_id в query
     * @returns Информация об отправленном сообщении или null, если отправлять нечего либо запрос не выполнен
     */
    public async messagesSend(
        peerId: number | string,
        message: string,
        params: IMaxParams | null = null,
        recipientType: 'user' | 'chat' = 'user',
    ): Promise<IMaxSendMessage | null> {
        this.#lastFailure = null;
        const requestBody = this.#buildMessage(message, params);
        if (!requestBody) {
            this.#appContext.logWarn(
                'MaxRequest.messagesSend(): сообщение не содержит текста или вложений и не будет отправлено.',
            );
            return null;
        }
        await waitForMaxMessageTurn(`${this.token ?? ''}:${recipientType}:${peerId}`);
        try {
            return await this.#callWithAttachmentRetry<IMaxSendMessage>(
                'messages',
                { [`${recipientType}_id`]: String(peerId) },
                requestBody,
                Array.isArray(requestBody.attachments) && requestBody.attachments.length > 0,
            );
        } finally {
            this.#request.get = null;
        }
    }

    /**
     * Отправляет результат обработки нажатия callback-кнопки MAX.
     * Пустой или пробельный ответ не отправляется: MAX требует содержимое сообщения или уведомления.
     *
     * @param callbackId Идентификатор callback из входящего webhook
     * @param text Текст сообщения, отображаемого после нажатия; пустой или пробельный считается отсутствием текста
     * @param params Клавиатура и вложения для сообщения
     * @param dialogId Идентификатор диалога для соблюдения лимита двух callback-ответов в секунду
     * @returns Ответ MAX API или `null`, если запрос не выполнен
     *
     * @example
     * ```ts
     * await api.answerCallback('callback-id', 'Заказ добавлен в корзину');
     * ```
     */
    public async answerCallback(
        callbackId: string,
        text: string,
        params: IMaxParams | null = null,
        dialogId?: number | string,
    ): Promise<IMaxAppApi | null> {
        const message = this.#buildMessage(text, params);
        if (!message) {
            this.#appContext.logWarn(
                'MaxRequest.answerCallback(): не указан текст или вложения; ответ не будет отправлен.',
            );
            return null;
        }
        if (dialogId !== undefined) {
            await waitForMaxMessageTurn(`${this.token ?? ''}:answer:${dialogId}`);
        }
        try {
            return await this.#callWithAttachmentRetry<IMaxAppApi>(
                'answers',
                { callback_id: callbackId },
                { message },
                Array.isArray(message.attachments) && message.attachments.length > 0,
            );
        } finally {
            this.#request.get = null;
        }
    }

    /**
     * Изменяет ранее отправленное сообщение (`PUT /messages?message_id={mid}`).
     * Отсутствие attachments сохраняет текущие вложения, явный пустой список
     * удаляет их. Непустые вложения и клавиатура собираются как при отправке.
     * @param mid Идентификатор сообщения (`body.mid`)
     * @param message Новый текст; пустой или пробельный считается отсутствием текста
     * @param params Клавиатура и вложения
     * @returns Ответ MAX API или `null`, если менять нечего либо запрос не выполнен
     *
     * @example
     * ```ts
     * await api.messagesEdit('mid.12345', 'Обновлённый текст');
     * ```
     */
    public async messagesEdit(
        mid: string,
        message: string,
        params: IMaxParams | null = null,
    ): Promise<IMaxAppApi | null> {
        const clearAttachments = params?.attachments?.length === 0 && !params?.keyboard;
        const requestBody = this.#buildMessage(message, params) ?? (clearAttachments ? {} : null);
        if (!requestBody) {
            this.#appContext.logWarn(
                'MaxRequest.messagesEdit(): не указан текст или вложения; сообщение не изменено.',
            );
            return null;
        }
        if (clearAttachments) {
            requestBody.attachments = [];
        }
        this.#request.get = { message_id: mid };
        this.#request.post = requestBody;
        this.#request.customRequest = 'PUT';
        try {
            const res = await this.#call<IMaxAppApi>('messages', false);
            return res !== null && res !== NOT_READY && res.success === true ? res : null;
        } finally {
            this.#request.get = null;
            this.#request.customRequest = null;
        }
    }

    /**
     * Удаляет ранее отправленное сообщение (`DELETE /messages?message_id={mid}`).
     * @param mid Идентификатор сообщения (`body.mid`)
     * @returns `true`, если MAX подтвердил удаление
     *
     * @example
     * ```ts
     * await api.messagesDelete('mid.12345');
     * ```
     */
    public async messagesDelete(mid: string): Promise<boolean> {
        this.#request.get = { message_id: mid };
        // DELETE /messages не должен зависеть от того, что конструктор положил
        // post={}: тело в запросе на удаление не передаётся.
        this.#request.post = null;
        this.#request.customRequest = 'DELETE';
        try {
            const res = await this.#call<IMaxAppApi>('messages', false);
            return res !== null && res !== NOT_READY && res.success === true;
        } finally {
            this.#request.get = null;
            this.#request.customRequest = null;
        }
    }

    /**
     * Показывает действие в диалоге (`POST /chats/{chatId}/actions`): «печатает»,
     * отправку фото и т.д. Действие живёт несколько секунд или до сообщения бота.
     * @param chatId Идентификатор чата (`chat_id` из вебхука; у личных диалогов MAX отдаёт его тоже)
     * @param action Действие из `SenderAction` (`'typing_on'` — набор текста)
     * @returns `true`, если MAX подтвердил показ
     *
     * @example
     * ```ts
     * await api.sendAction(chatId, 'typing_on');
     * ```
     */
    public async sendAction(chatId: number | string, action: string): Promise<boolean> {
        this.#request.post = { action };
        try {
            const res = await this.#call<IMaxAppApi>(
                `chats/${encodeURIComponent(String(chatId))}/actions`,
                false,
            );
            return res !== null && res !== NOT_READY && res.success === true;
        } finally {
            // send() сбрасывает тело после вызова; явная очистка — тот же стиль,
            // что у messagesEdit: состояние запроса не «залипает» при ошибке.
            this.#request.post = null;
        }
    }

    /**
     * Регистрирует событие для получения уведомлений о новых сообщениях в MAX
     *
     * При невалидных аргументах (не-HTTPS URL, явный порт,
     * secret вне [A-Za-z0-9_-]{5,256}) — warn и Promise.resolve(null)
     * без вызова API.
     *
     * @param url URL для получения уведомлений
     * @param params Секрет webhook и список получаемых типов обновлений
     * @returns Ответ MAX API или null при ошибке
     */
    public subscriptions(
        url: string,
        params: { update_types?: string[]; secret?: string } | null = null,
    ): Promise<IMaxAppApi | null> {
        let webhookUrl: URL;
        try {
            webhookUrl = new URL(url);
        } catch {
            this.#appContext.logWarn('MaxRequest.subscriptions(): передан некорректный URL.');
            return Promise.resolve(null);
        }
        if (webhookUrl.protocol !== 'https:') {
            this.#appContext.logWarn(
                'MaxRequest.subscriptions(): webhook должен использовать HTTPS.',
            );
            return Promise.resolve(null);
        }
        if (webhookUrl.port) {
            this.#appContext.logWarn(
                'MaxRequest.subscriptions(): webhook MAX должен использовать стандартный HTTPS-порт 443 без явного порта в URL.',
            );
            return Promise.resolve(null);
        }
        if (params?.secret && !/^[a-zA-Z0-9_-]{5,256}$/.test(params.secret)) {
            this.#appContext.logWarn(
                'MaxRequest.subscriptions(): secret должен содержать 5–256 символов A-Z, a-z, 0-9, _ или -.',
            );
            return Promise.resolve(null);
        }
        this.#request.post = {
            url: webhookUrl.toString(),
            ...(params ?? {}),
        };
        return this.call('subscriptions');
    }

    /**
     * Пишет информацию об ошибках через AppContext.logError (структурированный логгер)
     * @param error Текст ошибки для логирования
     */
    #log(error: Error | string = ''): void {
        if (this.#request.getError() === null) {
            this.#appContext.diagnostics?.apiError(error);
        }
        this.#appContext.logError(getErrorMsg(error, 'MaxRequest', this.#request.url), {
            error,
            ...getApiErrorLogMeta(this.#error),
        });
    }
}
