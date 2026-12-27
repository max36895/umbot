import { BotController } from '../../../controller/BotController';
import { AppContext } from '../../../core/AppContext';
import type { IControllerApi } from '../../../controller';
import type { TEventType } from '../../../core/events';
import { ViberRequest, IViberParams, IViberSender } from '../API';
import { VIBER_MAX_TEXT_LENGTH } from '../API/ViberRequest';
import { BasePlatform, EMPTY_QUERY_ERROR } from '../Base/Base';
import { buttonProcessing } from './Button';
import { normalizeActionPayload } from '../Base/utils';
import { cardProcessing } from './Card';
import { soundProcessing } from './Sound';
import { T_VIBER, VIBER_DEFAULT_API_VERSION } from './constants';
import { IViberButtonObject, IViberContent } from './interfaces/IViberPlatform';
import { makeViberApi } from './apiFacade';
import { viberAttachments } from './attachments';
import type { IAttachment } from '../../../core/interfaces/IAttachment';
import { getChatText, setThisUserToNlu, tryParse, viberMessageEvent } from '../Base/utils';
import { escapeLogText } from '../../../core/utils/logText';

/**
 * Адаптер Viber: принимает вебхук, заполняет `BotController` и отправляет
 * ответ через Viber API.
 *
 * Настройка:
 * - нужен токен бота; Viber работает только через вебхук (публичный HTTPS);
 * - с 2024 года новые боты создаются на коммерческих условиях;
 * - опции конструктора: `viber_api_version`, `viber_sender` (имя отправителя).
 *
 * Ограничения платформы: текст — 7000 символов, клавиатура — сетка 6×24.
 *
 * @see https://developers.viber.com/docs/api/rest-bot-api/
 * @example
 * ```ts
 * // Простейший бот для Viber, который отвечает на приветствие
 * import { Bot } from 'umbot';
 * import { ViberAdapter } from 'umbot/plugins';
 *
 * const bot = new Bot()
 *     .use(new ViberAdapter('YOUR_VIBER_TOKEN'))
 *     .addCommand('start', ['привет'], (_text, ctx) => {
 *         ctx.text = 'Привет! Я твой первый бот для Viber';
 *     });
 *
 * bot.start('0.0.0.0', 3000); // снаружи — HTTPS-адрес, указанный в кабинете Viber
 * ```
 *
 * @see Bot
 * @see BotController
 * @see BasePlatform
 *
 * @group Адаптеры платформ
 */
export class ViberAdapter extends BasePlatform<IViberContent | string> {
    /**
     * Идентификатор платформы Viber.
     */
    platformName = T_VIBER;
    /**
     * Универсальные события Viber (для валидации addEvent).
     */
    supportedEvents: readonly TEventType[] = [
        'message',
        'photo',
        'video',
        'document',
        'contact',
        'location',
        'sticker',
        'start',
        'subscribed',
        'unsubscribed',
    ];
    /**
     * Известные опции адаптера (для предупреждения о неизвестных ключах — см. BasePlatform).
     */
    protected _knownPlatformOptions: readonly string[] = ['viber_api_version', 'viber_sender'];
    /**
     * Viber — чат-платформа (не голосовая).
     */
    isVoice = false;
    /**
     * Лимит запросов/сек для входящего rateLimiter (лимит Viber API).
     */
    limit = 30;
    signatureName = 'x-viber-content-signature';
    /** Предупреждение о неподдерживаемом цитировании показывается один раз на адаптер. */
    #replyToWarned = false;

    /** @inheritDoc */
    getAttachments(controller: BotController): IAttachment[] {
        return viberAttachments(controller);
    }

    /**
     * API-фасад Viber для `controller.api`. Методы медиа возвращают warn/null
     * (Bot API Viber принимает медиа только по URL с обязательным size — для
     * медиа используйте `controller.card`), `can()` честно возвращает `false`.
     * Подключается ядром через контракт `IPlatformAdapter`.
     * @param controller - Контроллер текущего запроса
     */
    createApi(controller: BotController): IControllerApi | null {
        return makeViberApi(controller);
    }

    /**
     * Извлекает идентификатор отправленного сообщения из ответа `send_message`
     * (`message_token`) — источник ссылки для `bot.sendTo()`.
     * @param result Ответ Viber API
     * @returns `message_token` или `null`, если ответ его не содержит
     */
    getSentMessageId(result: unknown): string | number | null {
        const token = (result as { message_token?: unknown } | null)?.message_token;
        if (typeof token === 'number' && Number.isFinite(token)) {
            return token;
        }
        return typeof token === 'string' && token.length > 0 ? token : null;
    }

    /**
     * Предел текста одного сообщения для разбиения длинного ответа.
     * @returns 7000 символов
     */
    getMessageTextLimit(): number {
        return VIBER_MAX_TEXT_LENGTH;
    }

    /**
     * Инициализирует адаптер: вызывает базовую инициализацию и переносит
     * опции конструктора (токен, api_version, sender) в конфигурацию платформы.
     * @param appContext Контекст приложения (конфиги, токены, логгер)
     */
    init(appContext: AppContext): void {
        super.init(appContext);
        const platformToken = appContext.appConfig.tokens[this.platformName];
        if (!platformToken) {
            return;
        }
        if (this._token) {
            platformToken.token = this._token;
        }
        if (this._platformOptions?.viber_api_version) {
            platformToken.api_version = this._platformOptions.viber_api_version as string;
        }
        if (this._platformOptions?.viber_sender) {
            platformToken.sender = this._platformOptions.viber_sender as string;
        }
    }

    /**
     * Определяет, что запрос пришёл именно от Viber.
     * Проверяет наличие заголовка `x-viber-content-signature` или
     * служебных полей `event` и `timestamp`.
     * Поле `message_token` есть в официальных callback'ах Viber, но для
     * детекции платформы достаточно `event` и `timestamp` (или заголовка подписи).
     *
     * @param query Распарсенное тело webhook-запроса.
     * @param headers HTTP-заголовки запроса.
     * @returns `true`, если запрос является Viber webhook.
     */
    isPlatformOnQuery(query: IViberContent, headers?: Record<string, unknown>): boolean {
        if (headers?.['x-viber-content-signature']) {
            return true;
        }
        if (!query) {
            this.appContext?.logWarn(`ViberAdapter.isPlatformOnQuery(): ${EMPTY_QUERY_ERROR}`);
            return false;
        }
        return query.event !== undefined && query.timestamp !== undefined;
    }

    /**
     * ID доставки для дедупликации повторов вебхука — событие, `message_token` и `timestamp`.
     * `webhook` не дедуплицируется: проверочный callback не несёт пользовательского эффекта.
     * `conversation_started` дедуплицируется как `message`: приветствие уходит через
     * `send_message`, повтор не должен отправить его второй раз.
     * @param query Входящее событие
     * @returns Ключ доставки или `null`
     */
    getDeliveryId(query: IViberContent): string | null {
        // ID и время приходят от отправителя: объект с нестроковым toString
        // в шаблоне бросил бы TypeError — считаем такой payload битым.
        const event = query?.event;
        const token = query?.message_token;
        const timestamp = query?.timestamp;
        if (
            typeof event !== 'string' ||
            (typeof token !== 'string' && typeof token !== 'number') ||
            event === 'webhook'
        ) {
            return null;
        }
        const stamp =
            typeof timestamp === 'string' || typeof timestamp === 'number' ? String(timestamp) : '';
        return `${event}:${token}:${stamp}`;
    }

    /**
     * Извлекает id пользователя из события: `user.id` у conversation_started и
     * subscribed, верхнеуровневый `user_id` у unsubscribed (контракт Viber).
     * @param query Входящее событие
     * @returns id пользователя или null, если поля нет или оно повреждено
     */
    #readUserId(query: IViberContent): string | number | null {
        const raw =
            query.event === 'unsubscribed'
                ? (query.user_id ?? query.user?.id)
                : (query.user?.id ?? query.user_id);
        if (typeof raw === 'string' && raw.length > 0) {
            return raw;
        }
        return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    }

    /**
     * Обрабатывает событие conversation_started: запоминает пользователя и версию API.
     */
    #onConversationStarted(query: IViberContent, controller: BotController): boolean {
        controller.eventType = 'start';
        // Параметр deep-link (context), как payload у bot_started в MAX.
        controller.payload = query.context ?? null;
        const userId = this.#readUserId(query);
        if (userId !== null) {
            const apiVersion = query.user?.api_version;
            controller.userId = userId;
            controller.userCommand = '';
            controller.messageId = 0;
            controller.platformOptions.apiVersion =
                typeof apiVersion === 'number' || typeof apiVersion === 'string'
                    ? apiVersion || VIBER_DEFAULT_API_VERSION
                    : VIBER_DEFAULT_API_VERSION;
            this.setNlu(controller, typeof query.user?.name === 'string' ? query.user.name : '');
        }
        return true;
    }

    /**
     * Обрабатывает события subscribed/unsubscribed: логирует изменение подписки.
     */
    #onSubscriptionChanged(query: IViberContent, controller: BotController): boolean {
        const subscribed = query.event === 'subscribed';
        controller.eventType = subscribed ? 'subscribed' : 'unsubscribed';
        const userId = this.#readUserId(query);
        if (userId !== null) {
            controller.userId = userId;
            controller.userCommand = '';
            controller.messageId = 0;
            const action = subscribed ? 'подписался на бота' : 'отписался от бота';
            this.appContext!.log(`ViberAdapter: пользователь ${escapeLogText(userId)} ${action}`);
        } else if (!subscribed) {
            this.appContext?.logWarn(
                'ViberAdapter: событие unsubscribed без user_id — пользователь не определён.',
            );
        }
        // Отписавшемуся пользователю отправить сообщение нельзя — Viber API отклоняет
        // send_message. Без skipAutoReply пайплайн прогонял fallback и получал
        // гарантированную ошибку API на каждую отписку.
        if (!subscribed) {
            controller.skipAutoReply = true;
            controller.platformOptions.eventHandlersOnly = true;
        }
        return true;
    }

    /**
     * Проверяет обязательные поля события message и возвращает отправителя и сообщение.
     * @param query Входящий webhook
     * @param controller Контроллер для записи причины отказа
     * @returns Пара «отправитель + сообщение» или null, если запрос повреждён
     */
    #readMessagePayload(
        query: IViberContent,
        controller: BotController,
    ): {
        sender: NonNullable<IViberContent['sender']>;
        message: NonNullable<IViberContent['message']>;
    } | null {
        if (!query.message || typeof query.message !== 'object') {
            controller.platformOptions.error =
                'ViberAdapter.setQueryData(): поле message отсутствует или повреждено.';
            return null;
        }
        const sender = query.sender;
        if (
            !sender ||
            typeof sender !== 'object' ||
            (typeof sender.id !== 'string' && typeof sender.id !== 'number')
        ) {
            controller.platformOptions.error =
                'ViberAdapter.setQueryData(): поле sender отсутствует или повреждено в событии "message". Обработка прервана.';
            return null;
        }
        return { sender, message: query.message };
    }

    /**
     * Дополнительные данные сообщения Viber (медиа, локация, контакт, стикер).
     * @param message Сообщение запроса
     * @returns Объект payload только с имеющимися полями
     */
    #readMessageExtras(message: NonNullable<IViberContent['message']>): Record<string, unknown> {
        const extra: Record<string, unknown> = {};
        for (const field of ['media', 'location', 'contact'] as const) {
            if (message[field]) {
                extra[field] = message[field];
            }
        }
        if (message.sticker_id !== undefined) {
            extra.sticker_id = message.sticker_id;
        }
        return extra;
    }

    /**
     * Обрабатывает событие message: заполняет контроллер текстом, типом сообщения и payload.
     */
    #onMessage(query: IViberContent, controller: BotController): boolean {
        const payload = this.#readMessagePayload(query, controller);
        if (!payload) {
            return false;
        }
        const { sender, message } = payload;
        controller.userId = sender.id;
        const raw = typeof message.text === 'string' ? message.text : '';
        // Viber-кнопка с payload шлёт ActionBody текстом (кнопка с payload
        // {"command":"buy"} приходит как текстовое сообщение '{"command":"buy"}').
        // Нормализуем «именную» кнопку в userCommand, чтобы срабатывал
        // addAction/addCommand — как в Telegram/VK/MAX. Обычный текст
        // нормализация не меняет (только lower + trim).
        controller.userCommand = normalizeActionPayload(raw);
        controller.originalUserCommand = raw;
        // Данные кнопки с payload-объектом — в payload, как у Telegram/VK/MAX (их читает defineAction).
        if (raw[0] === '{') {
            const parsed = tryParse(raw);
            if (parsed && typeof parsed === 'object') {
                controller.payload = parsed;
            }
        }
        const messageToken = query.message_token;
        controller.messageId =
            typeof messageToken === 'string' || typeof messageToken === 'number' ? messageToken : 0;
        // Универсальный тип события по типу сообщения Viber (text/picture/video/file/
        // contact/location/sticker) — для декларативного роутинга bot.addEvent.
        controller.eventType =
            typeof message.type === 'string' ? viberMessageEvent(message.type) : 'message';

        controller.platformOptions.apiVersion =
            typeof sender.api_version === 'number' || typeof sender.api_version === 'string'
                ? sender.api_version || VIBER_DEFAULT_API_VERSION
                : VIBER_DEFAULT_API_VERSION;

        this.setNlu(controller, typeof sender.name === 'string' ? sender.name : '');

        // Сохраняем тип сообщения и дополнительные данные
        if (message.type && message.type !== 'text') {
            (controller.platformOptions as Record<string, unknown>).viberMessageType = message.type;
            const extra = this.#readMessageExtras(message);
            if (Object.keys(extra).length) {
                controller.payload = extra;
            }
        }
        return true;
    }

    /**
     * Разбирает webhook Viber и заполняет `BotController` полями userId, userCommand, nlu.
     * Возвращает `false` при пустом запросе или отсутствующем контексте.
     *
     * @param query Тело webhook-запроса от Viber.
     * @param controller Контроллер, который нужно заполнить.
     * @returns `true` — данные заполнены, `false` — запрос повреждён.
     */
    setQueryData(query: IViberContent, controller: BotController): boolean {
        if (!this.appContext) {
            return false;
        }
        if (!query) {
            controller.platformOptions.error = `ViberAdapter.setQueryData(): ${EMPTY_QUERY_ERROR}`;
            return false;
        }
        controller.requestObject = query;

        switch (query.event) {
            case 'conversation_started':
                return this.#onConversationStarted(query, controller);

            case 'subscribed':
            case 'unsubscribed':
                return this.#onSubscriptionChanged(query, controller);

            case 'delivered':
            case 'seen':
            case 'failed':
            case 'webhook':
                // Служебные события — не сообщения пользователя, автоответ на них
                // не нужен. Событие 'webhook' Viber присылает при вызове set_webhook
                // и ждёт HTTP 200, без него вебхук не регистрируется.
                // sendInInit подтверждает событие до бизнес-логики: delivered/seen
                // приходят на каждое исходящее сообщение и иначе прогоняли бы
                // middleware и fallback-команду.
                controller.skipAutoReply = true;
                controller.platformOptions.sendInInit = 'ok';
                return true;

            case 'message':
                return this.#onMessage(query, controller);
        }

        // Неизвестные/новые типы событий Viber тоже не должны приводить к 5xx:
        // на ошибку сервера Viber повторяет доставку и в итоге отключает вебхук.
        controller.skipAutoReply = true;
        controller.platformOptions.sendInInit = 'ok';
        this.appContext?.log(
            `ViberAdapter.setQueryData(): событие "${escapeLogText(query.event)}" не поддерживается и было пропущено.`,
        );
        return true;
    }

    /**
     * Отправляет приветствие на `conversation_started` одним сообщением через `send_message`.
     *
     * Viber разрешает до подписки одно приветственное сообщение в течение 5 минут
     * после события; `receiver` (`user.id`) обязателен, ответ вебхука — только `ok`.
     * Карточки и звуки в это одно сообщение не помещаются и не отправляются.
     *
     * @param controller Контроллер приложения
     * @param viberApi Клиент Viber API
     * @param params Параметры сообщения (клавиатура)
     * @returns `'ok'` — тело ответа webhook
     */
    async #sendWelcome(
        controller: BotController,
        viberApi: ViberRequest,
        params: IViberParams,
    ): Promise<'ok'> {
        const hasCards = controller.isCardInit() && controller.card.images.length > 0;
        const hasSounds = controller.isSoundInit() && controller.sound.sounds.length > 0;
        if (hasCards || hasSounds) {
            controller.appContext.logWarn(
                'ViberAdapter.getContent(): на conversation_started Viber разрешает одно приветственное сообщение — карточки и звуки не отправлены.',
            );
        }
        const text = getChatText(controller.text, controller.tts, controller);
        if (!text) {
            return 'ok';
        }
        if (controller.userId == null || controller.userId === '') {
            controller.appContext.logWarn(
                'ViberAdapter.getContent(): приветствие на conversation_started не отправлено — в событии нет user.id.',
            );
            return 'ok';
        }
        const sent = await viberApi.sendMessage(
            String(controller.userId),
            controller.appContext.appConfig.tokens[this.platformName]?.sender as
                string | IViberSender,
            text,
            params,
        );
        this.checkSendResult(controller, sent);
        return 'ok';
    }

    /**
     * Формирует и отправляет ответ Viber: текст, клавиатуру, карточки
     * (rich media) и звуки; звуки и карточки уходят отдельными вызовами API.
     * На `conversation_started` приветствие отправляется одним `send_message`.
     * @param controller Контроллер приложения
     * @returns Тело ответа для webhook (`'ok'`)
     */
    getContent(
        controller: BotController,
    ): string | Record<string, unknown> | Promise<string | Record<string, unknown>> {
        // Без автоответа отвечать нечем — без промиса и без async-кадра.
        return controller.skipAutoReply ? 'ok' : this.#sendContent(controller);
    }

    /**
     * Предупреждает о невозможности цитирования один раз на адаптер.
     * @param controller Контроллер с целью ответа
     */
    #warnReplyToUnsupported(controller: BotController): void {
        if (controller.platformOptions.replyToMessageId === undefined || this.#replyToWarned) {
            return;
        }
        this.#replyToWarned = true;
        controller.appContext.logWarn(
            'ViberAdapter.getContent(): Viber не поддерживает ответ с цитированием — сообщение отправлено без цитирования.',
        );
    }

    /**
     * Отправляет ответ в API платформы (часть {@link getContent}).
     * @param controller Контроллер приложения
     * @returns Тело ответа для webhook (`'ok'`)
     */
    async #sendContent(controller: BotController): Promise<string | Record<string, unknown>> {
        this.#warnReplyToUnsupported(controller);
        const viberApi = new ViberRequest(controller.appContext);
        viberApi.apiVersion = controller.platformOptions.apiVersion;
        const params: IViberParams = {};
        const keyboard = controller.isButtonsInit()
            ? controller.buttons.getButtons<IViberButtonObject>((buttons) =>
                  buttonProcessing(buttons, controller.appContext),
              )
            : null;
        if (keyboard) {
            params.keyboard = keyboard;
            params.keyboard.Type = 'keyboard';
        }
        // Viber разрешает неподписанному пользователю одно приветственное
        // сообщение в течение 5 минут после conversation_started: отправляем
        // его обычным send_message с обязательным receiver.
        if (
            (controller.requestObject as IViberContent | null)?.event === 'conversation_started' &&
            !controller.platformOptions.isProactive
        ) {
            return this.#sendWelcome(controller, viberApi, params);
        }

        // Viber отклоняет type=text с пустым text. Карточки и звуки
        // отправляются отдельными API-вызовами, поэтому пустое сообщение им не требуется.
        // Если заполнен только tts (общая логика писалась под голосовую платформу),
        // используем его как текст: иначе Viber не получал вообще ничего.
        const text = getChatText(controller.text, controller.tts, controller);
        if (text) {
            const sent = await viberApi.sendMessage(
                <string>controller.userId,
                controller.appContext.appConfig.tokens[this.platformName]?.sender as
                    string | IViberSender,
                text,
                params,
            );
            this.checkSendResult(controller, sent);
        } else if (keyboard && !this.appContext?.diagnostics) {
            controller.appContext.logWarn(
                'ViberAdapter.getContent(): клавиатура задана без текста и не может быть отправлена отдельным сообщением.',
            );
        }

        let delivered = Boolean(text);
        if (controller.isCardInit() && controller.card.images.length) {
            const res = controller.card.getCards(cardProcessing, controller);
            // `cardProcessing` может вернуть одиночный объект (для одной картинки) или массив (для галереи)
            const list = Array.isArray(res) ? res : res ? [res] : [];
            if (list.length) {
                this.checkSendResult(
                    controller,
                    await viberApi.richMedia(<string>controller.userId, list),
                );
                delivered = true;
            }
        }

        if (controller.isSoundInit() && controller.sound.sounds.length) {
            await controller.sound.getSounds(controller.tts, soundProcessing, controller);
        }
        if (!delivered) {
            // Ничего не отправлено: send()/broadcast() обязаны видеть это как failure,
            // а не «ok». Звуки не в счёт: у Viber нет отправки аудио.
            this.markEmptyResponse(controller);
            this.checkSendResult(controller, null);
        }
        return 'ok';
    }

    /**
     * Заполняет данные о пользователе в NLU.
     * Viber присылает только отображаемое имя: username не заполняется,
     * первое слово (или все, кроме последнего) — имя, последнее — фамилия.
     * @param controller Контроллер приложения
     * @param userName Полное имя пользователя
     * @protected
     */
    protected setNlu(controller: BotController, userName: string = ''): void {
        const parts = userName.trim().split(/\s+/).filter(Boolean);
        const hasMultiple = parts.length > 1;
        setThisUserToNlu(controller, {
            username: null,
            first_name: parts.length
                ? ((hasMultiple ? parts.slice(0, -1).join(' ') : parts[0]) ?? null)
                : null,
            last_name: (hasMultiple ? parts[parts.length - 1] : null) ?? null,
        });
    }

    /**
     * @deprecated Совместимый legacy-шим; классификация идёт по полю `isVoice` экземпляра.
     */
    static isVoice(): boolean {
        return false;
    }

    /**
     * Формирует пример webhook-запроса Viber (событие message)
     * для локального тестирования (BotTest).
     * @param query Текст команды пользователя
     * @param userId Идентификатор пользователя (sender.id)
     * @returns Заготовка запроса в формате webhook Viber
     */
    getQueryExample(query: string, userId: string): Record<string, unknown> {
        return {
            event: 'message',
            message: {
                text: query,
                type: 'text',
            },
            message_token: Date.now(),
            timestamp: Date.now(),
            sender: {
                id: userId,
                name: 'local_name',
                api_version: 8,
            },
        };
    }
}
