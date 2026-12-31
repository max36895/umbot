import { Request } from '../../../api/request/Request';
import type { BotController } from '../../../controller/BotController';
import type { AppContext } from '../../../core/AppContext';
import { lazyModule } from '../../../utils/lazyModule';
import { MAX_USER_COMMAND_LENGTH } from '../../../core/constants';
import type { IControllerApi } from '../../../controller';
import type { TEventType } from '../../../core/events';
import type { IMessageRef, IPlatformOperationOutcome } from '../../../core/interfaces/IBot';
import { MaxRequest, MAX_ATTACHMENTS, MAX_TEXT_LENGTH } from '../API/MaxRequest';
import type { IMaxParams } from '../API/interfaces/IMaxAppApi';
import { BasePlatform, EMPTY_QUERY_ERROR } from '../Base/Base';
import { buttonProcessing } from './Button';
import { cardProcessing } from './Card';
import { soundProcessing } from './Sound';
import { T_MAX_APP } from './constants';
import type { IMaxButtonObject, IMaxRequestContent } from './interfaces/IMaxPlatform';
import type { IAttachment } from '../../../core/interfaces/IAttachment';
import {
    getChatText,
    getPlatformRequestData,
    normalizeActionPayload,
    setThisUserToNlu,
    shouldProcessChatSound,
    tryParse,
    verifyPlainSecret,
} from '../Base/utils';
import { queryExampleUserId } from '../Base/queryExampleUserId';

const loadApiFacade = lazyModule(() => require('./apiFacade') as typeof import('./apiFacade'));
const loadAttachments = lazyModule(
    () => require('./attachments') as typeof import('./attachments'),
);
const loadPolling = lazyModule(
    () => require('../Base/polling') as typeof import('../Base/polling'),
);

type IMaxRequestData = Record<string, unknown> & {
    callbackId?: string;
    chatId?: number;
    callbackAnswered?: boolean;
};

const MAX_UPDATE_TYPES = new Set<IMaxRequestContent['update_type']>([
    'bot_added',
    'bot_started',
    'bot_stopped',
    'bot_removed',
    'chat_title_changed',
    'dialog_cleared',
    'dialog_muted',
    'dialog_unmuted',
    'dialog_removed',
    'message_callback',
    'message_created',
    'message_edited',
    'message_removed',
    'user_added',
    'user_removed',
]);

/** Адрес получения обновлений MAX (long polling). */
const MAX_UPDATES_URL = 'https://platform-api2.max.ru/updates';

/** Сколько секунд MAX держит запрос обновлений, если их нет (допустимо 0–90). */
const MAX_POLLING_TIMEOUT = 30;

/**
 * Адаптер MAX: принимает вебхук или long polling, заполняет `BotController`
 * и отправляет ответ через MAX Bot API.
 *
 * Настройка:
 * - токен бота — из кабинета MAX, положите в `MAX_TOKEN`;
 * - вебхук: `bot.start()` и `npx umbot webhook max <https-url>` — команда создаёт
 *   подписку с секретом;
 * - локально без HTTPS: `bot.startPolling()`.
 *
 * Опции конструктора: `secret` — секрет вебхука (MAX присылает его в заголовке
 * `x-max-bot-api-secret`, это не HMAC от тела); `max_callback_edit_message` —
 * править сообщение по callback вместо отправки нового.
 *
 * Поддерживает текст, inline-клавиатуры, изображения, аудио, callback и событие
 * `bot_started` (универсальное имя `start`).
 *
 * @see https://dev.max.ru/docs-api
 * @example
 * ```ts
 * // Простейший бот для MAX, который отвечает на приветствие
 * import { Bot } from 'umbot';
 * import { MaxAdapter } from 'umbot/plugins';
 *
 * const bot = new Bot()
 *     .use(new MaxAdapter('YOUR_MAX_TOKEN'))
 *     .addCommand('start', ['привет'], (_text, ctx) => {
 *         ctx.text = 'Привет! Я твой первый бот для MAX';
 *     });
 *
 * bot.start('0.0.0.0', 3000); // снаружи — HTTPS-URL вебхука
 * ```
 *
 * @see Bot
 * @see BotController
 * @see BasePlatform
 *
 * @group Адаптеры платформ
 */
export class MaxAdapter extends BasePlatform<string | IMaxRequestContent> {
    /**
     * Идентификатор платформы MAX.
     */
    platformName = T_MAX_APP;
    /**
     * Заголовок webhook-secret: конфигурация с секретом может быть загружена после init().
     */
    signatureName?: string = 'x-max-bot-api-secret';
    /**
     * Универсальные события MAX (для валидации addEvent).
     */
    supportedEvents: readonly TEventType[] = ['message', 'callback', 'start', 'message_edited'];
    /**
     * Известные опции адаптера (для предупреждения о неизвестных ключах — см. BasePlatform).
     */
    protected _knownPlatformOptions: readonly string[] = ['max_callback_edit_message', 'secret'];
    /**
     * MAX — чат-платформа (не голосовая).
     */
    isVoice = false;
    /**
     * Лимит запросов/сек для входящего rateLimiter (лимит MAX Bot API).
     */
    limit = 30;
    /**
     * Рассылка через `bot.send()`: общий лимит MAX Bot API — 30 запросов в секунду
     * (поверх очереди 500 мс на диалог в `MaxRequest`).
     */
    sendLimit = 30;

    /**
     * Позиция чтения long polling (`marker` из ответа `GET /updates`); `null` — первый запрос.
     */
    #pollingMarker: number | null = null;

    /** @inheritDoc */
    getAttachments(controller: BotController): IAttachment[] {
        return loadAttachments().maxAttachments(controller);
    }

    /**
     * API-фасад MAX для `controller.api` (медиа через `POST /uploads`,
     * ответ на callback). Подключается ядром через контракт `IPlatformAdapter`.
     * @param controller - Контроллер текущего запроса
     */
    createApi(controller: BotController): IControllerApi | null {
        return loadApiFacade().makeMaxApi(controller);
    }

    /**
     * Извлекает идентификатор отправленного сообщения из ответа `POST /messages`
     * (`{message: {body: {mid}}}`) — источник ссылки для `bot.sendTo()`.
     * @param result Ответ MAX API из запроса отправки
     * @returns `mid` сообщения или `null`, если ответ его не содержит
     */
    getSentMessageId(result: unknown): string | number | null {
        const mid = (result as { message?: { body?: { mid?: unknown } } | null })?.message?.body
            ?.mid;
        return typeof mid === 'string' && mid ? mid : null;
    }

    /**
     * Предел текста одного сообщения для разбиения длинного ответа.
     * @returns 4000 символов
     */
    getMessageTextLimit(): number {
        return MAX_TEXT_LENGTH;
    }

    /**
     * Изменяет ранее отправленное сообщение (`PUT /messages`): новый текст и,
     * если заданы, кнопки.
     * @param ref Ссылка на сообщение (messageId — `mid` сообщения)
     * @param controller Контроллер с новым текстом и кнопками
     * @param outcome Необязательный результат: ошибка платформы при отказе API
     * @returns Та же ссылка при успехе; `null` при отказе API
     */
    async editMessage(
        ref: IMessageRef,
        controller: BotController,
        outcome?: IPlatformOperationOutcome,
    ): Promise<IMessageRef | null> {
        const maxApi = new MaxRequest(controller.appContext);
        const params = await this.#buildParams(controller);
        if (
            controller.isCardInit() &&
            controller.card.images.length &&
            !params.attachments?.length
        ) {
            return null;
        }
        const text = getChatText(controller.text, controller.tts, controller);
        const res = await maxApi.messagesEdit(String(ref.messageId), text, params);
        if (!res) {
            const error = maxApi.getPlatformError();
            if (error && outcome) {
                outcome.error = error;
            }
            return null;
        }
        return ref;
    }

    /**
     * Удаляет ранее отправленное сообщение (`DELETE /messages`).
     * @param ref Ссылка на сообщение (messageId — `mid` сообщения)
     * @returns `true`, если MAX подтвердил удаление
     */
    async deleteMessage(ref: IMessageRef): Promise<boolean> {
        if (!this.appContext) {
            return false;
        }
        const maxApi = new MaxRequest(this.appContext);
        return await maxApi.messagesDelete(String(ref.messageId));
    }

    /**
     * Показывает «печатает» в диалоге (`POST /chats/{chatId}/actions` с `action: 'typing_on'`).
     * Действие живёт несколько секунд или до сообщения бота: обновление индикатора
     * на потоке берёт на себя ядро (`Bot.streaming`).
     * @param controller Контроллер с адресом диалога — только `chatId`:
     *   `/chats/{id}` принимает идентификатор чата, `userId` им не является
     * @returns `true`, если MAX подтвердил показ
     */
    async sendTyping(controller: BotController): Promise<boolean> {
        if (!this.appContext || controller.chatId == null) {
            return false;
        }
        const maxApi = new MaxRequest(this.appContext);
        return await maxApi.sendAction(controller.chatId, 'typing_on');
    }

    /**
     * Инициализирует адаптер: вызывает базовую инициализацию, переносит токен
     * и webhook-secret (опция `secret` либо конфигурация) в настройки платформы.
     * @param appContext Контекст приложения (конфиги, токены, логгер)
     */
    init(appContext: AppContext): void {
        super.init(appContext);
        const platformToken = appContext.appConfig.tokens[this.platformName];
        if (this._token && platformToken) {
            platformToken.token = this._token;
        }
        // MAX передаёт webhook-secret обычным заголовком. Разрешаем передать его
        // как через настройки адаптера, так и через конфигурацию приложения.
        const webhookSecret = this._platformOptions?.secret ?? platformToken?.webhookSecret;
        if (webhookSecret && platformToken) {
            platformToken.webhookSecret = String(webhookSecret);
        }
    }

    /**
     * Проверяет, что входящий webhook-запрос принадлежит MAX.
     * Опознаёт запрос по известным значениям `update_type` либо по связке
     * `update_type` + `timestamp`.
     * @param query Входящий webhook-запрос
     * @param headers Заголовки HTTP-запроса (не используются при опознании)
     * @returns `true`, если запрос относится к платформе MAX
     */
    isPlatformOnQuery(query: IMaxRequestContent, headers?: Record<string, unknown>): boolean {
        void headers;
        if (!query) {
            this.appContext?.logWarn(`MaxAdapter.isPlatformOnQuery(): ${EMPTY_QUERY_ERROR}`);
            return false;
        }
        if (MAX_UPDATE_TYPES.has(query.update_type)) {
            return true;
        }
        // Новые типы событий MAX тоже принимаем, но только если запрос однозначно
        // от MAX: связка update_type + timestamp есть у каждого апдейта платформы
        // и не встречается у других. Иначе новый тип события не определялся бы
        // как MAX и запрос завершался ошибкой вместо тихого пропуска в setQueryData().
        return (
            typeof query.update_type === 'string' &&
            query.update_type.length > 0 &&
            typeof query.timestamp === 'number'
        );
    }

    /**
     * Проверяет webhook-secret MAX.
     * MAX передаёт исходное значение секрета в заголовке, а не HMAC от тела.
     * @param _query Тело запроса (не используется: секрет приходит заголовком)
     * @param headers HTTP-заголовки запроса
     * @returns `true`, если секрет совпадает (или проверка не настроена), иначе `false`
     */
    isCorrectQuery(
        _query: string | IMaxRequestContent,
        headers?: Record<string, unknown>,
    ): boolean {
        const expectedSecret = this.appContext?.appConfig.tokens[this.platformName]?.webhookSecret;
        if (!expectedSecret || !this.signatureName) {
            return true;
        }
        return verifyPlainSecret(String(expectedSecret), headers?.[this.signatureName]);
    }

    /**
     * MAX проверяет именно `webhookSecret` (options.secret / tokens.max_app.webhookSecret),
     * а не токен API из конструктора.
     */
    isSignatureCheckEnabled(): boolean {
        return Boolean(
            this.appContext?.appConfig.tokens[this.platformName]?.webhookSecret &&
            this.signatureName,
        );
    }

    /**
     * ID доставки для дедупликации повторов вебхука. Отдельного ID у обновления MAX нет,
     * поэтому ключ собирается из типа, времени и объекта события: одно сообщение (`mid`)
     * приходит и как `message_created`, и как `message_edited`.
     * @param query Входящее обновление
     * @returns Ключ доставки или `null`, если нет времени или идентификатора объекта
     */
    getDeliveryId(query: IMaxRequestContent): string | null {
        if (!query?.update_type || !Number.isFinite(query.timestamp)) {
            return null;
        }
        const target =
            query.callback?.callback_id ??
            query.message?.body?.mid ??
            query.chat_id ??
            query.user?.user_id;
        if (target === '' || (typeof target !== 'string' && !Number.isFinite(target))) {
            return null;
        }
        return `${query.update_type}:${query.timestamp}:${target}`;
    }

    /**
     * Long polling: запрашивает новые обновления методом `GET /updates`.
     * MAX держит запрос до 30 секунд, если обновлений нет; `marker` из ответа
     * передаётся в следующий запрос. MAX рекомендует long polling для разработки
     * и тестов, а в продакшене — вебхук (`POST /subscriptions`).
     * @param signal Сигнал остановки polling
     * @returns Обновления, `null` — polling невозможен (нет токена или токен неверный)
     * @example
     * ```ts
     * bot.use(new MaxAdapter(process.env.MAX_TOKEN));
     * await bot.startPolling(); // ядро вызывает getUpdates в цикле
     * ```
     */
    async getUpdates(signal: AbortSignal): Promise<unknown[] | null> {
        const appContext = this.appContext;
        const token = appContext?.appConfig.tokens[this.platformName]?.token;
        if (!appContext || !token) {
            appContext?.logError(
                'MaxAdapter.getUpdates(): не задан токен бота (MAX_TOKEN) — long polling невозможен.',
            );
            return null;
        }
        const { POLLING_REQUEST_MARGIN, describePollingError } = loadPolling();
        const request = new Request(appContext);
        request.maxTimeQuery = MAX_POLLING_TIMEOUT * 1000 + POLLING_REQUEST_MARGIN;
        request.signal = signal;
        request.header = { Authorization: token };
        request.get = {
            timeout: String(MAX_POLLING_TIMEOUT),
            ...(this.#pollingMarker === null ? {} : { marker: String(this.#pollingMarker) }),
        };
        const res = await request.send<{ updates?: unknown[]; marker?: number | null }>(
            MAX_UPDATES_URL,
        );
        if (!res.status || !res.data) {
            const reason = describePollingError(res);
            if (res.httpStatus === 401) {
                appContext.logError(
                    `MaxAdapter.getUpdates(): MAX отклонил запрос обновлений (${reason}). Проверьте токен бота (MAX_TOKEN).`,
                );
                return null;
            }
            throw new Error(reason);
        }
        if (typeof res.data.marker === 'number') {
            this.#pollingMarker = res.data.marker;
        }
        return Array.isArray(res.data.updates) ? res.data.updates : [];
    }

    /**
     * Заполняет контроллер данными callback-кнопки MAX.
     */
    #setCallbackData(query: IMaxRequestContent, controller: BotController): boolean {
        if (query.update_type !== 'message_callback' || !query.callback) {
            return false;
        }
        controller.eventType = 'callback';
        controller.userId = query.callback.user?.user_id ?? query.message?.sender?.user_id ?? 0;
        // Нормализуем payload кнопки в имя действия: 'buy' или {"command":"buy"}
        // превращаются в userCommand='buy' и срабатывают через addAction/команду.
        controller.userCommand = normalizeActionPayload(query.callback.payload);
        controller.originalUserCommand = query.callback.payload ?? '';
        controller.messageId = this.#getMessageId(query.message?.body);
        // Объект кнопки MAX передаёт JSON-строкой — разбираем, как Telegram и VK.
        controller.payload = tryParse(query.callback.payload ?? null);
        const requestData = getPlatformRequestData<IMaxRequestData>(controller, this.platformName);
        requestData.callbackId = query.callback.callback_id;
        if (query.message?.recipient?.chat_id) {
            requestData.chatId = query.message.recipient.chat_id;
            controller.chatId = query.message.recipient.chat_id;
        }
        return true;
    }

    /**
     * Заполняет адрес из служебного апдейта MAX.
     * @param query Входящее обновление
     * @param controller Контроллер приложения
     */
    #setQueryAddress(query: IMaxRequestContent, controller: BotController): void {
        if (query.user?.user_id !== undefined) {
            controller.userId = query.user.user_id;
        }
        if (query.chat_id !== undefined) {
            getPlatformRequestData<IMaxRequestData>(controller, this.platformName).chatId =
                query.chat_id;
            controller.chatId = query.chat_id;
        }
    }

    /**
     * Разбирает служебный апдейт MAX: `bot_started` — событие start (в конвейере,
     * приветствие), `message_edited` — eventType для addEvent (в конвейере без
     * автоответа), остальные — подтверждение sendInInit без бизнес-логики.
     */
    #setServiceData(query: IMaxRequestContent, controller: BotController): void {
        // bot_started — пользователь нажал «Начать»: это первое касание, и ему
        // отвечают приветствием (как conversation_started у Viber или RUN_APP у
        // SmartApp), поэтому skipAutoReply не ставится.
        // Параметр deep-link приходит в payload события.
        if (query.update_type === 'bot_started') {
            controller.userId = query.user?.user_id ?? 0;
            controller.eventType = 'start';
            controller.userCommand = '';
            controller.messageId = 0;
            controller.payload = query.payload ?? null;
            if (query.chat_id !== undefined) {
                getPlatformRequestData<IMaxRequestData>(controller, this.platformName).chatId =
                    query.chat_id;
                controller.chatId = query.chat_id;
            }
            return;
        }
        // Служебные апдейты без универсального события подтверждаются до очереди и команд.
        if (query.update_type !== 'message_edited') {
            controller.skipAutoReply = true;
            controller.platformOptions.sendInInit = 'ok';
            this.#setQueryAddress(query, controller);
            return;
        }
        // Редактирование обрабатывается через addEvent.
        controller.skipAutoReply = true;
        controller.platformOptions.eventHandlersOnly = true;
        controller.eventType = 'message_edited';
        this.#setMessageData(query, controller);
    }

    /**
     * Заполняет контроллер данными входящего сообщения MAX.
     */
    #setMessageData(query: IMaxRequestContent, controller: BotController): boolean {
        const object = query.message;
        if (!object) {
            return false;
        }
        controller.userId = object.sender?.user_id ?? query.user?.user_id ?? 0;
        const chatId = object.recipient?.chat_id;
        if (chatId) {
            getPlatformRequestData<IMaxRequestData>(controller, this.platformName).chatId = chatId;
            controller.chatId = chatId;
        }
        const body = object.body;
        // text приходит от отправителя: нестроковое значение считаем отсутствием
        // текста, чтобы битый апдейт не превращался в TypeError и 5xx.
        const raw = typeof body?.text === 'string' ? body.text : '';
        // Потолок матчинга применяем до trim/toLowerCase: полный lower текста выше
        // 7000 матчинг не увидит (truncateUserCommand в Bot.run), копии платятся зря.
        controller.userCommand =
            raw.length > MAX_USER_COMMAND_LENGTH
                ? raw.slice(0, MAX_USER_COMMAND_LENGTH).toLowerCase().trim()
                : raw.toLowerCase().trim();
        controller.originalUserCommand = raw;
        controller.messageId = this.#getMessageId(body);
        controller.payload =
            (body?.attachments as unknown as Record<string, unknown> | undefined) ?? null;
        // Пустого thisUser не записываем — без полей он не несёт данных (setThisUserToNlu).
        setThisUserToNlu(controller, {
            username: object.sender?.username || null,
            first_name: object.sender?.first_name || null,
            last_name: object.sender?.last_name || null,
        });
        return true;
    }

    /**
     * Идентификатор сообщения MAX: `mid` — настоящий идентификатор, по нему
     * работают edit/delete (`bot.editMessage`). Порядковый номер `seq` для этих
     * операций не подходит.
     * @param body Тело сообщения MAX
     * @returns Идентификатор сообщения или `null`
     */
    #getMessageId(body: { mid?: string; seq?: number } | null | undefined): string | null {
        return body?.mid || null;
    }

    /**
     * Разбирает update MAX (сообщение, callback-кнопка, служебное событие)
     * и наполняет контроллер данными; служебные события помечаются skipAutoReply.
     * @param query Входящий webhook-запрос (update)
     * @param controller Контроллер приложения
     * @returns `true`, если запрос успешно разобран
     */
    setQueryData(query: IMaxRequestContent, controller: BotController): boolean {
        if (!this.appContext) {
            return false;
        }
        if (!query) {
            controller.platformOptions.error = `MaxAdapter:setQueryData(): ${EMPTY_QUERY_ERROR}`;
            return false;
        }
        controller.requestObject = query;
        if (this.#setCallbackData(query, controller)) {
            return true;
        }
        if (query.update_type !== 'message_created') {
            this.#setServiceData(query, controller);
            return true;
        }
        if (this.#setMessageData(query, controller)) {
            return true;
        }
        // Платформа иногда присылает message_created без message. Отвечаем 200:
        // на 4xx она повторяет доставку, а потеря голосового не должна быть тихой.
        controller.skipAutoReply = true;
        controller.platformOptions.sendInInit = 'ok';
        this.#setQueryAddress(query, controller);
        controller.appContext.logWarn(
            'MaxAdapter.setQueryData(): message_created без message — апдейт подтверждён без обработки.',
        );
        return true;
    }

    /**
     * Собирает клавиатуру и вложения (карточки, звуки) ответа.
     * @param controller Контроллер приложения
     * @returns Параметры сообщения MAX
     */
    async #buildParams(controller: BotController): Promise<IMaxParams> {
        const keyboard = controller.isButtonsInit()
            ? controller.buttons.getButtons<IMaxButtonObject>((buttons) =>
                  buttonProcessing(buttons, this.appContext),
              )
            : null;
        const params: IMaxParams = {};
        // Проверяем не только наличие объекта, но и непустой список кнопок: buttonProcessing
        // всегда возвращает объект, поэтому при пустой клавиатуре в MAX уходило вложение
        // inline_keyboard с buttons: [], которое API отклоняет.
        if (keyboard?.buttons?.length) {
            params.keyboard = keyboard;
        }
        if (controller.isCardInit() && controller.card.images.length) {
            try {
                // Клавиатура занимает один слот из MAX_ATTACHMENTS, поэтому
                // лишнее изображение не загружаем и не режем в MaxRequest.
                const mediaLimit = params.keyboard ? MAX_ATTACHMENTS - 1 : MAX_ATTACHMENTS;
                params.attachments = await controller.card.getCards(
                    (cardInfo, ctrl) => cardProcessing(cardInfo, ctrl, mediaLimit),
                    controller,
                );
            } catch (e) {
                controller.appContext.logError(
                    `MaxAdapter.getContent(): ошибка формирования карточки, сообщение отправлено без неё. Текст ошибки: "${e instanceof Error ? e.message : String(e)}"`,
                    { error: e },
                );
            }
        }
        if (shouldProcessChatSound(controller, this.platformName)) {
            try {
                const attach = await controller.sound.getSounds(
                    controller.tts,
                    soundProcessing,
                    controller,
                );
                params.attachments = [
                    ...(Array.isArray(attach) ? attach : []),
                    ...(params.attachments || []),
                ];
            } catch (e) {
                controller.appContext.logError(
                    `MaxAdapter.getContent(): ошибка обработки звука, сообщение отправлено без звука. Текст ошибки: "${e instanceof Error ? e.message : String(e)}"`,
                    { error: e },
                );
            }
        }
        return params;
    }

    /**
     * Формирует и отправляет ответ MAX: текст, клавиатуру, карточки и звуки
     * (с учётом лимитов MAX на частоту сообщений в диалоге). Ответ на callback-кнопку
     * уходит новым сообщением; с `max_callback_edit_message: true` заменяет сообщение с кнопкой.
     * @param controller Контроллер приложения
     * @returns Тело ответа для webhook ('ok')
     */
    getContent(controller: BotController): string | Promise<string> {
        // Без автоответа отвечать нечем — без промиса и без async-кадра.
        return controller.skipAutoReply ? 'ok' : this.#sendContent(controller);
    }

    /**
     * Отправляет ответ в API платформы (часть {@link getContent}).
     * @param controller Контроллер приложения
     * @returns Тело ответа для webhook ('ok')
     */
    async #sendContent(controller: BotController): Promise<string> {
        const params = await this.#buildParams(controller);
        const replyTo = controller.platformOptions.replyToMessageId;
        if (replyTo !== undefined && String(replyTo) !== '') {
            params.link = { type: 'reply', mid: String(replyTo) };
        }
        const maxApi = new MaxRequest(controller.appContext);
        const requestData = getPlatformRequestData<IMaxRequestData>(controller, this.platformName);
        // MAX Bot API ограничивает текст сообщения 4000 символами
        // Если в запросе был chat_id (групповой чат/канал) — используем его,
        // иначе отправляем в личный диалог по user_id. Для проактивной отправки
        // chat_id входящего запроса не учитывается: адресат — аргумент send()/sendTo()
        // (в options.chatId — адрес sendTo и ручная отправка).
        const chatId =
            (controller.platformOptions.isProactive ? undefined : requestData.chatId) ??
            (controller.platformOptions.chatId as number | undefined);
        const peerId: string | number = chatId ?? controller.userId ?? '';
        if (peerId === '') {
            controller.appContext.logWarn(
                'MaxAdapter.getContent(): не указан user_id или chat_id; ответ не будет отправлен.',
            );
            controller.platformOptions.sendFailed = true;
            return 'ok';
        }
        const text = getChatText(controller.text, controller.tts, controller);
        const callbackId = requestData.callbackId;
        // Протактивную отправку через callback-edit не ведём: переиспользуемый
        // контроллер несёт callbackId исходного нажатия, POST /answers редактирует
        // сообщение в чате нажатия — адресат send() не получил бы ничего, хотя
        // send() отчитался бы успехом. Ответ уходит через messagesSend.
        // Повторный /answers не шлём и после явного controller.api.answerCallback().
        if (
            callbackId &&
            !requestData.callbackAnswered &&
            !controller.platformOptions.isProactive &&
            this._platformOptions?.max_callback_edit_message === true
        ) {
            // Opt-in: ответ заменяет сообщение с нажатой кнопкой (POST /answers с message).
            this.checkSendResult(
                controller,
                await maxApi.answerCallback(callbackId, text, params, peerId),
            );
            return 'ok';
        }
        this.checkSendResult(
            controller,
            await maxApi.messagesSend(peerId, text, params, chatId ? 'chat' : 'user'),
        );
        return 'ok';
    }

    /**
     * @deprecated Совместимый legacy-шим; классификация идёт по полю `isVoice` экземпляра.
     */
    static isVoice(): boolean {
        return false;
    }

    /**
     * Формирует пример webhook-запроса MAX (update_type='message_created')
     * для локального тестирования (BotTest).
     * @param query Текст команды пользователя
     * @param userId Идентификатор пользователя (sender.user_id)
     * @param count Номер сообщения (seq)
     * @returns Заготовка вебхука MAX с синтетическими `timestamp` и `mid`
     */
    getQueryExample(query: string, userId: string, count: number): Record<string, unknown> {
        const id = queryExampleUserId(userId, this.platformName, (m) =>
            this.appContext?.logWarn(m),
        );
        return {
            update_type: 'message_created',
            timestamp: count,
            message: {
                sender: { user_id: id },
                recipient: { chat_id: id, chat_type: 'dialog' },
                body: {
                    text: query,
                    seq: count,
                    mid: `local-${id}-${count}`,
                },
            },
        };
    }
}
