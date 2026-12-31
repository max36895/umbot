import type { IButtonType } from '../../../components/button/Button';
import type { BotController } from '../../../controller/BotController';
import type { AppContext } from '../../../core/AppContext';
import { Text } from '../../../utils/standard/Text';
import { stripTags } from '../../../utils/standard/util';
import { isPromise } from '../../../utils/isPromise';
import type { TEventType } from '../../../core/events';
import { BasePlatform, EMPTY_QUERY_ERROR } from '../Base/Base';
import { buttonProcessing } from './Button';
import { cardProcessing } from './Card';
import { soundProcessing } from './Sound';
import { T_MARUSIA, VERSION, MARUSIA_STATE_MAX_BYTES } from './constants';
import type {
    IMarusiaRequest,
    IMarusiaRequestState,
    IMarusiaSession,
    IMarusiaItemsList,
    IMarusiaBigImage,
    IMarusiaImageGallery,
    IMarusiaButton,
    IMarusiaResponse,
    IMarusiaWebhookRequest,
    IMarusiaWebhookResponse,
    IMarusiaRequestMeta,
} from './interfaces/IMarusiaPlatform';
import {
    initUserCommand,
    hasAnyNluKey,
    verifyHmacSha256,
    isNonEmptyStateObject,
} from '../Base/utils';
import { isOptionalUserId } from '../Base/userId';
import { stateWithinLimit } from '../Base/stateSize';

type TState = 'user_state_update' | 'session_state';

const MARUSIA_TTS_MAX_LENGTH = 1024;
// `[^<>]*` вместо `[^>]*` — иначе `<speaker<speaker…` без `>` даёт O(n²) (см. Base/utils.ts).
const MARUSIA_TTS_TAG_REGEXP = /<speaker\b[^<>]*>|sil\s*<\[\d+\]>/gi;

/**
 * Допустимый объект состояния (не массив и не null) для fallback при пустых `{}`.
 * @param value Значение из state
 * @returns true для объекта состояния
 */
function isStateObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Обрезает произносимый текст Маруси, не считая служебные звуковые теги.
 * Формат разметки совпадает с Алисой (`<speaker .../>`, `sil <[мс]>`), поэтому
 * лимит считается по видимому тексту, а теги сохраняются целиком и не рвутся
 * на границе обрезки.
 */
function resizeMarusiaTts(tts: string | null): string {
    if (!tts) {
        return '';
    }
    let result = '';
    let visibleLength = 0;
    let cursor = 0;
    MARUSIA_TTS_TAG_REGEXP.lastIndex = 0;
    for (
        let match = MARUSIA_TTS_TAG_REGEXP.exec(tts);
        match;
        match = MARUSIA_TTS_TAG_REGEXP.exec(tts)
    ) {
        const plain = tts.slice(cursor, match.index);
        const remaining = MARUSIA_TTS_MAX_LENGTH - visibleLength;
        if (plain.length > remaining) {
            return result + Text.resize(plain, remaining, false);
        }
        result += plain + match[0];
        visibleLength += plain.length;
        cursor = match.index + match[0].length;
    }
    return result + Text.resize(tts.slice(cursor), MARUSIA_TTS_MAX_LENGTH - visibleLength, false);
}

/**
 * Адаптер Маруси (VK): принимает вебхук, заполняет `BotController`
 * и формирует ответ платформы.
 *
 * Поддерживает голос и текст, состояние user/session, карточки и кнопки;
 * TTS без `<speaker effect>` (только стандартные звуки), health-check
 * (`ping` → `pong`).
 *
 * Ограничение: с 20.12.2024 VK закрыла создание новых навыков — адаптер
 * поддерживает только существующие.
 *
 * Безопасность: по умолчанию подпись вебхука не проверяется. Опция
 * `marusia_verify_signature` включает HMAC `x-marusia-signature`
 * (ключ — `tokens.marusia.webhookSecret`).
 * @example
 * ```ts
 * // Простейший навык, который отвечает на приветствие
 * import { Bot } from 'umbot';
 * import { MarusiaAdapter } from 'umbot/plugins';
 *
 * const bot = new Bot()
 *     .use(new MarusiaAdapter('YOUR_MARUSIA_TOKEN'))
 *     .addCommand('start', ['привет'], (_text, ctx) => {
 *         ctx.text = 'Привет! Я твой первый навык для Маруси';
 *     });
 *
 * bot.start('0.0.0.0', 3000); // снаружи — HTTPS-URL навыка Маруси
 * ```
 * @example
 * ```ts
 * // Навык с проверкой подписи вебхука (ключ — tokens.marusia.webhookSecret)
 * new MarusiaAdapter(undefined, { marusia_verify_signature: true });
 * ```
 *
 * @see https://dev.vk.ru/ru/marusia/api
 * @see Bot
 * @see BotController
 * @see BasePlatform
 *
 * @deprecated Новые навыки Маруси не создаются с 20.12.2024; адаптер оставлен
 * для существующих навыков.
 *
 * @group Адаптеры платформ
 */
export class MarusiaAdapter extends BasePlatform<string | IMarusiaWebhookRequest> {
    /**
     * Идентификатор платформы Маруся.
     */
    platformName = T_MARUSIA;
    /**
     * Универсальные события Маруси: текстовые сообщения и привязка аккаунта (auth).
     */
    supportedEvents: readonly TEventType[] = ['message', 'auth'];
    /**
     * Известные опции адаптера. `marusia_verify_signature` — включить проверку
     * подписи вебхука `x-marusia-signature`: HMAC-SHA256 от сырого тела, ключ —
     * `tokens.marusia.webhookSecret` (отдельное поле, НЕ медиа-токен `token`).
     * Без опции запросы Маруси принимаются без проверки подлинности, поэтому
     * любой, кто знает URL вебхука, может выдать себя за любого пользователя.
     */
    protected _knownPlatformOptions: readonly string[] = ['marusia_verify_signature'];

    /** Предупреждение о проверке подписи по объекту показывается один раз на адаптер. */
    #warnedObjectBody = false;

    /**
     * Предупреждение о нескольких хранилищах state уже выведено (один раз на адаптер).
     */
    #warnedMultipleStates = false;

    /**
     * Инициализирует адаптер: вызывает базовую инициализацию, пробрасывает
     * переданный в конструкторе токен в конфигурацию платформы и включает
     * проверку подписи при опции `marusia_verify_signature`.
     * @param appContext Контекст приложения (конфиги, токены, логгер)
     */
    init(appContext: AppContext): void {
        super.init(appContext);
        if (this._token) {
            const platformToken = appContext.appConfig.tokens[this.platformName];
            if (platformToken) {
                platformToken.token = this._token;
            }
        }
        if (this._platformOptions?.marusia_verify_signature === true) {
            this.signatureName = 'x-marusia-signature';
            const secret = appContext.appConfig.tokens[this.platformName]?.webhookSecret;
            if (typeof secret !== 'string' || !secret) {
                appContext.logWarn(
                    'MarusiaAdapter.init(): опция marusia_verify_signature задана, но ' +
                        'tokens.marusia.webhookSecret пуст — запросы будут отклонены. ' +
                        'Задайте секрет вебхука навыка в конфигурации.',
                    undefined,
                    { stderr: true },
                );
            }
        }
    }

    /**
     * Протокол Маруси подписывает вебхук заголовком `x-marusia-signature`, поэтому
     * платформа умеет проверять подлинность — в отличие от Алисы и SmartApp, у которых
     * подписи нет вовсе. Признак используется ядром при старте: без включённой
     * `marusia_verify_signature` приложение получит предупреждение о вебхуке без
     * проверки подписи.
     * @returns `true` — механизм подписи у платформы есть
     */
    isSignatureSupported(): boolean {
        return true;
    }

    /**
     * Проверяет подпись вебхука при включённой опции `marusia_verify_signature`:
     * `x-marusia-signature` должен быть HMAC-SHA256 от сырого тела запроса,
     * ключ — `tokens.marusia.webhookSecret`. Ключ берётся из отдельного поля,
     * а не из `tokens.marusia.token`: токен — это ключ загрузки медиа, он не
     * является секретом вебхука. Сверка timing-safe (verifyHmacSha256).
     * @param query Входящий webhook-запрос (сырое тело строкой/Buffer или объект)
     * @param headers Заголовки HTTP-запроса
     * @returns `true`, если проверка не включена или подпись сошлась
     */
    isCorrectQuery(
        query: string | Buffer | IMarusiaWebhookRequest,
        headers?: Record<string, unknown>,
    ): boolean {
        if (!this.signatureName) {
            return true;
        }
        const secret = this.appContext?.appConfig.tokens[this.platformName]?.webhookSecret;
        if (typeof secret !== 'string' || !secret) {
            return false;
        }
        const isRaw = typeof query === 'string' || Buffer.isBuffer(query);
        if (!isRaw && !this.#warnedObjectBody) {
            this.#warnedObjectBody = true;
            this.appContext?.logWarn(
                'MarusiaAdapter.isCorrectQuery(): тело передано объектом, подпись проверяется по JSON.stringify и может не совпасть с исходными байтами. Передавайте тело строкой или Buffer.',
            );
        }
        const payload = isRaw ? query : JSON.stringify(query);
        return verifyHmacSha256(secret, payload, headers?.[this.signatureName]);
    }

    /**
     * При включённой опции запросы без действительной подписи отклоняются,
     * в том числе пока не настроен ключ вебхука.
     * @returns Включена ли обязательная проверка подписи
     */
    isSignatureCheckEnabled(): boolean {
        return Boolean(this.signatureName);
    }

    /**
     * Проверяет, что входящий webhook-запрос принадлежит Марусе.
     * Отличает Марусю от Алисы по заголовку `x-marusia-signature` (любое значение —
     * это только признак опознания платформы, НЕ проверка подлинности),
     * `meta.client_id` и виду `session.application.application_id`.
     * Подлинность проверяет `isCorrectQuery` при включённой
     * опции `marusia_verify_signature`.
     * @param query Входящий webhook-запрос
     * @param headers Заголовки HTTP-запроса
     * @returns `true`, если запрос относится к платформе Маруся
     */
    isPlatformOnQuery(query: IMarusiaWebhookRequest, headers?: Record<string, unknown>): boolean {
        if (headers?.['x-marusia-signature']) {
            return true;
        }
        if (!query) {
            this.appContext?.logWarn(`MarusiaAdapter:isPlatformOnQuery(): ${EMPTY_QUERY_ERROR}`);
            return false;
        }
        if (this.#isAccountLinkingEvent(query)) {
            return true;
        }
        if (query.request && query.version && query.session) {
            // Поля meta/session приходят от отправителя без подписи (до проверки
            // HMAC): нестроковое значение не повод падать с TypeError.
            const clientId = query.meta?.client_id;
            if (typeof clientId === 'string') {
                if (clientId.includes('MailRu')) {
                    return true;
                }
                if (clientId.includes('yandex.searchplugin')) {
                    return false;
                }
            }
            const applicationId = query.session.application?.application_id;
            if (typeof applicationId === 'string' && applicationId) {
                return applicationId === applicationId.toLowerCase();
            }
        }
        return false;
    }

    /**
     * Является ли запрос событием завершения привязки аккаунта Маруси.
     * Событие приходит без session/request; запросы с client_id Алисы отсекаются.
     * @param query Входящий вебхук Маруси
     * @returns true, если это account linking Маруси
     */
    #isAccountLinkingEvent(query: IMarusiaWebhookRequest): boolean {
        if (!query.account_linking_complete_event || query.session || query.request) {
            return false;
        }
        const clientId = query.meta?.client_id;
        // Без явного client_id событие неоднозначно (его первым перехватит
        // AlisaAdapter в fullPlatforms), поэтому Маруся обрабатывает только свои.
        if (typeof clientId !== 'string' || !clientId) {
            return false;
        }
        return !clientId.includes('yandex.searchplugin');
    }

    /**
     * Инициализирует команду пользователя от Маруси.
     * Обрабатывает различные типы запросов и сохраняет команду в контроллере
     * @param request Объект запроса от пользователя
     * @param controller Контроллер приложения
     */
    #initUserCommand(request: IMarusiaRequest, controller: BotController): void {
        initUserCommand(request, controller);
    }

    /**
     * Устанавливает состояние приложения.
     * Определяет тип хранилища и сохраняет состояние в контроллере
     * @param controller Контроллер приложения
     * @param state Объект состояния из запроса Маруси (`user` или `session`)
     */
    #setState(controller: BotController, state: IMarusiaRequestState | null | undefined): void {
        if (!state || typeof state !== 'object') {
            return;
        }
        const { user, session } = state;
        const hasUser = isNonEmptyStateObject(user);
        const hasSession = isNonEmptyStateObject(session);
        if (hasUser && hasSession && !this.#warnedMultipleStates) {
            this.#warnedMultipleStates = true;
            this.appContext?.logWarn(
                'MarusiaAdapter.setQueryData(): запрос содержит user и session state; выбран более приоритетный user state.',
            );
        }
        if (hasUser) {
            controller.state = user;
            controller.platformOptions.stateName = 'user_state_update';
            return;
        }
        if (hasSession) {
            controller.state = session;
            controller.platformOptions.stateName = 'session_state';
            return;
        }
        // Пустые {} приходят в каноническом payload; сохраняем прежний приоритет,
        // чтобы платформа знала выбранный stateName для локального хранения.
        if (isStateObject(user)) {
            controller.state = user;
            controller.platformOptions.stateName = 'user_state_update';
            return;
        }
        if (isStateObject(session)) {
            controller.state = session;
            controller.platformOptions.stateName = 'session_state';
        }
    }

    /**
     * Срок ответа Марусе: после него навык считается не ответившим.
     * @returns `MAX_TIME_REQUEST`, мс
     */
    getResponseTimeout(): number {
        return this.MAX_TIME_REQUEST;
    }

    /**
     * Разбирает запрос Маруси и наполняет контроллер данными: команда, NLU,
     * идентификатор пользователя, состояние, метаданные, health-check ping.
     * @param query Входящий webhook-запрос Маруси
     * @param controller Контроллер приложения
     * @returns `true`, если запрос успешно разобран
     */
    setQueryData(query: IMarusiaWebhookRequest, controller: BotController): boolean {
        if (this.appContext) {
            if (query) {
                controller.requestObject = query;
                if (query.account_linking_complete_event && !query.session && !query.request) {
                    // Событие привязки аккаунта — универсальное 'auth' (как у Алисы),
                    // чтобы bot.addEvent('auth') работал единообразно на голосовых.
                    controller.eventType = 'auth';
                    controller.userEvents = {
                        auth: {
                            status: true,
                        },
                    };
                    return true;
                }
                if (!query.session || !query.request) {
                    controller.platformOptions.error =
                        'MarusiaAdapter.setQueryData(): Переданы некорректные данные!';
                    return false;
                }

                if (!isOptionalUserId(query.session.user_id)) {
                    controller.platformOptions.error =
                        'MarusiaAdapter.setQueryData(): недопустимый тип идентификатора пользователя.';
                    return false;
                }

                // Обработка health-check (ping → pong)
                if (!query.request.command && query.request.original_utterance === 'ping') {
                    controller.text = 'pong';
                    controller.platformOptions.sendInInit = {
                        version: VERSION,
                        response: {
                            text: 'pong',
                            end_session: false,
                        },
                        // session обязателен в ответе Маруси — как и в обычном
                        // ответе (getContent), эхо данных сессии запроса.
                        session: {
                            session_id: query.session.session_id ?? '',
                            message_id: query.session.message_id ?? 0,
                            user_id: String(query.session.user_id ?? ''),
                        },
                    };
                    return true;
                }

                this.#initUserCommand(query.request, controller);
                if (query.state !== undefined) {
                    this.#setState(controller, query.state);
                }

                controller.platformOptions.session = query.session;
                // user_id опционален в протоколе: undefined + '' дал бы литеральную
                // строку "undefined" — она попадала бы в ключ БД и в session ответа.
                controller.userId = query.session.user_id ?? '';
                // Пустой nlu не записываем — подробности в hasAnyNluKey (Base/utils).
                const nlu = query.request.nlu;
                if (nlu && hasAnyNluKey(nlu)) {
                    controller.nlu.setNlu(nlu);
                }

                controller.userMeta = query.meta || {};
                controller.messageId = query.session.message_id;

                controller.platformOptions.appId = query.session.skill_id;
                controller.isScreen =
                    (controller.userMeta as IMarusiaRequestMeta).interfaces?.screen !== undefined;
                return true;
            } else {
                controller.platformOptions.error = `MarusiaAdapter.setQueryData(): ${EMPTY_QUERY_ERROR}`;
            }
        }
        return false;
    }

    /**
     * Формирует ответ для пользователя.
     * Собирает текст, TTS, карточки и кнопки в единый объект ответа
     * @param controller Контроллер приложения
     * @returns {IMarusiaResponse | Promise<IMarusiaResponse>} Объект ответа для Маруси;
     *   промис — только с карточкой, для которой загружаются картинки
     */
    protected _getResponse(
        controller: BotController,
    ): IMarusiaResponse | Promise<IMarusiaResponse> {
        if (controller.text.length > 1024) {
            this.appContext?.logWarn(
                'MarusiaAdapter._getResponse(): текст превышает лимит 1024 символа и будет сокращён.',
            );
        }
        const response: IMarusiaResponse = {
            text: Text.resize(controller.text, 1024),
            tts: resizeMarusiaTts(controller.tts),
            end_session: controller.isEnd,
        };
        if (controller.isScreen) {
            if (controller.isCardInit() && controller.card.images.length) {
                // Карточка грузит картинки в VK/Марусю — ждать нужно только здесь.
                return this.#responseWithCard(controller, response);
            }
            response.buttons = this.#screenButtons(controller);
        }
        this.#ensureText(response);
        return response;
    }

    /** Кнопки для устройства с экраном; без кнопок адаптер возвращает пустой массив. */
    #screenButtons(controller: BotController): IMarusiaButton[] | null {
        if (!controller.isButtonsInit()) {
            return [];
        }
        return controller.buttons.getButtons(
            (buttons: IButtonType[]) =>
                buttonProcessing(buttons, false, this.appContext) as IMarusiaButton[],
        ) as IMarusiaButton[];
    }

    /**
     * Гарантирует непустой text: протокол Маруси требует его («Не должен быть
     * пустым»), поэтому ответ только с tts показывается как текст — без звуковой
     * разметки и знаков ударения. Пустой ответ сохранён без подстановки.
     * @param response Ответ без text
     */
    #ensureText(response: IMarusiaResponse): void {
        if (!response.text && response.tts) {
            response.text = Text.resize(
                stripTags(response.tts.replace(/sil\s*<\[\d+\]>/g, ''))
                    .replace(/[+`^]/g, '')
                    .replace(/\s+/g, ' ')
                    .trim(),
                1024,
            );
        }
        if (!response.text) {
            this.appContext?.logWarn(
                'MarusiaAdapter._getResponse(): text и tts пусты. Ответ сохранён без подстановки; такой вариант находится вне документированного контракта Маруси.',
            );
        }
    }

    /**
     * Дорабатывает ответ после загрузки карточки. cardProcessing асинхронный
     * (загрузка картинок в VK/Марусю), и сбой слоя БД/API не должен ронять весь
     * ответ в 500. Деградируем: ответ уходит без карточки, ошибка — в лог.
     * @param controller Контроллер приложения
     * @param response Ответ без карточки и кнопок
     * @returns {Promise<IMarusiaResponse>} Готовый объект ответа
     */
    async #responseWithCard(
        controller: BotController,
        response: IMarusiaResponse,
    ): Promise<IMarusiaResponse> {
        try {
            response.card = <IMarusiaItemsList | IMarusiaBigImage | IMarusiaImageGallery>(
                await controller.card.getCards(cardProcessing, controller)
            );
        } catch (e) {
            this.appContext?.logError(
                `MarusiaAdapter.getContent(): ошибка формирования карточки, ответ отправлен без неё. Текст ошибки: "${e instanceof Error ? e.message : String(e)}"`,
                { error: e },
            );
        }
        if (!response.card) {
            // exactOptionalPropertyTypes: отсутствие карточки в ответе —
            // это отсутствие поля, а не undefined-значение.
            delete response.card;
        }
        response.buttons = this.#screenButtons(controller);
        this.#ensureText(response);
        return response;
    }

    /**
     * Формирует итоговый webhook-ответ Маруси: версию протокола, response,
     * данные сессии и выбранное state-хранилище (с проверкой лимита байт).
     * @param controller Контроллер приложения
     * @param stateData Состояние для сохранения (user/session)
     * @returns {IMarusiaWebhookResponse | Promise<IMarusiaWebhookResponse>} Готовый ответ для webhook Маруси;
     *   промис — только когда обрабатывается звук или загружается карточка
     */
    getContent(
        controller: BotController,
        stateData?: Record<string, unknown> | null,
    ): IMarusiaWebhookResponse | Promise<IMarusiaWebhookResponse> {
        const result: IMarusiaWebhookResponse = {
            version: VERSION,
        };

        const tts = this._initTTS(controller);
        if (tts) {
            // Обработка звука меняет tts, поэтому ответ собирается после неё.
            return this.#contentAfterSound(tts, controller, result, stateData);
        }
        const response = this._getResponse(controller);
        return isPromise(response)
            ? response.then((ready) => this.#completeContent(controller, result, ready, stateData))
            : this.#completeContent(controller, result, response, stateData);
    }

    /** Ждёт обработку звука и только потом собирает ответ. */
    async #contentAfterSound(
        sound: Promise<void>,
        controller: BotController,
        result: IMarusiaWebhookResponse,
        stateData?: Record<string, unknown> | null,
    ): Promise<IMarusiaWebhookResponse> {
        await sound;
        return this.#completeContent(
            controller,
            result,
            await this._getResponse(controller),
            stateData,
        );
    }

    /** Дополняет готовый response данными сессии и состоянием хранилища. */
    #completeContent(
        controller: BotController,
        result: IMarusiaWebhookResponse,
        response: IMarusiaResponse,
        stateData?: Record<string, unknown> | null,
    ): IMarusiaWebhookResponse {
        result.response = response;
        const sessionObj = controller.platformOptions.session as IMarusiaSession | undefined;
        result.session = {
            session_id: sessionObj?.session_id ?? '',
            message_id: sessionObj?.message_id ?? 0,
            user_id: String(sessionObj?.user_id ?? controller.userId ?? ''),
        };
        if (stateData && !controller.platformOptions.stateName) {
            this.appContext?.logWarn(
                'MarusiaAdapter.getContent(): stateData передан без выбранного state-хранилища и не будет отправлен.',
            );
        } else if (controller.platformOptions.stateName && stateData) {
            // Оценка читает поля состояния, как и сериализация, поэтому ошибка чтения
            // (геттер, прокси) обрабатывается здесь же: state не уходит, ответ уходит.
            try {
                if (stateWithinLimit(stateData, MARUSIA_STATE_MAX_BYTES)) {
                    result[controller.platformOptions.stateName as TState] = stateData;
                } else {
                    // Оценка не доказала, что состояние помещается: проверяется точный размер.
                    const stateJson = JSON.stringify(stateData);
                    const stateBytes = Buffer.byteLength(stateJson, 'utf8');
                    if (stateBytes <= MARUSIA_STATE_MAX_BYTES) {
                        result[controller.platformOptions.stateName as TState] = stateData;
                    } else {
                        this.appContext?.logError(
                            `MarusiaAdapter.getContent(): Размер state "${controller.platformOptions.stateName}" ` +
                                `(${stateBytes} байт) превышает лимит API ` +
                                `(${MARUSIA_STATE_MAX_BYTES} байт). Поле не будет отправлено.`,
                        );
                    }
                }
            } catch (error) {
                this.appContext?.logError(
                    `MarusiaAdapter.getContent(): state "${controller.platformOptions.stateName}" не сериализуется и не будет отправлен.`,
                    { error },
                );
            }
        }
        this._timeLimitLog(controller);
        return result;
    }

    /**
     * Обрабатывает TTS через импортируемую функцию {@link soundProcessing}
     * из `./Sound`: подставляет стандартные звуки (эффекты не поддерживаются).
     * @param controller Контроллер приложения
     */
    async soundProcessing(controller: BotController): Promise<void> {
        // eslint-disable-next-line require-atomic-updates
        controller.tts = await controller.sound.getSounds(
            controller.tts,
            soundProcessing,
            controller,
        );
    }

    /**
     * Возвращает состояние из `request.state` (user/session).
     * @param controller Контроллер приложения
     */
    getLocalStorage<TStorageResult = unknown>(controller: BotController): TStorageResult {
        return controller.state as TStorageResult;
    }

    /**
     * Проверяет, присутствует ли сохранённое состояние в запросе.
     * @param controller Контроллер приложения
     * @returns `true`, если состояние есть (не null)
     */
    isLocalStorage(controller: BotController): boolean {
        return controller.state !== null;
    }

    /**
     * Маруся не поддерживает push-сообщения, поэтому всегда возвращает `false`.
     */
    send(): boolean {
        return false;
    }

    /**
     * Формирует пример webhook-запроса Маруси для локального тестирования (BotTest).
     * @param query Текст команды пользователя
     * @param userId Идентификатор пользователя
     * @param count Номер сообщения в сессии (0 — новая сессия)
     * @param state Состояние (session/user) для подстановки в запрос
     * @returns Заготовка вебхука Маруси для устройства с экраном
     */
    getQueryExample(
        query: string,
        userId: string,
        count: number,
        state: IMarusiaRequestState | string,
    ): Record<string, unknown> {
        return {
            meta: {
                locale: 'ru-RU',
                timezone: 'UTC',
                client_id: 'MailRu_local',
                interfaces: {
                    screen: {},
                    payments: null,
                    account_linking: null,
                },
            },
            session: {
                message_id: count,
                session_id: 'local',
                skill_id: 'local_test',
                user_id: userId,
                new: count === 0,
            },
            request: {
                command: query.toLowerCase(),
                original_utterance: query,
                type: 'SimpleUtterance',
            },
            state:
                state &&
                typeof state === 'object' &&
                ('session' in state || 'user' in state || 'application' in state)
                    ? state
                    : { session: state },
            version: '1.0',
        };
    }
}
