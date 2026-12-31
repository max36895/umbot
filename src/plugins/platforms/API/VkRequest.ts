import { getCrypto } from '../../../utils/lazyModule';
import {
    IVkApi,
    IVkDocSave,
    IVkParams,
    IVkParamsUsersGet,
    IVkPhotosSave,
    IVKSendMessage,
    IVkUploadFile,
    IVkUploadServer,
    IVkUsersGet,
    TVkDocType,
    TVkPeerId,
} from './interfaces';
import { Request } from '../../../api/request/Request';
import { AppContext } from '../../../core/AppContext';
import { Text } from '../../../utils/standard/Text';
import { httpBuildQuery } from '../../../utils/standard/util';
import type { IRequestSend } from '../../../api/interfaces/IRequest';
import { delayUnlessAborted } from '../../../core/utils/promise';
import { tryParse } from '../Base/utils';
import { T_VK } from '../VK/constants';
import { getApiErrorLogMeta, getErrorMsg, getErrorToken } from './constants';

/**
 * Версия VK API по умолчанию
 */
const VK_API_VERSION = '5.199';
/**
 * Потолок текста одного сообщения в umbot: 4096 — лимит `messages.edit`;
 * сам `messages.send` принимает до 9000 символов.
 */
export const VK_MESSAGE_MAX_LENGTH = 4096;
/**
 * Тайм-аут загрузки файлов на сервера VK.
 * Файлы могут передаваться долго, поэтому для upload он увеличен
 * относительно стандартных 5.5 с.
 */
const VK_UPLOAD_TIMEOUT = 30_000;
/** Коды VK, означающие временное ограничение частоты запросов. */
const VK_RATE_LIMIT_CODES = new Set([6, 9]);
/**
 * Явные сообщения VK о неверном идентификаторе вложения.
 * Код 100 сам по себе говорит об ошибке любого параметра, а не только вложения.
 */
const VK_INVALID_ATTACHMENT_REASON =
    /^(?:(?:invalid|wrong|expired) attachments?(?: (?:id|token))?|attachments?(?: (?:id|token))? (?:not found|(?:(?:is|are) )?(?:invalid|expired)))$/iu;
/** Всего попыток запроса при ошибках 6/9, включая первую. */
const VK_RATE_LIMIT_MAX_ATTEMPTS = 2;
/** Пауза перед повтором после ошибки 6/9, мс. */
const VK_RATE_LIMIT_RETRY_DELAY_MS = 1000;

/**
 * Базовый URL для всех методов VK API
 */
const VK_API_ENDPOINT = 'https://api.vk.ru/method/';

/** Числовой идентификатор VK (пользователь, чат 2000000000+, сообщество с минусом). */
const VK_NUMERIC_ID = /^-?\d{1,15}$/;

/** Формат ответа v2/bulk_upload: files.fileN.{sha,secret}. */
interface IVkBulkUploadFile {
    /** Хеш загруженного файла. */
    readonly sha?: unknown;
    /** Секрет загруженного файла. */
    readonly secret?: unknown;
}

/** Состояние HTTP-запроса VK, которое Request сбрасывает после отправки. */
interface IVkRequestState {
    readonly header: Request['header'];
    readonly post: Request['post'];
    readonly postInString: Request['postInString'];
    readonly attach: Request['attach'];
    readonly attachName: Request['attachName'];
    readonly isAttachContent: Request['isAttachContent'];
    readonly signal: Request['signal'];
}

/**
 * Проверяет, что ответ VK — временное ограничение частоты запросов (коды 6/9).
 * @param data Тело ответа
 * @returns true для кодов 6 и 9
 */
function isVkRateLimitResponse(data: unknown): boolean {
    if (typeof data !== 'object' || data === null) {
        return false;
    }
    const error = (data as { error?: unknown }).error;
    if (typeof error !== 'object' || error === null) {
        return false;
    }
    const code = (error as { error_code?: unknown }).error_code;
    return typeof code === 'number' && VK_RATE_LIMIT_CODES.has(code);
}

/**
 * Проверяет, что URL — новый сервер загрузки фото v2/bulk_upload.
 * @param url Адрес загрузки из API
 * @returns true для bulk_upload фото
 */
function isVkPhotoBulkUploadUrl(url: string): boolean {
    try {
        const path = new URL(url).pathname;
        return path.includes('/photo/') && path.includes('/v2/bulk_upload');
    } catch {
        return false;
    }
}

/**
 * Приводит ответ v2/bulk_upload к прежнему контракту `IVkUploadFile.photo`.
 * VK возвращает files.file1.{sha,secret}; `photos.saveMessagesPhoto` принимает
 * `photo` в формате `sha_secret`, как и для старого ответа.
 * @param file Ответ загрузки
 * @returns Ответ с полем photo, если его удалось собрать
 */
function normalizeVkUploadFile(file: IVkUploadFile): IVkUploadFile {
    if (file.photo) {
        return file;
    }
    const files = (file as unknown as { files?: unknown }).files;
    if (typeof files !== 'object' || files === null || Array.isArray(files)) {
        return file;
    }
    const entries = files as Record<string, unknown>;
    const first = entries.file1 ?? Object.values(entries)[0];
    if (typeof first !== 'object' || first === null) {
        return file;
    }
    const entry = first as IVkBulkUploadFile;
    if (
        typeof entry.sha !== 'string' ||
        entry.sha === '' ||
        typeof entry.secret !== 'string' ||
        entry.secret === ''
    ) {
        return file;
    }
    return { ...file, photo: `${entry.sha}_${entry.secret}` };
}

/**
 * Класс для взаимодействия с API ВКонтакте.
 * Предоставляет методы для отправки сообщений, загрузки файлов и работы с другими функциями API.
 *
 * Экземпляр хранит состояние одного запроса (`Request` с телом, заголовками и
 * последней ошибкой) и не рассчитан на параллельные вызовы: создавайте новый
 * экземпляр на операцию (встроенные адаптеры так и делают).
 *
 * @see https://vk.ru/dev/bots_docs
 *
 * @example
 * ```ts
 * import { VkRequest } from 'umbot/plugins';
 *
 * // Создание экземпляра (appContext обязателен)
 * const vk = new VkRequest(appContext);
 * vk.initToken('your-vk-token');
 *
 * // Отправка простого сообщения
 * await vk.messagesSend(12345, 'Привет!');
 *
 * // Отправка сообщения с клавиатурой
 * const keyboard = {
 *   one_time: true,
 *   buttons: [[{
 *     action: {
 *       type: 'text',
 *       label: 'Кнопка',
 *       payload: '{"button": 1}'
 *     },
 *     color: 'primary'
 *   }]]
 * };
 *
 * await vk.messagesSend(12345, 'Выберите действие:', {
 *   keyboard: JSON.stringify(keyboard)
 * });
 *
 * // Загрузка и отправка фото.
 * // Поля photo/server/hash у IVkUploadFile опциональны —
 * // перед вызовом photosSaveMessagesPhoto проверяем их наличие
 * const server = await vk.photosGetMessagesUploadServer(12345);
 * if (server) {
 *   const upload = await vk.upload(server.upload_url, 'path/to/photo.jpg', 'photo');
 *   if (upload?.photo && upload?.server && upload?.hash) {
 *     const photo = await vk.photosSaveMessagesPhoto(
 *       upload.photo,
 *       upload.server,
 *       upload.hash
 *     );
 *     if (photo?.[0]) {
 *       await vk.messagesSend(12345, 'Фото:', {
 *         attachments: [`photo${photo[0].owner_id}_${photo[0].id}`]
 *       });
 *     }
 *   }
 * }
 * ```
 *
 * @group API платформ
 */
export class VkRequest {
    /**
     * Текущая используемая версия VK API
     */
    readonly #vkApiVersion: string;

    /**
     * Экземпляр класса для выполнения HTTP-запросов
     */
    protected _request: Request;

    /**
     * Последняя ошибка (объект ответа API, Error или текст)
     */
    protected _error: object | string | null;

    /** Последний неуспешный результат `Request` — для определения явного отказа API. */
    #lastFailure: IRequestSend<unknown> | null = null;

    /**
     * Токен доступа к VK API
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
    protected _appContext: AppContext;

    /**
     * Создает экземпляр класса для работы с API ВКонтакте
     * Устанавливает токен из конфигурации приложения, если он доступен
     *
     * @param appContext Контекст приложения (обязателен)
     */
    public constructor(appContext: AppContext) {
        this._request = new Request(appContext);
        this._request.header = {
            'Content-Type': 'application/x-www-form-urlencoded',
        };
        this._request.maxTimeQuery = 5500;
        this.isAttachContent = false;
        this._appContext = appContext;
        if (appContext.appConfig.tokens[T_VK]?.api_version) {
            this.#vkApiVersion = appContext.appConfig.tokens[T_VK].api_version as string;
        } else {
            this.#vkApiVersion = VK_API_VERSION;
        }
        this.token = null;
        this._error = null;
        if (appContext.appConfig.tokens[T_VK]?.token) {
            this.initToken(appContext.appConfig.tokens[T_VK].token);
        }
    }

    /**
     * Инициализирует токен доступа к VK API
     * @param token Токен доступа к VK API
     */
    public initToken(token: string): void {
        this.token = token;
    }

    /**
     * Выполняет вызов метода VK API
     * @param method Название метода VK API
     * @returns Содержимое response или результат без обёртки. При ошибке возвращает null.
     * @example
     * ```ts
     * const users = await vk.call<IVkUsersGet[]>('users.get');
     * ```
     */
    public async call<T = unknown>(method: string): Promise<T | null> {
        this.#lastFailure = null;
        if (this.token) {
            if (!this._request.attach) {
                // vk принимает post только в таком формате
                this._request.header = {
                    'Content-Type': 'application/x-www-form-urlencoded',
                };
            }
            this._request.post ??= {};
            if (!(this._request.post instanceof FormData)) {
                this._request.post.access_token = this.token;
                this._request.post.v = this.#vkApiVersion;
                if (!this._request.attach) {
                    // vk принимает post только в таком формате
                    this._request.postInString = httpBuildQuery(
                        this._request.post as Record<string, string>,
                    );
                }
            }
            const state = this.#captureRequestState();
            const data = await this.#sendWithRateLimitRetry<IVkApi<T>>(
                VK_API_ENDPOINT + method,
                state,
            );
            if (data.status && data.data) {
                this._error = data.err || [];
                if (data.data.error !== undefined) {
                    this._error = data;
                    this.#lastFailure = data;
                    this._log('call() Запрос к платформе вернулся с ошибкой.');
                    return null;
                }
                return (Object.hasOwn(data.data, 'response') ? data.data.response : data.data) as T;
            }
            this._error = data;
            this.#lastFailure = data;
            this._log(data.err);
        } else {
            this._log(getErrorToken(method.startsWith('marusia.') ? 'marusia' : T_VK, 'call'));
        }
        return null;
    }

    /**
     * VK явно отклонил идентификатор кэшированного документа. Код ошибки
     * параметра/поиска без указания вложения недостаточен: это может быть
     * проблема получателя, а повторная загрузка файла её не решит.
     * @returns `true`, если ответ API указывает на неверное вложение
     * @internal
     */
    public isLastRequestRejected(): boolean {
        const failure = this.#lastFailure;
        if (!failure) {
            return false;
        }
        const data = failure.status
            ? (failure.data as IVkApi<unknown> | null)
            : failure.httpStatus === 400 || failure.httpStatus === 404
              ? tryParse<IVkApi<unknown>>(failure.errorBody)
              : null;
        const error = data?.error;
        if (
            (error?.error_code !== 100 && error?.error_code !== 104) ||
            typeof error.error_msg !== 'string'
        ) {
            return false;
        }
        // VK может предварить конкретную причину общим описанием ошибки 100.
        const reason = error.error_msg.slice(error.error_msg.lastIndexOf(':') + 1).trim();
        return VK_INVALID_ATTACHMENT_REASON.test(reason);
    }

    /**
     * Запоминает поля Request, которые он сбрасывает после отправки: для повтора
     * после 6/9 запрос нужно собрать в исходном виде.
     * @returns Снимок состояния запроса
     */
    #captureRequestState(): IVkRequestState {
        return {
            header: this._request.header,
            post: this._request.post,
            postInString: this._request.postInString,
            attach: this._request.attach,
            attachName: this._request.attachName,
            isAttachContent: this._request.isAttachContent,
            signal: this._request.signal,
        };
    }

    /**
     * Восстанавливает состояние запроса перед повтором.
     * @param state Снимок из {@link #captureRequestState}
     */
    #restoreRequestState(state: IVkRequestState): void {
        this._request.header = state.header;
        this._request.post = state.post;
        this._request.postInString = state.postInString;
        this._request.attach = state.attach;
        this._request.attachName = state.attachName;
        this._request.isAttachContent = state.isAttachContent;
        this._request.signal = state.signal;
    }

    /**
     * Отправляет готовый запрос и один раз повторяет его при ошибке VK 6/9.
     *
     * VK возвращает эти коды в HTTP 200: платформа отклонила запрос, поэтому
     * повтор безопасен. Пауза прерывается сигналом запроса.
     * @param url URL метода
     * @param state Состояние подготовленного запроса
     * @returns Последний результат отправки
     */
    async #sendWithRateLimitRetry<T>(
        url: string,
        state: IVkRequestState,
    ): Promise<IRequestSend<T>> {
        let data = await this._request.send<T>(url);
        for (let attempt = 1; attempt < VK_RATE_LIMIT_MAX_ATTEMPTS; attempt += 1) {
            if (!data.status || !data.data || !isVkRateLimitResponse(data.data)) {
                return data;
            }
            if (state.signal?.aborted) {
                return data;
            }
            await delayUnlessAborted(VK_RATE_LIMIT_RETRY_DELAY_MS, state.signal ?? undefined);
            if (state.signal?.aborted) {
                return data;
            }
            this.#restoreRequestState(state);
            data = await this._request.send<T>(url);
        }
        return data;
    }

    /**
     * Загружает файл на сервера ВКонтакте
     * @param url URL для загрузки файла
     * @param file Путь к файлу или его содержимое
     * @param fieldName Имя multipart-поля с файлом. Сервер загрузки фото
     * (`photos.getMessagesUploadServer`) принимает файл в поле `photo`, а новый
     * сервер `v2/bulk_upload` — в поле `file1` (определяется по URL автоматически).
     * Документы и голосовые (`docs.getMessagesUploadServer`) ждут поле `file`
     * (значение по умолчанию).
     * @returns Информация о загруженном файле или null при ошибке
     *
     * @remarks
     * Для фотографий возвращает:
     * - photo: строка, содержащая информацию о фото (ответ `v2/bulk_upload`
     *   с `files.file1.{sha,secret}` нормализуется в `photo: sha_secret`)
     * - server: строка, идентификатор сервера
     * - hash: строка, хеш загруженного файла
     *
     * Для документов возвращает:
     * - file: строка, информация о загруженном файле
     *
     * @example
     * ```ts
     * // Загрузка фото.
     * // Поля photo/server/hash у IVkUploadFile опциональны —
     * // перед вызовом photosSaveMessagesPhoto проверяем их наличие
     * const server = await vk.photosGetMessagesUploadServer(12345);
     * if (server) {
     *   const upload = await vk.upload(server.upload_url, 'photo.jpg', 'photo');
     *   if (upload?.photo && upload?.server && upload?.hash) {
     *     const photo = await vk.photosSaveMessagesPhoto(
     *       upload.photo,
     *       upload.server,
     *       upload.hash
     *     ); // IVkPhotosSave[] — берём первый элемент
     *   }
     * }
     *
     * // Загрузка документа
     * const server = await vk.docsGetMessagesUploadServer(12345, 'doc');
     * if (server) {
     *   const upload = await vk.upload(server.upload_url, 'document.pdf');
     *   if (upload) {
     *     const doc = await vk.docsSave(
     *       upload.file,
     *       'Документ',
     *       'тег1,тег2'
     *     );
     *   }
     * }
     * ```
     */
    public async upload(
        url: string,
        file: string | File,
        fieldName: 'file' | 'photo' = 'file',
    ): Promise<IVkUploadFile | null> {
        this.#lastFailure = null;
        const isPhotoUpload = fieldName === 'photo' || isVkPhotoBulkUploadUrl(url);
        // v2/bulk_upload принимает файл только в файле file1, даже для фото.
        const uploadField = isVkPhotoBulkUploadUrl(url) ? 'file1' : fieldName;
        if (typeof file === 'string') {
            this._request.attach = file;
            this._request.attachName = uploadField;
            this._request.isAttachContent = this.isAttachContent;
        } else {
            const body = new FormData();
            body.append(uploadField, file);
            this._request.post = body;
        }
        this._request.header = Request.HEADER_FORM_DATA;
        // Загрузка файла — тяжёлая операция: на медленном восходящем канале дефолтные
        // 5.5с обрывали загрузку по AbortSignal, и карточка молча терялась.
        // Telegram для тех же операций использует 30 с.
        const previousTimeout = this._request.maxTimeQuery;
        this._request.maxTimeQuery = VK_UPLOAD_TIMEOUT;
        const state = this.#captureRequestState();
        try {
            const data = await this.#sendWithRateLimitRetry<IVkUploadFile>(url, state);
            if (data.status && data.data) {
                if (data.data.error !== undefined) {
                    this._error = data;
                    this.#lastFailure = data;
                    this._log();
                    return null;
                }
                return isPhotoUpload ? normalizeVkUploadFile(data.data) : data.data;
            }
            this._error = data;
            this.#lastFailure = data;
            this._log(data.err);
            return null;
        } finally {
            this._request.maxTimeQuery = previousTimeout;
        }
    }

    /**
     * Отправляет сообщение пользователю или в чат
     * @param peerId Идентификатор получателя:
     * - ID пользователя — передавайте числом (например, 12345)
     * - Короткое имя (screen_name) — передавайте строкой (например, 'durov');
     *   строка уходит в параметр `domain`, а не `peer_id`
     * - ID чата: 2000000000 + chat_id — числом (например, для чата 1: 2000000001)
     * - ID сообщества: -ID сообщества — числом (например, -123456789)
     * @param message Текст сообщения
     * @param params Дополнительные параметры:
     * - random_id: уникальный ID для избежания повторов
     * - attachments: массив вложений "<type><owner_id>_<media_id>"
     *   (объединяются через запятую в параметр attachment)
     *   Примеры:
     *   - Фото: "photo123456_789"
     *   - Документ: "doc123456_789"
     *   - Аудио: "audio123456_789"
     *   - Видео: "video123456_789"
     * - keyboard: клавиатура в JSON формате или строкой
     * - template: шаблон карусели в JSON формате или строкой
     *
     * @example
     * ```ts
     * // Простое сообщение
     * await vk.messagesSend(12345, 'Привет!');
     *
     * // Сообщение с вложениями
     * await vk.messagesSend(12345, 'Фото:', {
     *   attachments: ['photo123_456', 'doc123_456']
     * });
     *
     * // Сообщение с клавиатурой
     * const keyboard = {
     *   one_time: true,
     *   buttons: [[{
     *     action: {
     *       type: 'text',
     *       label: 'Кнопка',
     *       payload: '{"button": 1}'
     *     },
     *     color: 'primary'
     *   }]]
     * };
     * await vk.messagesSend(12345, 'Выберите:', {
     *   keyboard: JSON.stringify(keyboard)
     * });
     *
     * // Сообщение с каруселью
     * const template = {
     *   type: 'carousel',
     *   elements: [{
     *     title: 'Заголовок',
     *     description: 'Описание',
     *     photo_id: '-123456_789',
     *     buttons: [{
     *       action: {
     *         type: 'text',
     *         label: 'Кнопка',
     *         payload: '{"button": 1}'
     *       }
     *     }]
     *   }]
     * };
     * await vk.messagesSend(12345, '', {
     *   template: JSON.stringify(template)
     * });
     * ```
     *
     * @returns Объект `{response: id}`, для рассылки — `{user_ids: результаты}`, при ошибке — null.
     */
    public async messagesSend(
        peerId: TVkPeerId,
        message: string,
        params: IVkParams | null = null,
    ): Promise<IVKSendMessage | null> {
        this.#lastFailure = null;
        if (!message.trim() && !this.#hasMessageContent(params)) {
            if (!this._appContext.diagnostics) {
                this._appContext.logWarn(
                    'VkRequest.messagesSend(): сообщение не содержит текста, вложений, клавиатуры или шаблона и не будет отправлено.',
                );
            }
            return null;
        }
        if (message.length > VK_MESSAGE_MAX_LENGTH) {
            this._appContext.logWarn(
                `VkRequest.messagesSend(): текст превышает лимит ${VK_MESSAGE_MAX_LENGTH} символов и будет сокращён.`,
            );
        }
        const post: Record<string, unknown> = params ? this.#messageParams(params) : {};
        post.message = Text.resize(message, VK_MESSAGE_MAX_LENGTH);
        post.random_id ??= this.#generateRandomId();
        if (!post.user_ids) {
            // Числовая строка из БД обозначает peer_id. Короткий адрес VK не бывает чисто цифровым.
            if (typeof peerId === 'string' && !VK_NUMERIC_ID.test(peerId)) {
                post.domain = peerId;
            } else {
                post.peer_id = Number(peerId);
            }
        }
        this._request.post = post;
        const result: unknown = await this.call('messages.send');
        if (typeof result === 'number') {
            return { response: result };
        }
        return Array.isArray(result) ? { user_ids: result } : null;
    }

    /** Подготавливает параметры messages.send, сохраняя исходный объект приложения. */
    #messageParams(params: IVkParams): Record<string, unknown> {
        const { attachments, keyboard, template, user_ids, ...rest } = params;
        // Выбираем только один адрес: список user_ids либо аргумент peerId.
        delete rest.peer_id;
        delete rest.user_id;
        delete rest.chat_id;
        delete rest.domain;
        const post: Record<string, unknown> = rest;
        if (user_ids?.length) {
            post.user_ids = user_ids.join(',');
        }
        if (attachments?.length) {
            post.attachment = attachments.join(',');
        }
        if (keyboard !== undefined) {
            if (template !== undefined) {
                this._appContext.logWarn(
                    'VkRequest.messagesSend(): keyboard и template взаимоисключающи в VK API. Template будет удалён.',
                );
            }
            post.keyboard = typeof keyboard === 'string' ? keyboard : JSON.stringify(keyboard);
        } else if (template !== undefined) {
            post.template = typeof template === 'string' ? template : JSON.stringify(template);
        }
        return post;
    }

    /** Проверяет содержимое без текста. Адрес и параметры доставки сами по себе сообщение не создают. */
    #hasMessageContent(params: IVkParams | null): boolean {
        if (!params) {
            return false;
        }
        const {
            attachments,
            keyboard,
            template,
            sticker_id,
            forward,
            forward_messages,
            lat,
            long,
        } = params;
        return Boolean(
            attachments?.some((item) => item.trim()) ||
            keyboard ||
            (Array.isArray(template) ? template.length : template) ||
            sticker_id ||
            forward ||
            forward_messages?.length ||
            (lat !== undefined && long !== undefined),
        );
    }

    /**
     * Изменяет ранее отправленное сообщение (`messages.edit`). VK ограничивает
     * редактирование своими сообщениями; этот метод изменяет только текст.
     * @param peerId Идентификатор диалога (peer)
     * @param messageId Идентификатор сообщения в диалоге (`message_id`)
     * @param message Новый текст
     * @param messageIdScope platform — message_id, conversation — cmid
     * @returns Ответ API или `null` при ошибке
     *
     * @example
     * ```ts
     * await vk.messagesEdit(123456789, 5678, 'Обновлённый текст');
     * ```
     */
    public async messagesEdit(
        peerId: TVkPeerId,
        messageId: string | number,
        message: string,
        messageIdScope: 'platform' | 'conversation' = 'platform',
    ): Promise<IVkApi<number | boolean> | null> {
        // Как в messagesSend: числовой id строкой ('123' после escapeString или из
        // bot.sendTo) — это peer_id, а не короткий адрес VK.
        const peer =
            typeof peerId === 'string' && VK_NUMERIC_ID.test(peerId) ? Number(peerId) : peerId;
        if (message.length > VK_MESSAGE_MAX_LENGTH) {
            this._appContext.logWarn(
                `VkRequest.messagesEdit(): текст превышает лимит ${VK_MESSAGE_MAX_LENGTH} символов и будет сокращён.`,
            );
        }
        this._request.post = {
            peer_id: peer,
            [messageIdScope === 'conversation' ? 'cmid' : 'message_id']: messageId,
            message: Text.resize(message, VK_MESSAGE_MAX_LENGTH),
        };
        const result: unknown = await this.call('messages.edit');
        return result === 1 || result === true ? { response: result } : null;
    }

    /**
     * Удаляет ранее отправленное сообщение (`messages.delete`). `delete_for_all: 1`
     * удаляет для всех участников; VK разрешает это только для своих сообщений
     * в пределах 24 часов.
     * @param peerId Идентификатор диалога (peer)
     * @param messageId Идентификатор сообщения в выбранном пространстве
     * @param messageIdScope platform — message_ids, conversation — cmids
     * @returns `true`, если VK подтвердил удаление
     *
     * @example
     * ```ts
     * await vk.messagesDelete(123456789, 5678);
     * ```
     */
    public async messagesDelete(
        peerId: TVkPeerId,
        messageId: string | number,
        messageIdScope: 'platform' | 'conversation' = 'platform',
    ): Promise<boolean> {
        const peer =
            typeof peerId === 'string' && VK_NUMERIC_ID.test(peerId) ? Number(peerId) : peerId;
        this._request.post = {
            peer_id: peer,
            [messageIdScope === 'conversation' ? 'cmids' : 'message_ids']: String(messageId),
            delete_for_all: 1,
        };
        const result: unknown = await this.call('messages.delete');
        if (Array.isArray(result)) {
            return result.some(
                (item: {
                    peer_id?: number;
                    message_id?: number;
                    conversation_message_id?: number;
                    response?: number;
                }) =>
                    String(
                        messageIdScope === 'conversation'
                            ? item.conversation_message_id
                            : item.message_id,
                    ) === String(messageId) &&
                    (item.peer_id === undefined || String(item.peer_id) === String(peer)) &&
                    item.response === 1,
            );
        }
        return (
            typeof result === 'object' &&
            result !== null &&
            (result as Record<string, unknown>)[String(messageId)] === 1
        );
    }

    /**
     * Показывает действие в диалоге (`messages.setActivity`): «печатает», отправку
     * аудио и т.д. Действие живёт несколько секунд или до сообщения бота.
     * @param peerId Идентификатор диалога (peer)
     * @param type Тип действия (`'typing'` — набор текста)
     * @returns `true`, если VK подтвердил показ
     *
     * @example
     * ```ts
     * await vk.messagesSetActivity(123456789, 'typing');
     * ```
     */
    public async messagesSetActivity(peerId: TVkPeerId, type: string): Promise<boolean> {
        const peer =
            typeof peerId === 'string' && VK_NUMERIC_ID.test(peerId) ? Number(peerId) : peerId;
        this._request.post = { peer_id: peer, type };
        const result: unknown = await this.call('messages.setActivity');
        return result === 1 || result === true;
    }

    /**
     * Получает информацию о пользователе или списке пользователей
     * @param userId ID пользователя, список ID через запятую или массив ID
     * @param params Дополнительные параметры запроса
     * @returns Массив пользователей или null при ошибке
     */
    public async usersGet(
        userId: TVkPeerId | string[],
        params: IVkParamsUsersGet | null = null,
    ): Promise<IVkUsersGet[] | null> {
        if (typeof userId === 'number') {
            // Документированный параметр users.get — user_ids (список через запятую).
            this._request.post = { user_ids: String(userId) };
        } else if (Array.isArray(userId)) {
            this._request.post = { user_ids: userId.join(',') };
        } else {
            this._request.post = { user_ids: userId };
        }
        if (params) {
            this._request.post = { ...this._request.post, ...params };
        }
        return this.call<IVkUsersGet[]>('users.get');
    }

    /**
     * Получает URL для загрузки фотографий в сообщения
     * @param peerId ID получателя сообщения
     * @returns Данные для загрузки или null при ошибке
     */
    public async photosGetMessagesUploadServer(peerId: TVkPeerId): Promise<IVkUploadServer | null> {
        this._request.post = { peer_id: peerId };
        return this.call<IVkUploadServer>('photos.getMessagesUploadServer');
    }

    /**
     * Сохраняет загруженную фотографию в сообщениях
     * @param photo Идентификатор фотографии
     * @param server Идентификатор сервера
     * @param hash Хэш-сумма фотографии
     * @returns Информация о сохраненной фотографии или null при ошибке
     */
    public async photosSaveMessagesPhoto(
        photo: string,
        server: string,
        hash: string,
    ): Promise<IVkPhotosSave[] | null> {
        this._request.post = {
            photo,
            server,
            hash,
        };
        return this.call<IVkPhotosSave[]>('photos.saveMessagesPhoto');
    }

    /**
     * Получает URL для загрузки документов в сообщения
     * @param peerId ID получателя сообщения
     * @param type Тип документа:
     * - 'doc': обычный документ (PDF, ZIP и т.д.)
     * - 'audio_message': голосовое сообщение
     * - 'graffiti': граффити
     * @returns Данные для загрузки или null при ошибке
     *
     * @example
     * ```ts
     * // Загрузка обычного документа
     * const server = await vk.docsGetMessagesUploadServer(12345, 'doc');
     *
     * // Загрузка голосового сообщения
     * const server = await vk.docsGetMessagesUploadServer(12345, 'audio_message');
     *
     * // Загрузка граффити
     * const server = await vk.docsGetMessagesUploadServer(12345, 'graffiti');
     * ```
     */
    public async docsGetMessagesUploadServer(
        peerId: TVkPeerId,
        type: TVkDocType,
    ): Promise<IVkUploadServer | null> {
        this._request.post = {
            peer_id: peerId,
            type,
        };
        return this.call<IVkUploadServer>('docs.getMessagesUploadServer');
    }

    /**
     * Сохраняет загруженный документ
     * @param file Идентификатор документа
     * @param title Название документа
     * @param tags Теги документа
     * @returns Информация о сохраненном документе или null при ошибке
     */
    public async docsSave(
        file: string,
        title: string,
        tags: string | null = null,
    ): Promise<IVkDocSave | null> {
        this._request.post = {
            file,
            title,
        };
        if (tags) {
            this._request.post.tags = tags;
        }
        return this.call<IVkDocSave>('docs.save');
    }

    /**
     * Подтверждение получения callback-события от кнопки.
     * Обязательный метод для обработки message_event в VK Bot API.
     * Без этого вызова VK показывает пользователю "Бот недоступен" при нажатии callback-кнопки.
     *
     * @param userId ID пользователя
     * @param eventId ID события из message_event
     * @param eventData Данные события (опционально): show_snackbar, open_link или open_modal
     * @param peerId ID диалога из message_event. Для обратной совместимости используется userId
     * @returns Объект `{response: 1}` при подтверждении события или null при ошибке.
     *
     * @example
     * ```ts
     * // Простое подтверждение
     * await vkApi.sendMessageEvent(userId, eventId);
     *
     * // С показом всплывающего уведомления
     * await vkApi.sendMessageEvent(userId, eventId, {
     *     type: 'show_snackbar',
     *     text: 'Действие выполнено!'
     * });
     * ```
     */
    public async sendMessageEvent(
        userId: TVkPeerId,
        eventId: string,
        eventData?: {
            type: 'show_snackbar' | 'open_link' | 'open_modal';
            text?: string;
            link?: string;
            Intent?: string;
            title?: string;
        },
        peerId?: TVkPeerId,
    ): Promise<IVKSendMessage | null> {
        const numericUserId = Number(userId);
        const numericPeerId = Number(peerId ?? userId);
        if (!Number.isSafeInteger(numericUserId) || !Number.isSafeInteger(numericPeerId)) {
            this._appContext.logWarn(
                'VkRequest.sendMessageEvent(): user_id и peer_id должны быть целыми числовыми ID.',
            );
            return null;
        }
        this._request.post = {
            user_id: numericUserId,
            event_id: eventId,
            peer_id: numericPeerId,
        };
        if (eventData) {
            const serializedEventData = JSON.stringify(eventData);
            if (serializedEventData.length > 1000) {
                this._appContext.logWarn(
                    'VkRequest.sendMessageEvent(): event_data превышает лимит VK в 1000 символов.',
                );
                return null;
            }
            this._request.post.event_data = serializedEventData;
        }
        const result: unknown = await this.call('messages.sendMessageEventAnswer');
        return result === 1 ? { response: 1 } : null;
    }

    /**
     * Генерирует уникальный ID для избежания повторной отправки сообщения.
     * VK API ограничивает random_id диапазоном int32 (-2^31 .. 2^31-1).
     */
    #generateRandomId(): number {
        // crypto.randomInt вместо Math.random(): random_id — ключ дедупликации VK,
        // коллизии по парадоксу дней рождения ожидались от ~54 тыс. сообщений,
        // и VK молча терял дубликат (рассылки на большие базы).
        return getCrypto().randomInt(0, 2_147_483_647);
    }

    /**
     * Пишет информацию об ошибках через AppContext.logError (структурированный логгер)
     * @param error Текст или объект ошибки для логирования
     */
    protected _log(error: Error | string = ''): void {
        if (this._request.getError() === null) {
            this._appContext.diagnostics?.apiError(error);
        }
        this._appContext.logError(getErrorMsg(error, 'VkRequest', this._request.url), {
            error,
            ...getApiErrorLogMeta(this._error),
        });
    }
}
